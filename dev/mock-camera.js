'use strict';

/*
 * A simulated CCAPI camera for testing without hardware. All values are made up.
 * Response shapes follow general knowledge of CCAPI and have not been checked against a real body.
 *
 * node dev/mock-camera.js [--port=8090] [--auth=basic|digest] [--https] [--cors]
 */

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8090;
const USER = 'demo';
const PASSWORD = 'demo';
const REALM = 'Simulated camera';

// There is deliberately no shutter count: no publicly documented CCAPI endpoint for it was found.
const RESPONSES = {
  '/ccapi/ver100/deviceinformation': {
    manufacturer: 'Simulated (not a real camera)',
    productname: 'DEMO EOS (simulated)',
    guid: '00000000-0000-0000-0000-000000000000',
    serialnumber: 'DEMO-000000',
    macaddress: '00:00:00:00:00:00',
    firmwareversion: '0.0.0-demo',
  },
  '/ccapi/ver100/devicestatus/battery': { name: 'DEMO BATTERY', kind: 'battery', level: 'full', quality: 'good' },
  '/ccapi/ver110/devicestatus/batterylist': {
    batterylist: [{ position: 'camera', name: 'DEMO BATTERY', kind: 'battery', level: '80', quality: 'good' }],
  },
  '/ccapi/ver100/devicestatus/lens': { mount: true, name: 'DEMO LENS 50mm (simulated)' },
  '/ccapi/ver100/devicestatus/storage': {
    storagelist: [{
      name: 'demo-card',
      path: '/ccapi/ver100/contents/demo-card',
      accesscapability: 'readwrite',
      maxsize: 64000000000,
      spacesize: 32000000000,
      contentsnumber: 12,
    }],
  },
  '/ccapi/ver100/devicestatus/temperature': { status: 'normal' },
};

function apiList() {
  const list = {};
  for (const endpoint of Object.keys(RESPONSES)) {
    const version = endpoint.split('/')[2];
    (list[version] = list[version] || []).push({ path: endpoint, get: true, post: false, put: false, delete: false });
  }
  return list;
}

// The key exists only for this run: it is read into memory and its folder is deleted at once.
function createCertificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-camera-'));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-subj', '/CN=Simulated camera', '-keyout', keyFile, '-out', certFile], { stdio: 'pipe' });
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('--https needs the openssl command, which was not found.');
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');

function digestIsValid(header, req, nonces) {
  if (!/^Digest /i.test(header)) return false;
  const p = {};
  for (const [, key, quoted, bare] of header.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) p[key] = quoted ?? bare;
  const expected = md5([
    md5(`${USER}:${REALM}:${PASSWORD}`), p.nonce, p.nc, p.cnonce, p.qop, md5(`${req.method}:${req.url}`),
  ].join(':'));
  return nonces.has(p.nonce) && p.username === USER && p.uri === req.url && p.response === expected;
}

/** Starts the mock. Resolves to { url, requests, close }; requests lists what was received, for tests. */
function start({ port = DEFAULT_PORT, auth = null, https: useTls = false, cors = false } = {}) {
  const nonces = new Set();
  const requests = [];

  const isAuthorized = (req) => {
    const header = req.headers.authorization || '';
    if (auth === 'basic') return header === `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
    if (auth === 'digest') return digestIsValid(header, req, nonces);
    return true;
  };

  const challenge = () => {
    if (auth === 'basic') return `Basic realm="${REALM}"`;
    const nonce = crypto.randomBytes(16).toString('hex');
    nonces.add(nonce);
    return `Digest realm="${REALM}", qop="auth", algorithm=MD5, nonce="${nonce}"`;
  };

  const handler = (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const send = (status, body, headers = {}) => {
      if (cors) headers['Access-Control-Allow-Origin'] = '*';
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(body === null ? undefined : JSON.stringify(body));
    };
    // Browsers send the preflight without credentials, so it is answered before the auth check.
    if (cors && req.method === 'OPTIONS') {
      return send(204, null, {
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Authorization, Accept',
      });
    }
    if (!isAuthorized(req)) return send(401, { message: 'Unauthorized' }, { 'WWW-Authenticate': challenge() });
    if (req.method !== 'GET') return send(405, { message: 'Method not allowed' }, { Allow: 'GET' });
    const pathname = req.url.split('?')[0].replace(/\/$/, '');
    if (pathname === '/ccapi') return send(200, apiList());
    if (Object.hasOwn(RESPONSES, pathname)) return send(200, RESPONSES[pathname]);
    return send(404, { message: 'Not found' });
  };

  return new Promise((resolve, reject) => {
    const server = useTls ? https.createServer(createCertificate(), handler) : http.createServer(handler);
    server.once('error', reject);
    server.listen(port, HOST, () => resolve({
      url: `${useTls ? 'https' : 'http'}://${HOST}:${server.address().port}`,
      requests,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

function parseArgs(args) {
  const options = {};
  for (const arg of args) {
    const [name, value] = arg.split('=');
    if (name === '--https' && value === undefined) options.https = true;
    else if (name === '--cors' && value === undefined) options.cors = true;
    else if (name === '--auth' && (value === 'basic' || value === 'digest')) options.auth = value;
    else if (name === '--port' && /^\d+$/.test(value) && value >= 1 && value <= 65535) options.port = Number(value);
    else throw new Error(`Unknown option: ${arg}\nUse: [--port=8090] [--auth=basic|digest] [--https] [--cors]`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { url } = await start(options);
  console.log(`Simulated camera (no real hardware) at ${url}/ccapi`);
  if (options.auth) console.log(`Sign-in: ${options.auth}, user "${USER}", password "${PASSWORD}"`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.code === 'EADDRINUSE' ? 'That port is already in use. Choose another with --port=.' : error.message);
    process.exit(1);
  });
}

module.exports = { start };
