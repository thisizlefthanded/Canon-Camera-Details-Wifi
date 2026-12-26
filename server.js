'use strict';

/*
 * Optional local proxy: serves the static app and relays read-only CCAPI requests to a camera.
 * It listens on 127.0.0.1 only. Node built-ins only, no dependencies.
 */

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { CameraError } = require('./proxy/details');
const { readDlna } = require('./proxy/dlna');
const { readEosUtility } = require('./proxy/eos-utility');
const { name: APP, version: VERSION } = require('./package.json');

const LISTEN_HOST = '127.0.0.1';
const DEFAULT_PORT = 5178;
const CAMERA_TIMEOUT_MS = 10000;
const MAX_CAMERA_BYTES = 5 * 1024 * 1024;

const CCAPI_PORT = 8080;
const SSDP_WAIT_MS = 2000;
const PROBE_TIMEOUT_MS = 1500;
const MAX_SSDP_PROBES = 8;

// Exact request path -> file. Nothing else on disk can be served.
const STATIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/styles.css', 'styles.css'],
  ['/app.js', 'app.js'],
  ['/lib/ccapi.js', 'lib/ccapi.js'],
  ['/lib/demo.js', 'lib/demo.js'],
  ['/lib/firmware.js', 'lib/firmware.js'],
  ['/lib/file-metadata.js', 'lib/file-metadata.js'],
]);

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

const COMMON_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

// connect-src is wide because Direct Browser Mode calls the camera from the page.
const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' http: https:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Camera bodies are untrusted: they must never run as a page on our origin.
const API_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

class ProxyError extends Error {
  constructor(status, code, message, hint, details) {
    super(message);
    Object.assign(this, { status, code, hint, details });
  }
}

/* ---------- Which requests to this server are allowed ---------- */

// DNS rebinding makes another site's page reach us under its own name, so check Host.
function isOwnHost(host, port) {
  const own = ['localhost', '127.0.0.1', '[::1]'];
  const value = String(host || '').toLowerCase();
  return own.some((name) => value === `${name}:${port}` || (port === 80 && value === name));
}

function checkHost(req, port) {
  if (!isOwnHost(req.headers.host, port)) {
    throw new ProxyError(403, 'FORBIDDEN_ORIGIN', 'This Host header is not allowed.',
      `Open the app at http://localhost:${port}/.`);
  }
}

function checkCaller(req, port) {
  const { origin } = req.headers;
  const site = req.headers['sec-fetch-site'];
  const originOk = origin === undefined
    || (origin.startsWith('http://') && isOwnHost(origin.slice('http://'.length), port));
  // "same-site" is refused too: another local app on a different port is same-site with us.
  const siteOk = site === undefined || site === 'same-origin' || site === 'none';
  if (!originOk || !siteOk) {
    throw new ProxyError(403, 'FORBIDDEN_ORIGIN', 'The local proxy only answers its own page.',
      `Open the app at http://localhost:${port}/ to use Local Proxy Mode.`);
  }
}

// A custom header forces a CORS preflight, which this server never approves.
function requireProxyHeader(req) {
  if (req.headers['x-ccd-proxy'] !== '1') {
    throw new ProxyError(403, 'FORBIDDEN_ORIGIN', 'The X-CCD-Proxy: 1 header is missing.',
      'Use the app page, or add the header when testing with curl.');
  }
}

/* ---------- Which cameras and paths may be reached ---------- */

const PRIVATE_V4 = new net.BlockList();
PRIVATE_V4.addSubnet('10.0.0.0', 8);
PRIVATE_V4.addSubnet('172.16.0.0', 12);
PRIVATE_V4.addSubnet('192.168.0.0', 16);
PRIVATE_V4.addSubnet('169.254.0.0', 16);
PRIVATE_V4.addSubnet('127.0.0.0', 8);

// A separate list, because BlockList matches IPv4-mapped IPv6 addresses against IPv4 rules.
const PRIVATE_V6 = new net.BlockList();
PRIVATE_V6.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_V6.addSubnet('fe80::', 10, 'ipv6');

function isPrivateAddress(address) {
  if (net.isIPv4(address)) return PRIVATE_V4.check(address);
  if (net.isIPv6(address)) return PRIVATE_V6.check(address, 'ipv6');
  return false;
}

// Parsed by hand: new URL() would silently turn "3232235778" or "0300.0250.1.2" into an IP.
function parseTarget(raw) {
  const match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?\/?$/i.exec(raw || '');
  if (!match) {
    throw new ProxyError(400, 'BAD_TARGET', 'The camera address is not valid.',
      'Use only protocol, host and port, for example http://192.168.1.2:8080.');
  }
  const isTls = match[1].toLowerCase() === 'https';
  const defaultPort = isTls ? 443 : 80;
  const port = match[3] === undefined ? defaultPort : Number(match[3]);
  if (port < 1 || port > 65535) {
    throw new ProxyError(400, 'BAD_TARGET', 'The camera port must be between 1 and 65535.');
  }
  const urlHost = match[2].toLowerCase();
  const host = urlHost.replace(/^\[|\]$/g, '');
  const isName = /^([a-z0-9-]+\.)+local$/.test(host);
  if (!isName && !isPrivateAddress(host)) throw notPrivate();
  return {
    tls: isTls,
    port,
    address: isName ? null : host,
    name: isName ? host : null,
    hostHeader: port === defaultPort ? urlHost : `${urlHost}:${port}`,
  };
}

function notPrivate() {
  return new ProxyError(403, 'TARGET_NOT_PRIVATE', 'The proxy only connects to private network addresses.',
    'Enter the IP address shown on the camera, for example 192.168.1.2.');
}

// Returns the checked address itself, so a second lookup cannot give a different answer.
async function resolveTarget(target, signal) {
  if (target.address) return target;
  const aborted = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const found = await Promise.race([dns.promises.lookup(target.name, { all: true }), aborted]);
  const usable = found.filter((entry) => isPrivateAddress(entry.address));
  if (!usable.length) throw notPrivate();
  const best = usable.find((entry) => entry.family === 4) || usable[0];
  return { ...target, address: best.address };
}

// "%" is refused outright: known read endpoints do not need it, and it rules out encoded traversal.
function checkCameraPath(raw) {
  const value = raw || '';
  const valid = value.length <= 1024
    && /^\/ccapi(\/[A-Za-z0-9._~-]+)*\/?(\?[A-Za-z0-9._~=&,-]*)?$/.test(value)
    && !value.split('?')[0].split('/').some((segment) => segment === '.' || segment === '..');
  if (!valid) {
    throw new ProxyError(403, 'PATH_NOT_ALLOWED', 'The proxy only reads paths under /ccapi.');
  }
  return value;
}

/* ---------- Camera authentication ---------- */

function readCredentials(headers) {
  const user = headers['x-camera-user'];
  const password = headers['x-camera-password'];
  if (user === undefined && password === undefined) return null;
  const decode = (value) => {
    let text;
    try {
      text = decodeURIComponent(value || '');
    } catch {
      text = '\0';
    }
    if (/[\0-\x1f\x7f]/.test(text)) {
      throw new ProxyError(400, 'BAD_TARGET', 'The camera user name or password is not encoded correctly.');
    }
    // UTF-8 bytes held in a latin1 string, which is how Node reads and writes header bytes.
    return Buffer.from(text, 'utf8').toString('latin1');
  };
  return { user: decode(user), password: decode(password) };
}

function parseChallenges(header) {
  const challenges = [];
  const pattern = /([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))|([\w-]+)/g;
  for (const [, key, quoted, bare, scheme] of String(header || '').matchAll(pattern)) {
    if (scheme) challenges.push({ scheme: scheme.toLowerCase(), params: {} });
    else if (challenges.length) {
      challenges[challenges.length - 1].params[key.toLowerCase()] =
        quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1');
    }
  }
  return challenges;
}

function digestHeader(params, credentials, uri) {
  const algorithm = params.algorithm || 'MD5';
  const kind = /^(MD5|SHA-256)(-sess)?$/i.exec(algorithm);
  const qops = params.qop ? params.qop.toLowerCase().split(/[\s,]+/) : null;
  if (!kind || params.nonce === undefined || (qops && !qops.includes('auth'))) return null;

  const hash = (text) => crypto.createHash(kind[1].replace('-', '').toLowerCase())
    .update(text, 'latin1').digest('hex');
  const quote = (text) => `"${text.replace(/["\\]/g, '\\$&')}"`;
  const realm = params.realm || '';
  const cnonce = crypto.randomBytes(16).toString('hex');
  const nc = '00000001'; // every request uses a fresh nonce

  let ha1 = hash(`${credentials.user}:${realm}:${credentials.password}`);
  if (kind[2]) ha1 = hash(`${ha1}:${params.nonce}:${cnonce}`);
  const ha2 = hash(`GET:${uri}`);
  const response = qops
    ? hash(`${ha1}:${params.nonce}:${nc}:${cnonce}:auth:${ha2}`)
    : hash(`${ha1}:${params.nonce}:${ha2}`);

  const parts = [
    `username=${quote(credentials.user)}`,
    `realm=${quote(realm)}`,
    `nonce=${quote(params.nonce)}`,
    `uri=${quote(uri)}`,
    `response="${response}"`,
  ];
  if (params.algorithm) parts.push(`algorithm=${algorithm}`);
  if (params.opaque !== undefined) parts.push(`opaque=${quote(params.opaque)}`);
  if (qops) parts.push('qop=auth', `nc=${nc}`);
  if (qops || kind[2]) parts.push(`cnonce="${cnonce}"`);
  return `Digest ${parts.join(', ')}`;
}

// Digest is preferred because it does not reveal the password. Returns null if nothing is supported.
function answerChallenge(header, credentials, uri) {
  const challenges = parseChallenges(header);
  for (const { scheme, params } of challenges) {
    const answer = scheme === 'digest' && digestHeader(params, credentials, uri);
    if (answer) return answer;
  }
  if (challenges.some(({ scheme }) => scheme === 'basic')) {
    const token = Buffer.from(`${credentials.user}:${credentials.password}`, 'latin1').toString('base64');
    return `Basic ${token}`;
  }
  return null;
}

/* ---------- Talking to the camera ---------- */

function parsePin(value) {
  if (value === undefined) return null;
  const hex = value.replace(/:/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) {
    throw new ProxyError(400, 'BAD_TARGET', 'The certificate pin is not a SHA-256 fingerprint.');
  }
  return hex;
}

function openSocket(target, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const options = { host: target.address, port: target.port };
    // rejectUnauthorized is off only so checkCertificate() can read the certificate and decide.
    const socket = target.tls
      ? tls.connect({ ...options, servername: target.name || undefined, rejectUnauthorized: false })
      : net.connect(options);
    socket.once(target.tls ? 'secureConnect' : 'connect', () => resolve(socket));
    socket.on('error', reject); // stays attached, so a late error cannot crash the process
    socket.once('close', () => reject(new Error('Connection closed')));
    signal.addEventListener('abort', () => socket.destroy(signal.reason), { once: true });
  });
}

// Runs before any HTTP bytes are written, so credentials never reach an unapproved peer.
function checkCertificate(socket, pin) {
  const cert = socket.getPeerCertificate();
  const fingerprint = cert.fingerprint256 || '';
  if (pin ? fingerprint.replace(/:/g, '') === pin : socket.authorized) return;
  const details = {
    fingerprint256: fingerprint,
    subject: Object.entries(cert.subject || {}).map(([key, value]) => `${key}=${value}`).join(', '),
    validTo: cert.valid_to || null,
  };
  if (pin) {
    throw new ProxyError(502, 'TLS_PIN_MISMATCH', 'The certificate is not the one you approved.',
      'Check that you are on the camera\'s own Wi-Fi, then compare the new fingerprint before you approve it.', details);
  }
  throw new ProxyError(502, 'TLS_UNTRUSTED', 'The camera\'s certificate is not trusted by this computer.',
    'Cameras often use a self-signed certificate. Approve this fingerprint only if you are on the camera\'s own Wi-Fi.', details);
}

function sendRequest(socket, target, cameraPath, authorization, maxBytes) {
  return new Promise((resolve, reject) => {
    const headers = {
      Host: target.hostHeader,
      Accept: 'application/json, */*;q=0.5',
      'Accept-Encoding': 'identity',
      Connection: 'close',
    };
    if (authorization) headers.Authorization = authorization;
    const req = http.request({ path: cameraPath, headers, createConnection: () => socket });
    req.on('error', reject);
    req.on('close', () => reject(new Error('Connection closed'))); // no effect once settled
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new ProxyError(502, 'RESPONSE_TOO_LARGE', 'The camera sent more data than the proxy accepts.',
            `The limit is ${maxBytes} bytes. This tool reads metadata, not photos or video.`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.end();
  });
}

function toProxyError(error, target) {
  if (error instanceof ProxyError) return error;
  const where = target ? target.hostHeader : 'the camera';
  switch (error.code) {
    case 'ECONNREFUSED':
      return new ProxyError(502, 'CONN_REFUSED', `${where} refused the connection.`,
        'Check the port shown on the camera and that CCAPI is turned on.');
    case 'EHOSTUNREACH': case 'ENETUNREACH': case 'EHOSTDOWN': case 'EADDRNOTAVAIL':
    case 'ENOTFOUND': case 'EAI_AGAIN':
      return new ProxyError(502, 'HOST_UNREACHABLE', `${where} cannot be reached.`,
        'Check that this laptop is connected to the camera\'s Wi-Fi and that the address is right.');
    case 'ETIMEDOUT':
      return timeoutError();
    case 'ERR_SSL_WRONG_VERSION_NUMBER': case 'ERR_SSL_PACKET_LENGTH_TOO_LONG': case 'EPROTO':
      return new ProxyError(502, 'NETWORK', `${where} did not complete a secure connection.`,
        'The camera may be using HTTP on this port. Try http:// instead.');
    default:
      return new ProxyError(502, 'NETWORK', `The connection to ${where} failed.`,
        target && !target.tls ? 'If the camera uses HTTPS on this port, try https:// instead.' : undefined,
        error.code ? { cause: error.code } : undefined);
  }
}

function timeoutError() {
  return new ProxyError(504, 'TIMEOUT', 'The camera did not answer in time.',
    'Check the Wi-Fi connection and wake the camera, since it may have gone to sleep.');
}

async function fetchFromCamera(target, cameraPath, options) {
  const { credentials = null, pin = null, timeoutMs, maxBytes, controller = new AbortController() } = options;
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(timeoutError()), timeoutMs);
  try {
    const resolved = await resolveTarget(target, signal);
    const attempt = async (authorization) => {
      const socket = await openSocket(resolved, signal);
      try {
        if (resolved.tls) checkCertificate(socket, pin);
        return await sendRequest(socket, resolved, cameraPath, authorization, maxBytes);
      } finally {
        socket.destroy();
      }
    };
    // Credentials are sent only after the camera asks for them, in the scheme it asks for.
    const first = await attempt(null);
    if (first.status !== 401 || !credentials) return first;
    const authorization = answerChallenge(first.headers['www-authenticate'], credentials, cameraPath);
    return authorization ? await attempt(authorization) : first;
  } catch (error) {
    throw toProxyError(signal.aborted ? signal.reason : error, target);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Discovery ---------- */

function privateInterfaces() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && isPrivateAddress(entry.address))
    .map((entry) => entry.address);
}

// Not a subnet scan: only the common camera address and the .1/.2 hosts of our own networks.
function defaultCandidates(ownAddresses) {
  const hosts = new Set(['192.168.1.2']);
  for (const address of ownAddresses) {
    const prefix = address.slice(0, address.lastIndexOf('.'));
    hosts.add(`${prefix}.1`).add(`${prefix}.2`);
  }
  return [...hosts].filter((host) => !ownAddresses.includes(host)).map((host) => `http://${host}:${CCAPI_PORT}`);
}

async function probe(baseUrl, source) {
  try {
    const { status, body } = await fetchFromCamera(parseTarget(baseUrl), '/ccapi',
      { timeoutMs: PROBE_TIMEOUT_MS, maxBytes: MAX_CAMERA_BYTES });
    const isCcapi = status === 200
      && Object.keys(JSON.parse(body.toString('utf8')) || {}).some((key) => /^ver\d+$/.test(key));
    return isCcapi || status === 401 ? { baseUrl, source, name: null, status } : null;
  } catch {
    return null; // nothing there, or not CCAPI
  }
}

// Canon addresses seen since start, so a camera that changes Wi-Fi mode is found again.
const seenHosts = new Set();

// Returns private addresses of devices whose SSDP reply mentions Canon, each with its description URL.
function ssdpSearch(ownAddresses, notes) {
  const message = Buffer.from([
    'M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 1', 'ST: ssdp:all', '', '',
  ].join('\r\n'));
  const found = new Map();
  const searches = ownAddresses.map((address) => new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = () => {
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      resolve();
    };
    const timer = setTimeout(finish, SSDP_WAIT_MS);
    socket.on('error', (error) => {
      notes.push(`SSDP search failed on ${address} (${error.code || 'error'}).`);
      finish();
    });
    socket.on('message', (reply, from) => {
      const text = reply.toString('latin1');
      if (!/canon/i.test(text) || !isPrivateAddress(from.address)) return;
      const location = /^location:\s*(\S+)/im.exec(text)?.[1] || null;
      if (location || !found.has(from.address)) found.set(from.address, location);
      seenHosts.add(from.address);
    });
    socket.bind(0, address, () => {
      try {
        socket.setMulticastInterface(address);
        socket.send(message, 1900, '239.255.255.250');
      } catch (error) {
        socket.emit('error', error);
      }
    });
  }));
  return Promise.all(searches).then(() => [...found].slice(0, MAX_SSDP_PROBES));
}

function parseLocation(value) {
  const match = /^http:\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})(\/[A-Za-z0-9._~\/-]*)$/.exec(value || '');
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new ProxyError(400, 'BAD_TARGET', 'The device address is not valid.');
  if (!isPrivateAddress(match[1])) throw notPrivate();
  return { host: match[1], location: match[0] };
}

function isOwnLocation(location, host) {
  try {
    return parseLocation(location).host === host;
  } catch {
    return false;
  }
}

// Where an EOS Utility camera could be: typed or seen addresses, then the usual access point ones.
function eosHosts(requested) {
  if (requested) {
    if (!isPrivateAddress(requested)) throw notPrivate();
    return [requested];
  }
  return [...new Set([...seenHosts, ...defaultCandidates(privateInterfaces()).map((url) => new URL(url).hostname)])];
}

// candidates and ssdp can be overridden so tests stay off the real network.
async function discover({ candidates, ssdp = true } = {}) {
  const own = privateInterfaces();
  const notes = [];
  const dlna = [];
  const urls = candidates || defaultCandidates(own);
  const tried = urls.map((url) => `${url}/ccapi`);
  if (!own.length) notes.push('This laptop has no private IPv4 address. Join the camera\'s Wi-Fi first.');

  const searchSsdp = async () => {
    if (!ssdp || !own.length) return [];
    tried.push('SSDP search (UDP 239.255.255.250:1900)');
    const hosts = await ssdpSearch(own, notes);
    if (!hosts.length) notes.push('No Canon device answered the SSDP search. A firewall can also block replies.');
    for (const [host, location] of hosts) {
      if (location && isOwnLocation(location, host)) dlna.push({ location, host });
    }
    const extra = hosts.map(([host]) => `http://${host}:${CCAPI_PORT}`).filter((url) => !urls.includes(url));
    tried.push(...extra.map((url) => `${url}/ccapi`));
    return Promise.all(extra.map((url) => probe(url, 'ssdp')));
  };

  const [probed, announced] = await Promise.all([
    Promise.all(urls.map((url) => probe(url, 'probe'))),
    searchSsdp(),
  ]);
  const cameras = [...probed, ...announced].filter(Boolean);
  if (cameras.some((camera) => camera.status === 401)) {
    notes.push('A device that asks for sign-in was found. It could be something other than a camera.');
  }
  if (!cameras.length) {
    notes.push(`Only HTTP on port ${CCAPI_PORT} is checked. Type the address shown on the camera if it differs.`);
  }
  return { cameras, dlna, tried, notes };
}

/* ---------- HTTP server ---------- */

function sendJson(res, status, value, headers) {
  res.writeHead(status, {
    ...COMMON_HEADERS,
    'Content-Security-Policy': API_CSP,
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(JSON.stringify(value));
}

function sendError(res, error) {
  const { code, message, hint, details } = error;
  const headers = error.status === 405 ? { Allow: 'GET' } : undefined;
  sendJson(res, error.status, { error: { code, message, hint, details } }, headers);
}

async function handleCamera(req, res, query, limits) {
  const target = parseTarget(query.get('target'));
  const cameraPath = checkCameraPath(query.get('path'));
  const credentials = readCredentials(req.headers);
  const pin = parsePin(req.headers['x-camera-cert-pin']);

  // Stop bothering the camera when the browser gives up.
  const controller = new AbortController();
  res.on('close', () => controller.abort(new ProxyError(502, 'NETWORK', 'The request was cancelled.')));

  const answer = await fetchFromCamera(target, cameraPath, { credentials, pin, controller, ...limits });
  // Only status, body and content type are passed on. Cookies, redirects and challenges are dropped.
  res.writeHead(answer.status, {
    ...COMMON_HEADERS,
    'Content-Security-Policy': API_CSP,
    'Content-Type': answer.headers['content-type'] || 'application/octet-stream',
    'X-Camera-Response': '1',
  });
  res.end(answer.body);
}

// Runs one of the non-CCAPI readers and reports its failures in the proxy's usual format.
async function sendDetails(res, read) {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  try {
    sendJson(res, 200, await read(controller.signal));
  } catch (error) {
    if (!(error instanceof CameraError)) throw error;
    throw new ProxyError(502, error.code, error.message, error.hint);
  }
}

async function serveStatic(req, res, pathname) {
  const file = STATIC_FILES.get(pathname);
  const body = file && await fs.promises.readFile(path.join(__dirname, file)).catch(() => null);
  if (!body) {
    res.writeHead(404, { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
    return;
  }
  res.writeHead(200, {
    ...COMMON_HEADERS,
    'Content-Security-Policy': APP_CSP,
    'Content-Type': CONTENT_TYPES[path.extname(file)],
  });
  res.end(body);
}

async function handle(req, res, port, options) {
  checkHost(req, port);
  // The raw path is matched exactly and never decoded, so traversal has nothing to work on.
  const [pathname] = req.url.split('?', 1);
  const query = new URLSearchParams(req.url.slice(pathname.length));
  const isApi = pathname.startsWith('/api/');
  if (isApi) checkCaller(req, port);
  if (req.method !== 'GET') {
    throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only GET is supported. This tool never changes the camera.');
  }
  if (!isApi) return serveStatic(req, res, pathname);

  switch (pathname) {
    case '/api/health':
      return sendJson(res, 200, { ok: true, app: APP, version: VERSION });
    case '/api/discover':
      requireProxyHeader(req);
      return sendJson(res, 200, await discover(options.discovery));
    case '/api/camera':
      requireProxyHeader(req);
      return handleCamera(req, res, query, {
        timeoutMs: options.timeoutMs || CAMERA_TIMEOUT_MS,
        maxBytes: options.maxBytes || MAX_CAMERA_BYTES,
      });
    case '/api/dlna': {
      requireProxyHeader(req);
      const { location } = parseLocation(query.get('location'));
      return sendDetails(res, async (signal) => ({ details: await readDlna(location, { signal }) }));
    }
    case '/api/eos': {
      requireProxyHeader(req);
      const hosts = eosHosts(query.get('host'));
      return sendDetails(res, async (signal) => (
        await readEosUtility(hosts, { ...options.eos, signal }) || { host: null, details: null }));
    }
    default:
      throw new ProxyError(404, 'PATH_NOT_ALLOWED', 'There is no such API path.');
  }
}

/** options: { timeoutMs, maxBytes, discovery: { candidates, ssdp } }. The caller must call listen(). */
function createServer(options = {}) {
  const server = http.createServer((req, res) => {
    handle(req, res, server.address().port, options).catch((error) => {
      if (res.headersSent) return res.destroy();
      if (error instanceof ProxyError) return sendError(res, error);
      console.error(`Unexpected error: ${error.message}`); // never includes request headers
      return sendError(res, new ProxyError(500, 'NETWORK', 'The local proxy had an internal error.'));
    });
  });
  return server;
}

function main() {
  const port = process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be a number between 1 and 65535.');
    process.exit(1);
  }
  const server = createServer();
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use. The app may already be running at http://localhost:${port}/.`);
      console.error(`To use another port: PORT=${port === 65535 ? port - 1 : port + 1} node server.js`);
    } else {
      console.error(`Could not start on port ${port}: ${error.message}`);
    }
    process.exit(1);
  });
  server.listen(port, LISTEN_HOST, () => {
    console.log(`Canon Camera Details is running at http://localhost:${port}/`);
    console.log('Only this computer can open it. Press Ctrl+C to stop.');
  });
}

if (require.main === module) main();

module.exports = { createServer, discover };
