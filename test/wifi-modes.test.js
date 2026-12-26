'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { createServer } = require('../server');
const { start } = require('../dev/mock-eos-utility');
const { readEosUtility, collectProperties, createSender, OP } = require('../proxy/eos-utility');
const { readDlna } = require('../proxy/dlna');

const HOST = '127.0.0.1';
const HEADERS = { 'X-CCD-Proxy': '1' };

async function withServer(server, run) {
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  try {
    return await run(`http://${HOST}:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/* ---------- EOS Utility ---------- */

test('reads details and an unverified shutter count over PTP/IP', async () => {
  const camera = await start({ port: 0 });
  const { details } = await readEosUtility([HOST], { port: camera.port });
  await camera.close();
  assert.equal(details.fields.model, 'DEMO EOS (simulated)');
  assert.equal(details.fields.serial, 'DEMO-000000');
  assert.equal(details.fields.firmware, '0.0.0');
  assert.equal(details.batteries[0].level, '75');
  assert.equal(details.lens.name, 'DEMO 50mm lens (simulated)');
  assert.equal(details.shutter.state, 'candidate');
  assert.equal(details.shutter.candidates[0].value, 123456);

  // Only listed operations were sent, and the camera was handed back afterwards.
  const allowed = Object.values(OP);
  assert.ok(camera.operations.every(({ code }) => allowed.includes(code)));
  assert.deepEqual(camera.operations.slice(-3),
    [{ code: OP.SetEventMode, parameter: 0 }, { code: OP.SetRemoteMode, parameter: 0 }, { code: OP.CloseSession, parameter: null }]);
});

test('the operation list contains no command that writes, captures or deletes', async () => {
  assert.deepEqual(Object.values(OP).sort(), [0x1001, 0x1002, 0x1003, 0x9114, 0x9115, 0x9116, 0x9127].sort());
  const send = createSender({ socket: { write() { assert.fail('nothing may be sent'); } } });
  for (const code of [0x100b, 0x100e, 0x100f, 0x1016, 0x9110, 0x910f]) await assert.rejects(send(code), /read-only list/);
});

test('missing or unusable shutter values are never shown', async () => {
  for (const shutter of [null, 0, 0xffffffff]) {
    const camera = await start({ port: 0, shutter });
    const { details } = await readEosUtility([HOST], { port: camera.port });
    await camera.close();
    assert.equal(details.shutter.state, 'not-reported');
    assert.deepEqual(details.shutter.candidates, []);
  }
});

test('silent, refusing and absent cameras are told apart', async () => {
  const silent = await start({ port: 0, silent: true });
  await assert.rejects(readEosUtility([HOST], { port: silent.port, approvalMs: 100 }), { code: 'PAIRING_NEEDED' });
  await silent.close();
  const refusing = await start({ port: 0, refuse: true });
  await assert.rejects(readEosUtility([HOST], { port: refusing.port }), { code: 'PAIRING_REFUSED' });
  const { port } = refusing;
  await refusing.close();
  assert.equal(await readEosUtility([HOST], { port }), null);
});

test('damaged event blocks do not throw or loop', () => {
  for (let i = 0; i < 2000; i += 1) {
    const block = Buffer.from(Array.from({ length: i % 64 }, () => Math.floor(Math.random() * (i % 3 ? 256 : 14))));
    collectProperties(block, new Map());
  }
});

test('/api/eos needs the proxy header and a private host', async () => {
  const camera = await start({ port: 0 });
  await withServer(createServer({ eos: { port: camera.port } }), async (url) => {
    assert.equal((await fetch(`${url}/api/eos?host=${HOST}`)).status, 403);
    assert.equal((await fetch(`${url}/api/eos?host=8.8.8.8`, { headers: HEADERS })).status, 403);
    const body = await (await fetch(`${url}/api/eos?host=${HOST}`, { headers: HEADERS })).json();
    assert.equal(body.host, HOST);
    assert.equal(body.details.source, 'eos-utility');
  });
  await camera.close();
});

/* ---------- DLNA ---------- */

function jpeg(model) {
  // Little-endian TIFF: IFD0 (Make, Model, Exif pointer) -> Exif (serial, MakerNote) -> Canon tag 0x0007.
  const strings = [];
  let at = 200;
  const entry = (tag, type, count, value) => { const b = Buffer.alloc(12); b.writeUInt16LE(tag); b.writeUInt16LE(type, 2); b.writeUInt32LE(count, 4); b.writeUInt32LE(value, 8); return b; };
  const ascii = (tag, value) => { const data = Buffer.from(`${value}\0`); const e = entry(tag, 2, data.length, at); strings.push(data); at += data.length; return e; };
  const ifd = (...entries) => Buffer.concat([Buffer.from([entries.length, 0]), ...entries, Buffer.alloc(4)]);
  const parts = Buffer.concat([
    Buffer.from('II*\0\x08\0\0\0', 'latin1'),
    ifd(ascii(0x010f, 'Canon'), ascii(0x0110, model), entry(0x8769, 4, 1, 50)),
    ifd(ascii(0xa431, 'DEMO-000000'), entry(0x927c, 7, 18, 80)),
    ifd(ascii(0x0007, 'Firmware Version 0.0.0')),
  ]);
  const tiff = Buffer.concat([parts, Buffer.alloc(200 - parts.length), ...strings]);
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(tiff.length + 8, 4);
  return Buffer.concat([head, Buffer.from('Exif\0\0'), tiff, Buffer.from([0xff, 0xd9])]);
}

function dlnaCamera({ photoModel = 'DEMO EOS', photoUrl = '/photo', manufacturer = 'Canon', requests = [] } = {}) {
  const escape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/photo') return res.end(jpeg(photoModel));
    if (req.url === '/desc.xml') {
      return res.end(`<root><device><friendlyName>DEMO EOS  </friendlyName><manufacturer>${manufacturer}</manufacturer><UDN>uuid:demo</UDN>`
        + '<serviceList><service><serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType><controlURL>/control</controlURL></service></serviceList></device></root>');
    }
    const atRoot = body.includes('<ObjectID>0<');
    const listing = atRoot ? '<container id="C/1/" parentID="0"><dc:title>SD</dc:title></container>'
      : '<item id="I1"><dc:title>IMG_0001.JPG</dc:title>'
        + `<res protocolInfo="http-get:*:image/jpeg:DLNA.ORG_PN=JPEG_TN">/thumb</res><res protocolInfo="http-get:*:image/jpeg:;DLNA.ORG_CI=0">${photoUrl}</res></item>`;
    return res.end(`<Result>${escape(listing)}</Result><TotalMatches>${atRoot ? 1 : 3}</TotalMatches>`);
  });
}

test('reads model, serial and firmware in DLNA mode without claiming a shutter count', async () => {
  const requests = [];
  const details = await withServer(dlnaCamera({ requests }), (url) => readDlna(`${url}/desc.xml`));
  assert.equal(details.fields.model, 'DEMO EOS');
  assert.equal(details.fields.serial, 'DEMO-000000');
  assert.equal(details.fields.firmware, '0.0.0');
  assert.equal(details.shutter.state, 'not-reported');
  assert.deepEqual([...new Set(requests)], ['GET /desc.xml', 'POST /control', 'GET /photo']);
});

test('a photo from another camera is not used', async () => {
  const details = await withServer(dlnaCamera({ photoModel: 'OTHER CAMERA' }), (url) => readDlna(`${url}/desc.xml`));
  assert.equal(details.fields.model, 'DEMO EOS');
  assert.equal(details.fields.serial, null);
});

test('photo addresses outside the camera are refused, and other devices rejected', async () => {
  const details = await withServer(dlnaCamera({ photoUrl: 'http://192.0.2.1/photo' }), (url) => readDlna(`${url}/desc.xml`));
  assert.equal(details.endpoints.find((row) => row.key === 'photo').state, 'error');
  await withServer(dlnaCamera({ manufacturer: 'Other' }), (url) => assert.rejects(readDlna(`${url}/desc.xml`), { code: 'DLNA_BAD_REPLY' }));
});

test('/api/dlna accepts only private http addresses', async () => {
  await withServer(createServer(), async (url) => {
    for (const location of ['http://8.8.8.8:80/x', 'https://192.168.1.2:80/x', 'http://user@192.168.1.2:80/x', 'http://camera.local:80/x', '']) {
      const res = await fetch(`${url}/api/dlna?${new URLSearchParams({ location })}`, { headers: HEADERS });
      assert.ok([400, 403].includes(res.status), location);
    }
  });
});
