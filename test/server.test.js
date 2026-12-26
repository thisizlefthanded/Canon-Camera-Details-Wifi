'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { createServer } = require('../server.js');
const mockCamera = require('../dev/mock-camera.js');

const closers = [];
after(() => Promise.all(closers.map((close) => close())));

function listen(server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  closers.push(() => new Promise((done) => {
    server.close(done);
    sockets.forEach((socket) => socket.destroy());
  }));
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function startCamera(options) {
  const camera = await mockCamera.start({ port: 0, ...options });
  closers.push(camera.close);
  return camera;
}

// http.request rather than fetch: tests need to set Host and send unnormalised paths.
function request(port, url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function camera(target, cameraPath = '/ccapi', headers = {}, port = proxy) {
  const query = new URLSearchParams({ target, path: cameraPath });
  return request(port, `/api/camera?${query}`, { headers: { 'X-CCD-Proxy': '1', ...headers } });
}

function assertProxyError(res, status, code) {
  assert.equal(res.status, status);
  assert.equal(res.json.error.code, code);
  assert.ok(res.json.error.message);
  assert.equal(res.headers['x-camera-response'], undefined);
}

let proxy;
let plain;
before(async () => {
  proxy = await listen(createServer());
  plain = await startCamera();
});

test('health reports the app', async () => {
  const res = await request(proxy, '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, app: 'canon-camera-details-wifi', version: '0.1.0' });
});

test('foreign Host headers are refused everywhere', async () => {
  for (const host of ['evil.example', `evil.example:${proxy}`, `127.0.0.1:${proxy + 1}`, 'localhost', `localhost.evil.example:${proxy}`]) {
    for (const url of ['/', '/api/health']) {
      assertProxyError(await request(proxy, url, { headers: { Host: host } }), 403, 'FORBIDDEN_ORIGIN');
    }
  }
  for (const host of [`localhost:${proxy}`, `127.0.0.1:${proxy}`, `[::1]:${proxy}`]) {
    assert.equal((await request(proxy, '/api/health', { headers: { Host: host } })).status, 200);
  }
});

test('foreign origins and cross-site requests are refused', async () => {
  const bad = [
    { Origin: 'https://evil.example' }, { Origin: 'null' }, { Origin: `https://localhost:${proxy}` },
    { Origin: `http://localhost:${proxy + 1}` }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
  ];
  for (const headers of bad) assertProxyError(await camera(plain.url, '/ccapi', headers), 403, 'FORBIDDEN_ORIGIN');
  const own = { Origin: `http://localhost:${proxy}`, 'Sec-Fetch-Site': 'same-origin' };
  assert.equal((await camera(plain.url, '/ccapi', own)).status, 200);
});

test('X-CCD-Proxy is required and preflights are never approved', async () => {
  const url = `/api/camera?${new URLSearchParams({ target: plain.url, path: '/ccapi' })}`;
  assertProxyError(await request(proxy, url), 403, 'FORBIDDEN_ORIGIN');
  assertProxyError(await request(proxy, '/api/discover'), 403, 'FORBIDDEN_ORIGIN');
  const preflight = await request(proxy, url, { method: 'OPTIONS' });
  assertProxyError(preflight, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
});

test('only GET is accepted', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await request(proxy, '/api/camera', { method, headers: { 'X-CCD-Proxy': '1' } });
    assertProxyError(res, 405, 'METHOD_NOT_ALLOWED');
  }
});

test('targets outside private networks are refused', async () => {
  const targets = [
    'http://8.8.8.8', 'http://0.0.0.0:8080', 'http://172.32.0.1', 'http://192.169.1.2',
    'http://3232235778', 'http://2130706433', 'http://0x7f000001', 'http://0300.0250.1.2', 'http://127.1',
    'http://[::ffff:192.168.1.2]', 'http://[::ffff:8.8.8.8]', 'http://[::ffff:c0a8:102]', 'http://[::]',
    'http://[2001:4860:4860::8888]', 'http://example.com', 'http://local', 'http://192.168.1.2.example.com',
  ];
  for (const target of targets) {
    const res = await camera(target);
    assert.equal(res.json.error.code, 'TARGET_NOT_PRIVATE', target);
    assert.equal(res.status, 403);
  }
});

test('malformed targets are refused', async () => {
  const targets = [
    '', 'not a url', 'ftp://192.168.1.2', 'file:///etc/passwd', 'http://user:pw@192.168.1.2', 'http://192.168.1.2@8.8.8.8',
    'http://192.168.1.2/path', 'http://192.168.1.2?x=1', 'http://192.168.1.2#x', 'http://192.168.1.2:0',
    'http://192.168.1.2:70000', 'http://192.168.1.2\r\nX: y', 'http://192.168.1.2\\@8.8.8.8',
  ];
  for (const target of targets) {
    const res = await camera(target);
    assert.equal(res.json.error.code, 'BAD_TARGET', target);
    assert.equal(res.status, 400);
  }
});

test('paths outside /ccapi are refused', async () => {
  const count = plain.requests.length;
  const paths = [
    '', '/', '/ccapiX', '/admin', 'ccapi', '/ccapi/../admin', '/ccapi/..', '/ccapi/./x', '/ccapi//x', '//evil/ccapi',
    '/ccapi/%2e%2e/admin', '/ccapi/%252e%252e/admin', '/ccapi/..%2fadmin', '/ccapi\\..\\admin', '/ccapi/x\r\nHost: evil',
    '/ccapi/x y', '/ccapi/x#y',
  ];
  for (const value of paths) {
    const res = await camera(plain.url, value);
    assert.equal(res.json.error.code, 'PATH_NOT_ALLOWED', value);
    assert.equal(res.status, 403);
  }
  assert.equal(plain.requests.length, count);
});

test('camera answers pass through with their status', async () => {
  const info = await camera(plain.url, '/ccapi/ver100/deviceinformation');
  assert.equal(info.status, 200);
  assert.equal(info.headers['x-camera-response'], '1');
  assert.equal(info.headers['content-type'], 'application/json');
  assert.equal(info.json.productname, 'DEMO EOS (simulated)');
  const missing = await camera(plain.url, '/ccapi/ver100/nothing');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['x-camera-response'], '1');
});

test('redirects are not followed and other camera headers are dropped', async () => {
  const port = await listen(http.createServer((req, res) => {
    res.writeHead(302, { Location: 'http://8.8.8.8/', 'Set-Cookie': 'a=b', 'X-Other': 'y', 'Access-Control-Allow-Origin': '*' });
    res.end();
  }));
  const res = await camera(`http://127.0.0.1:${port}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers['x-camera-response'], '1');
  for (const name of ['location', 'set-cookie', 'x-other', 'access-control-allow-origin']) {
    assert.equal(res.headers[name], undefined, name);
  }
});

for (const auth of ['basic', 'digest']) {
  test(`${auth} sign-in`, async () => {
    const cam = await startCamera({ auth });
    const login = { 'X-Camera-User': 'demo', 'X-Camera-Password': 'demo' };

    const anonymous = await camera(cam.url);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers['x-camera-response'], '1');
    assert.equal(anonymous.headers['www-authenticate'], undefined);

    cam.requests.length = 0;
    const ok = await camera(cam.url, '/ccapi/ver100/deviceinformation?a=1', login);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.serialnumber, 'DEMO-000000');
    // Nothing is sent before the camera asks.
    assert.deepEqual(cam.requests.map((r) => Boolean(r.headers.authorization)), [false, true]);
    assert.match(cam.requests[1].headers.authorization, new RegExp(`^${auth} `, 'i'));

    const wrong = await camera(cam.url, '/ccapi', { ...login, 'X-Camera-Password': 'nope' });
    assert.equal(wrong.status, 401);
  });
}

test('encoded credentials reach the camera as UTF-8, and control characters are refused', async () => {
  let seen;
  const port = await listen(http.createServer((req, res) => {
    seen = req.headers.authorization;
    res.writeHead(seen ? 200 : 401, { 'WWW-Authenticate': 'Basic realm="x"' });
    res.end('{}');
  }));
  const target = `http://127.0.0.1:${port}`;
  const login = { 'X-Camera-User': encodeURIComponent('józef'), 'X-Camera-Password': encodeURIComponent('a:b %') };
  assert.equal((await camera(target, '/ccapi', login)).status, 200);
  assert.equal(Buffer.from(seen.split(' ')[1], 'base64').toString(), 'józef:a:b %');
  assertProxyError(await camera(target, '/ccapi', { 'X-Camera-User': 'a%0d%0ab' }), 400, 'BAD_TARGET');
  assertProxyError(await camera(target, '/ccapi', { 'X-Camera-User': '%zz' }), 400, 'BAD_TARGET');
});

test('untrusted certificate, then pin, then success', async () => {
  const cam = await startCamera({ https: true, auth: 'digest' });
  const login = { 'X-Camera-User': 'demo', 'X-Camera-Password': 'demo' };

  const untrusted = await camera(cam.url, '/ccapi', login);
  assertProxyError(untrusted, 502, 'TLS_UNTRUSTED');
  const { fingerprint256, subject, validTo } = untrusted.json.error.details;
  assert.match(fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(subject, 'CN=Simulated camera');
  assert.ok(Date.parse(validTo) > Date.now());

  const wrongPin = Array(32).fill('00').join(':');
  const mismatch = await camera(cam.url, '/ccapi', { ...login, 'X-Camera-Cert-Pin': wrongPin });
  assertProxyError(mismatch, 502, 'TLS_PIN_MISMATCH');
  assert.equal(mismatch.json.error.details.fingerprint256, fingerprint256);
  assert.equal(cam.requests.length, 0, 'no HTTP request may be sent before the certificate is approved');

  const pinned = await camera(cam.url, '/ccapi', { ...login, 'X-Camera-Cert-Pin': fingerprint256 });
  assert.equal(pinned.status, 200);
  assert.ok(pinned.json.ver100);

  assertProxyError(await camera(cam.url, '/ccapi', { 'X-Camera-Cert-Pin': 'abc' }), 400, 'BAD_TARGET');
});

test('HTTPS to a plain HTTP port is a clear network error', async () => {
  const res = await camera(plain.url.replace('http:', 'https:'));
  assertProxyError(res, 502, 'NETWORK');
  assert.match(res.json.error.hint, /http:\/\//);
});

test('refused connection', async () => {
  const server = net.createServer();
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  await new Promise((resolve) => server.close(resolve));
  assertProxyError(await camera(`http://127.0.0.1:${port}`), 502, 'CONN_REFUSED');
});

test('timeout before headers and in the middle of a body', async () => {
  const quick = await listen(createServer({ timeoutMs: 200 }));
  const silent = await listen(net.createServer());
  assertProxyError(await camera(`http://127.0.0.1:${silent}`, '/ccapi', {}, quick), 504, 'TIMEOUT');
  const stalled = await listen(http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '100' });
    res.write('{');
  }));
  assertProxyError(await camera(`http://127.0.0.1:${stalled}`, '/ccapi', {}, quick), 504, 'TIMEOUT');
});

test('a dropped connection or a non-HTTP reply is a network error', async () => {
  const dropper = await listen(net.createServer((socket) => socket.once('data', () => socket.destroy())));
  assertProxyError(await camera(`http://127.0.0.1:${dropper}`), 502, 'NETWORK');
  const babbler = await listen(net.createServer((socket) => socket.end('hello\r\n\r\n')));
  assertProxyError(await camera(`http://127.0.0.1:${babbler}`), 502, 'NETWORK');
});

test('oversized responses are cut off', async () => {
  const small = await listen(createServer({ maxBytes: 1000 }));
  const big = await listen(http.createServer((req, res) => res.end('x'.repeat(req.url.endsWith('fits') ? 1000 : 1001))));
  assert.equal((await camera(`http://127.0.0.1:${big}`, '/ccapi/fits', {}, small)).status, 200);
  assertProxyError(await camera(`http://127.0.0.1:${big}`, '/ccapi/big', {}, small), 502, 'RESPONSE_TOO_LARGE');
});

test('discovery reports CCAPI devices and ignores other servers', async () => {
  const locked = await startCamera({ auth: 'basic' });
  const other = `http://127.0.0.1:${await listen(http.createServer((req, res) => res.end('<html>')))}`;
  const port = await listen(createServer({ discovery: { ssdp: false, candidates: [plain.url, locked.url, other] } }));
  const res = await request(port, '/api/discover', { headers: { 'X-CCD-Proxy': '1' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.cameras, [
    { baseUrl: plain.url, source: 'probe', name: null, status: 200 },
    { baseUrl: locked.url, source: 'probe', name: null, status: 401 },
  ]);
  assert.equal(res.json.tried.length, 3);
  assert.ok(Array.isArray(res.json.notes));
});

test('only allowlisted files are served', async () => {
  const urls = [
    '/server.js', '/package.json', '/.git/config', '/dev/mock-camera.js', '/test/server.test.js', '/lib/', '/lib/other.js',
    '/lib/../server.js', '/lib/%2e%2e/server.js', '/..%2fserver.js', '//server.js', '/README.md',
  ];
  for (const url of urls) assert.equal((await request(proxy, url)).status, 404, url);
});

test('a port in use gives a readable message', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(proxy) } });
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 1);
  assert.match(output, /already in use/);
  assert.doesNotMatch(output, /at .*\.js:\d+/);
});
