'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ccapi = require('../lib/ccapi.js');
const demo = require('../lib/demo.js');
const fileMetadata = require('../lib/file-metadata.js');

// --- Helpers ------------------------------------------------------------------

const ok = (data) => ({ ok: true, status: 200, data, error: null });
const http = (status) => ({ ok: false, status, data: null, error: { code: 'HTTP_' + status, message: 'HTTP ' + status } });

// Serves `routes`, records every requested path, answers 404 otherwise.
function fakeCamera(routes) {
  const requested = [];
  const fetchJson = async (p) => {
    requested.push(p);
    return p in routes ? routes[p] : http(404);
  };
  return { fetchJson, requested };
}

const row = (details, key) => details.endpoints.find((e) => e.key === key);
const DEVICE = '/ccapi/ver100/deviceinformation';

// --- buildBaseUrl ---------------------------------------------------------------

test('buildBaseUrl accepts valid addresses', () => {
  const cases = [
    [{ ...ccapi.DEFAULTS }, 'http://192.168.1.2:8080'],
    [{ host: ' 192.168.1.2 ' }, 'http://192.168.1.2:8080'],
    [{ protocol: 'https', host: 'camera.local', port: '8443' }, 'https://camera.local:8443'],
    [{ protocol: 'https:', host: 'camera.local', port: 443 }, 'https://camera.local'],
    // A pasted URL wins over the other fields, and its path is dropped.
    [{ protocol: 'http', host: 'https://10.0.0.5:8443/ccapi/ver100', port: 8080 }, 'https://10.0.0.5:8443'],
    [{ protocol: 'https', host: 'http://10.0.0.5/ccapi', port: 8080 }, 'http://10.0.0.5'],
    [{ host: '10.0.0.5:9000/ccapi', port: 8080 }, 'http://10.0.0.5:9000'],
    [{ host: 'fe80::1', port: 8080 }, 'http://[fe80::1]:8080'],
    [{ host: '[fe80::1]', port: 8080 }, 'http://[fe80::1]:8080'],
    [{ host: '[fe80::1]:9000', port: 8080 }, 'http://[fe80::1]:9000'],
    [{ host: 'http://[fe80::1]:9000/ccapi' }, 'http://[fe80::1]:9000'],
    [{ host: 'http://[fe80::1]/ccapi' }, 'http://[fe80::1]']
  ];
  for (const [input, expected] of cases) assert.equal(ccapi.buildBaseUrl(input), expected, JSON.stringify(input));
});

test('buildBaseUrl rejects bad input with a readable message', () => {
  const cases = [
    [undefined, /Enter the camera address/],
    [{ host: '' }, /Enter the camera address/],
    [{ host: '   ' }, /Enter the camera address/],
    [{ host: null }, /Enter the camera address/],
    ...[0, -1, 65536, 'abc', '80.5', '1e3'].map((port) => [{ host: '10.0.0.5', port }, /Port must be/]),
    [{ host: '10.0.0.5:99999' }, /Port must be/],
    [{ host: 'http://10.0.0.5:99999/' }, /Port must be/],
    [{ host: 'http://10.0.0.5:/' }, /Port must be/],
    [{ host: '10.0.0.5', protocol: 'ftp' }, /http or https/],
    [{ host: 'ftp://10.0.0.5' }, /http or https/],
    [{ host: 'http://user:secret@10.0.0.5/' }, /user name and password/],
    [{ host: '192.168.1' }, /not a complete IPv4/],
    [{ host: 'http://192.168.1:8080' }, /not a complete IPv4/],
    [{ host: 'bad host' }, /not a valid camera address/],
    [{ host: 'http://' }, /not a valid camera address/],
    [{ host: 'fe80::zz' }, /not a valid camera address/]
  ];
  for (const [input, pattern] of cases) assert.throws(() => ccapi.buildBaseUrl(input), pattern, JSON.stringify(input));
});

// --- Demo profiles ----------------------------------------------------------------

test('demo profiles are listed, obviously fake, and never report a shutter count', async () => {
  assert.deepEqual(demo.profiles.map((p) => p.id), ['full', 'partial', 'auth', 'malformed']);
  for (const profile of demo.profiles) {
    assert.ok(profile.label && profile.description);
    const details = await ccapi.collectDetails(demo.createFetch(profile.id));
    assert.equal(details.reachable, true, profile.id);
    assert.deepEqual(details.shutter, { state: 'not-reported', candidates: [] }, profile.id);
    if (details.fields.model) assert.equal(details.fields.model, 'DEMO EOS (simulated)');
  }
  assert.throws(() => demo.createFetch('nope'), /Unknown demo profile/);
  assert.throws(() => demo.createFetch('toString'), /Unknown demo profile/);
});

test('demo "full" fills every section', async () => {
  const d = await ccapi.collectDetails(demo.createFetch('full'));
  assert.equal(d.fatal, null);
  assert.deepEqual(d.versions, ['ver100', 'ver110']);
  assert.equal(d.fields.serial, 'DEMO-000000');
  assert.equal(d.fields.temperature, 'normal');
  assert.equal(d.batteries.length, 1);
  assert.deepEqual(d.lens, { mount: true, name: 'DEMO 50mm lens (simulated)' });
  assert.deepEqual(d.storage, [{ name: 'card1', access: 'readwrite', maxBytes: 64000000000, freeBytes: 48000000000, items: 321 }]);
  assert.ok(d.endpoints.every((e) => e.state === 'ok'));
  assert.equal(row(d, 'storage').path, '/ccapi/ver110/devicestatus/storage');
});

test('demo "partial" separates missing, busy and empty', async () => {
  const d = await ccapi.collectDetails(demo.createFetch('partial'));
  assert.equal(d.fatal, null);
  assert.equal(d.lens, null);
  assert.equal(row(d, 'lens').state, 'ok');
  assert.match(row(d, 'lens').message, /No lens/);
  assert.equal(row(d, 'storage').state, 'error');
  assert.equal(row(d, 'storage').status, 503);
  assert.equal(row(d, 'temperature').state, 'unsupported');
  assert.equal(d.batteries[0].level, 'low');
});

test('demo "auth" is reachable but fatal with status 401', async () => {
  const d = await ccapi.collectDetails(demo.createFetch('auth'));
  assert.equal(d.fatal.status, 401);
  assert.equal(d.fatal.code, 'HTTP_401');
  assert.deepEqual(Object.keys(d.raw), ['/ccapi']);
});

test('demo "malformed" keeps good values and flags the rest', async () => {
  const d = await ccapi.collectDetails(demo.createFetch('malformed'));
  assert.equal(d.fields.model, 'DEMO EOS (simulated)');
  assert.equal(d.fields.serial, null);
  for (const key of ['battery', 'batterylist', 'lens', 'storage', 'temperature']) {
    assert.equal(row(d, key).state, 'malformed', key);
  }
});

test('demo responses are fresh copies', async () => {
  const fetchJson = demo.createFetch('full');
  (await fetchJson(DEVICE)).data.productname = 'changed';
  assert.equal((await fetchJson(DEVICE)).data.productname, 'DEMO EOS (simulated)');
});

// --- collectDetails -----------------------------------------------------------------

test('highest advertised readable version is used, numerically, and nothing unadvertised is requested', async () => {
  const camera = fakeCamera({
    '/ccapi': ok({
      ver100: [{ url: DEVICE, get: true }, { path: '/ccapi/ver100/devicestatus/lens', get: true }],
      ver1000: [{ path: '/ccapi/ver1000/deviceinformation', get: true }],
      ver110: [{ path: '/ccapi/ver110/deviceinformation' }, { path: '/ccapi/ver110/devicestatus/lens', get: false }]
    }),
    '/ccapi/ver1000/deviceinformation': ok({ productname: 'X' }),
    '/ccapi/ver100/devicestatus/lens': ok({ name: 'L' })
  });
  const d = await ccapi.collectDetails(camera.fetchJson);
  assert.deepEqual(camera.requested, ['/ccapi', '/ccapi/ver1000/deviceinformation', '/ccapi/ver100/devicestatus/lens']);
  assert.deepEqual(d.versions, ['ver100', 'ver110', 'ver1000']);
  assert.equal(d.fields.model, 'X');
  assert.equal(row(d, 'battery').state, 'unsupported');
});

test('absolute API URLs contribute only their path, and only under /ccapi', async () => {
  const camera = fakeCamera({
    '/ccapi': ok({
      ver100: [
        { url: 'http://evil.example:9999/ccapi/ver100/deviceinformation?x=1', get: true },
        { url: 'http://evil.example/other/devicestatus/battery', get: true },
        { url: '/ccapi/../admin/devicestatus/lens', get: true },
        { url: '/ccapi/%2e%2e/%2e%2e/devicestatus/storage', get: true },
        { url: '/ccapiX/ver100/devicestatus/temperature', get: true },
        { url: 'http://[bad', get: true }
      ]
    }),
    [DEVICE]: ok({ productname: 'X' })
  });
  const d = await ccapi.collectDetails(camera.fetchJson);
  assert.deepEqual(camera.requested, ['/ccapi', DEVICE]);
  assert.equal(d.fields.model, 'X');
});

test('an unusable API list falls back to ver100', async () => {
  const lists = [null, [], 'text', 7, {}, { ver100: null }, { ver100: [null, {}] }, { other: [{ path: DEVICE }] }];
  for (const list of lists) {
    const camera = fakeCamera({ '/ccapi': ok(list), [DEVICE]: ok({ productname: 'X' }) });
    const d = await ccapi.collectDetails(camera.fetchJson);
    assert.equal(d.fatal, null);
    assert.equal(d.fields.model, 'X', JSON.stringify(list));
    assert.equal(row(d, 'apilist').state, 'malformed');
    assert.equal(row(d, 'lens').state, 'unsupported');
    assert.equal(camera.requested.length, 7);
  }
  // A 200 whose body was not JSON arrives as ok:false with a 2xx status.
  const camera = fakeCamera({ '/ccapi': http(200), [DEVICE]: ok({ productname: 'X' }) });
  assert.equal((await ccapi.collectDetails(camera.fetchJson)).fields.model, 'X');
});

test('failures on /ccapi are fatal and keep error details', async () => {
  const error = { code: 'TLS_UNTRUSTED', message: 'm', hint: 'h', details: { fingerprint256: 'AA' } };
  const d = await ccapi.collectDetails(async () => ({ ok: false, status: null, data: null, error }));
  assert.equal(d.reachable, false);
  assert.deepEqual(d.fatal, { ...error, status: null });
  const missing = await ccapi.collectDetails(async () => http(404));
  assert.equal(missing.reachable, true);
  assert.equal(missing.fatal.status, 404);
});

test('a throwing or misbehaving fetchJson never rejects', async () => {
  const list = ok({ ver100: [{ path: DEVICE, get: true }, { path: '/ccapi/ver100/devicestatus/lens', get: true }] });
  for (const bad of [() => { throw new Error('boom'); }, () => Promise.reject(null), () => undefined, () => [], () => ({})]) {
    const fatal = await ccapi.collectDetails(bad);
    assert.equal(fatal.reachable, false);
    assert.ok(fatal.fatal.code && fatal.fatal.message);

    const later = await ccapi.collectDetails((p) => (p === '/ccapi' ? list : bad()));
    assert.equal(later.fatal, null);
    assert.equal(row(later, 'deviceinformation').state, 'error');
    assert.equal(row(later, 'lens').state, 'error');
  }
});

test('null, array and scalar payloads are malformed, not crashes', async () => {
  const suffixes = ['deviceinformation', 'devicestatus/battery', 'devicestatus/batterylist', 'devicestatus/lens',
    'devicestatus/storage', 'devicestatus/temperature'];
  const list = ok({ ver100: suffixes.map((s) => ({ path: '/ccapi/ver100/' + s, get: true })) });
  for (const payload of [null, undefined, [], [1], 'x', 5, true, {}]) {
    const d = await ccapi.collectDetails(async (p) => (p === '/ccapi' ? list : ok(payload)));
    for (const e of d.endpoints.slice(1)) assert.equal(e.state, 'malformed', e.key + ' ' + JSON.stringify(payload));
    assert.deepEqual([d.batteries, d.lens, d.storage], [[], null, []]);
  }
});

test('requests are sequential; progress ends at total and its errors are ignored', async () => {
  const inner = demo.createFetch('full');
  let active = 0;
  const events = [];
  await ccapi.collectDetails(async (p) => {
    assert.equal(++active, 1);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    return inner(p);
  }, (e) => { events.push(e); throw new Error('ui bug'); });
  assert.equal(events[0].done, 0);
  assert.equal(events.at(-1).done, events.at(-1).total);
});

test('shutter scan reports only explicitly named, non-negative integers', async () => {
  const scan = async (data) => (await ccapi.collectDetails(fakeCamera({
    '/ccapi': ok({ ver100: [{ path: DEVICE, get: true }] }), [DEVICE]: ok(data)
  }).fetchJson)).shutter;

  assert.deepEqual(await scan({ productname: 'X', status: [{ Shutter_Count: 1234 }] }), {
    state: 'candidate', candidates: [{ path: DEVICE, field: 'status.0.Shutter_Count', value: 1234 }]
  });
  for (const key of ['shuttercount', 'shotcount', 'shuttercounter', 'shutterCount']) {
    assert.equal((await scan({ [key]: '42' })).candidates[0].value, 42, key);
  }
  for (const data of [
    { contentsnumber: 1234 }, { storagelist: [{ contentsnumber: 9 }] }, { filenumber: 5 }, { remainingshotcount: 5 },
    { shutterspeed: 125 }, { shuttercount: -1 }, { shuttercount: 1.5 }, { shuttercount: null }, { shuttercount: 'many' }, { shuttercount: '' }
  ]) {
    assert.equal((await scan(data)).state, 'not-reported', JSON.stringify(data));
  }
});

// --- Synthetic image files ---------------------------------------------------------------

const ascii = (tag, value) => ({ tag, type: 2, count: value.length + 1, data: () => Buffer.from(value + '\0', 'latin1') });
const short = (tag, value) => ({ tag, type: 3, count: 1, data: (w) => w.u16(value) });
const long = (tag, value) => ({ tag, type: 4, count: 1, data: (w) => w.u32(value) });
const rational = (tag, n, d) => ({ tag, type: 5, count: 1, data: (w) => Buffer.concat([w.u32(n), w.u32(d)]) });
const blob = (tag, bytes) => ({ tag, type: 7, count: bytes.length, data: () => bytes });

const writer = (le) => ({
  u16: (v) => { const b = Buffer.alloc(2); le ? b.writeUInt16LE(v) : b.writeUInt16BE(v); return b; },
  u32: (v) => { const b = Buffer.alloc(4); le ? b.writeUInt32LE(v) : b.writeUInt32BE(v); return b; }
});

function ifd(w, offset, entries) {
  const table = [w.u16(entries.length)];
  const extra = [];
  let next = offset + 2 + entries.length * 12 + 4;
  for (const e of entries) {
    const data = e.data(w);
    table.push(w.u16(e.tag), w.u16(e.type), w.u32(e.count));
    if (data.length <= 4) {
      table.push(Buffer.concat([data, Buffer.alloc(4 - data.length)]));
    } else {
      table.push(w.u32(next));
      extra.push(data);
      next += data.length;
    }
  }
  return Buffer.concat([...table, w.u32(0), ...extra]);
}

// `signature` lets a CR2 marker sit between the TIFF header and IFD0.
function tiff(le, ifd0, exif, signature = Buffer.alloc(0)) {
  const w = writer(le);
  const at = 8 + signature.length;
  let first = ifd(w, at, exif ? [...ifd0, long(0x8769, 0)] : ifd0);
  let second = Buffer.alloc(0);
  if (exif) {
    const exifAt = at + first.length;
    first = ifd(w, at, [...ifd0, long(0x8769, exifAt)]);
    second = ifd(w, exifAt, exif);
  }
  return Buffer.concat([Buffer.from(le ? 'II' : 'MM'), w.u16(42), w.u32(at), signature, first, second]);
}

const IFD0 = [ascii(0x010f, 'Canon'), ascii(0x0110, 'TEST BODY'), ascii(0x0131, 'fw')];
const MAKER = Buffer.alloc(20, 7);
const EXIF = [
  rational(0x829a, 1, 250), rational(0x829d, 28, 10), short(0x8827, 400), ascii(0x9003, '2024:01:02 03:04:05'),
  rational(0x920a, 50, 1), blob(0x927c, MAKER), ascii(0xa430, 'PRIVATE OWNER'), ascii(0xa431, 'SN1'), ascii(0xa434, 'TEST LENS')
];
const EXPECTED = {
  Make: 'Canon', Model: 'TEST BODY', Software: 'fw', 'Date taken': '2024:01:02 03:04:05', 'Body serial number': 'SN1',
  'Lens model': 'TEST LENS', 'Exposure time': '1/250 s', Aperture: 'f/2.8', ISO: '400', 'Focal length': '50 mm'
};

const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), writer(false).u16(body.length + 2), body]);
const jpeg = (block) => Buffer.concat([
  Buffer.from([0xff, 0xd8]), segment(0xe0, Buffer.from('JFIF\0')), Buffer.from([0xff]), // stray fill byte
  segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), block])), Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])
]);

const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([writer(false).u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
};
const largeBox = (type, body) => Buffer.concat([
  writer(false).u32(1), Buffer.from(type, 'latin1'), writer(false).u32(0), writer(false).u32(body.length + 16), body
]);
const CANON_UUID = Buffer.from('85c0b687820f11e08111f4ce462b6a48', 'hex');
const cr3 = (le) => Buffer.concat([
  box('ftyp', Buffer.from('crx \0\0\0\x01crx isom', 'latin1')),
  largeBox('free', Buffer.alloc(5)),
  box('moov', box('uuid', Buffer.alloc(16, 1)), box('uuid', CANON_UUID,
    box('CNCV', Buffer.from('test')), box('CMT1', tiff(le, IFD0)),
    box('CMT2', tiff(le, EXIF.filter((e) => e.tag !== 0x927c))), box('CMT3', tiff(le, [short(1, 1)])))),
  box('mdat', Buffer.alloc(32))
]);

const toArrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length);
const inspect = (buffer, name) => fileMetadata.inspect(toArrayBuffer(buffer), name);
const values = (result) => Object.fromEntries(result.fields.map((f) => [f.label, f.value]));

const CR2_MARK = Buffer.from([0x43, 0x52, 2, 0, 0, 0, 0, 0]);
const samples = (le) => ({
  JPEG: jpeg(tiff(le, IFD0, EXIF)),
  TIFF: tiff(le, IFD0, EXIF),
  CR2: tiff(le, IFD0, EXIF, CR2_MARK),
  CR3: cr3(le)
});

for (const le of [true, false]) {
  test('reads standard tags from every format, ' + (le ? 'little' : 'big') + ' endian', () => {
    for (const [format, buffer] of Object.entries(samples(le))) {
      const r = inspect(buffer, 'sample');
      assert.equal(r.format, format);
      assert.deepEqual(values(r), EXPECTED, format);
      assert.equal(r.makerNote.present, true, format);
      if (format !== 'CR3') assert.equal(r.makerNote.bytes, MAKER.length);
      assert.deepEqual(r.warnings, [], format);
      assert.equal(r.shutter.state, 'todo');
      assert.ok(!('value' in r.shutter));
      assert.ok(!JSON.stringify(r).includes('PRIVATE OWNER'));
    }
  });
}

test('formats exposure, high ISO and zero values sensibly', () => {
  const read = (...entries) => values(inspect(tiff(true, [], entries)));
  assert.equal(read(rational(0x829a, 3, 10))['Exposure time'], '0.3 s');
  assert.equal(read(rational(0x829a, 30, 1))['Exposure time'], '30 s');
  assert.equal(read(rational(0x829a, 10, 1250))['Exposure time'], '1/125 s');
  assert.equal(read(short(0x8827, 65535), long(0x8832, 102400)).ISO, '102400');
  assert.equal(read(short(0x8827, 65535)).ISO, '65535 or higher');
  assert.deepEqual(read(rational(0x829d, 0, 1), rational(0x920a, 50, 0), short(0xa434, 5), ascii(0xa431, '')), {});
});

test('shutter parsers ship as stubs; the hook passes the MakerNote and marks results unverified', () => {
  for (const p of fileMetadata.shutterParsers) {
    assert.equal(p.status, 'todo');
    assert.equal(p.parse({}), null);
  }
  const buffer = tiff(true, IFD0, EXIF);
  const seen = [];
  fileMetadata.shutterParsers.push(
    { id: 'throws', label: 'throws', status: 'todo', note: '', parse: () => { throw new Error('x'); } },
    { id: 'fake', label: 'fake', status: 'todo', note: '', parse: (c) => { seen.push(c); return 7; } }
  );
  try {
    const r = inspect(buffer);
    assert.equal(r.shutter.state, 'candidate');
    assert.equal(r.shutter.value, 7);
    assert.match(r.shutter.message, /^7 \(unverified/);
    const { bytes, makerNote } = seen[0];
    assert.deepEqual(Buffer.from(bytes.subarray(makerNote.start, makerNote.end)), MAKER);
  } finally {
    fileMetadata.shutterParsers.splice(-2);
  }
});

test('unknown, empty and invalid inputs return a warning', () => {
  for (const input of [null, undefined, 'text', {}, new ArrayBuffer(0), toArrayBuffer(Buffer.from('plain text file')),
    toArrayBuffer(box('ftyp', Buffer.from('heic\0\0\0\0', 'latin1')))]) {
    const r = fileMetadata.inspect(input, 'x.bin');
    assert.equal(r.format, 'unknown');
    assert.ok(r.warnings.length > 0);
  }
});

// --- Robustness ------------------------------------------------------------------------------

// Deterministic generator, so a failure can be reproduced.
function random(seed) {
  let s = seed;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function assertSane(r) {
  assert.ok(['JPEG', 'CR3', 'CR2', 'TIFF', 'unknown'].includes(r.format));
  assert.equal(r.shutter.state, 'todo');
  // Reaching the catch-all would mean a missing bounds check.
  assert.ok(!r.warnings.includes('The file could not be fully parsed.'), r.warnings.join());
}

test('truncation at every length never throws', () => {
  for (const le of [true, false]) {
    for (const buffer of Object.values(samples(le))) {
      for (let n = 0; n < buffer.length; n++) assertSane(inspect(buffer.subarray(0, n)));
    }
  }
});

test('mutated and random bytes never throw', () => {
  const rnd = random(12345);
  const sources = [...Object.values(samples(true)), ...Object.values(samples(false))];
  for (let i = 0; i < 8000; i++) {
    const copy = Buffer.from(sources[i % sources.length]);
    for (let j = 0; j < 1 + (i % 6); j++) copy[Math.floor(rnd() * copy.length)] = rnd() < 0.3 ? 0xff : Math.floor(rnd() * 256);
    assertSane(inspect(copy));

    const noise = Buffer.from(Array.from({ length: 64 }, () => Math.floor(rnd() * 256)));
    [Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('II*\0\x08\0\0\0', 'latin1'), Buffer.from('\0\0\0\x0cftypcrx ', 'latin1')][i % 3].copy(noise);
    assertSane(inspect(noise));
  }
});

test('large hostile files finish quickly', () => {
  const size = 32 * 1024 * 1024;
  const fill = Buffer.alloc(size, 0xff); // endless JPEG fill bytes
  fill[1] = 0xd8;
  const boxes = Buffer.alloc(size); // millions of minimal boxes
  for (let i = 0; i + 8 <= size; i += 8) boxes[i + 3] = 8;
  box('ftyp', Buffer.from('crx \0\0\0\0', 'latin1')).copy(boxes);
  const loop = tiff(true, IFD0, []); // Exif pointer aimed back at IFD0
  loop.writeUInt32LE(8, 8 + 2 + 3 * 12 + 8);
  for (const buffer of [fill, boxes, loop]) {
    const started = process.hrtime.bigint();
    assertSane(inspect(buffer));
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
  }
});

// --- Browser loading ----------------------------------------------------------------------------

test('libs attach to globalThis.CCD as classic scripts without module or require', async () => {
  const context = vm.createContext({ URL, TextDecoder });
  for (const name of ['ccapi.js', 'demo.js', 'file-metadata.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lib', name), 'utf8'), context);
  }
  const model = await vm.runInContext("CCD.ccapi.collectDetails(CCD.demo.createFetch('full')).then((d) => d.fields.model)", context);
  assert.equal(model, 'DEMO EOS (simulated)');
  assert.equal(vm.runInContext('typeof CCD.fileMetadata.inspect', context), 'function');
});
