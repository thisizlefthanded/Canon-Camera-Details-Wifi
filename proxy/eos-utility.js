'use strict';

/*
 * Reads camera details over PTP/IP (TCP 15740), the protocol behind Canon's "EOS Utility" Wi-Fi mode.
 * Codes and layouts were checked against libgphoto2 (camlibs/ptp2: ptp.h, ptpip.c, ptp-pack.c).
 *
 * Confirmed on an EOS 760D (firmware 1.0.0). That body reports no shutter counter.
 */

const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const { emptyDetails, CameraError } = require('./details');

const PORT = 15740;
const NAME = 'Canon Camera Details'; // shown on the camera when it asks to pair
const CONNECT_MS = 1500;
const APPROVAL_MS = 30000; // time to press OK on the camera
const REPLY_MS = 8000;
const MAX_PACKET = 4 * 1024 * 1024;
const MAX_EVENT_READS = 12;

const PACKET = {
  INIT_COMMAND: 1, INIT_COMMAND_ACK: 2, INIT_EVENT: 3, INIT_EVENT_ACK: 4, INIT_FAIL: 5,
  REQUEST: 6, RESPONSE: 7, START_DATA: 9, DATA: 10, END_DATA: 12, PING: 13, PONG: 14,
};

/*
 * The only operations this app can send. None captures, deletes, formats or changes a setting.
 * SetRemoteMode and SetEventMode switch the current connection to computer control so the camera
 * reports its state; both are switched back before disconnecting.
 */
const OP = Object.freeze({
  GetDeviceInfo: 0x1001,
  OpenSession: 0x1002,
  CloseSession: 0x1003,
  SetRemoteMode: 0x9114,
  SetEventMode: 0x9115,
  GetEvent: 0x9116,
  RequestDevicePropValue: 0x9127, // asks for a value; it arrives through GetEvent
});
const ALLOWED = new Set(Object.values(OP));

const OK = 0x2001;
const PROP_VALUE_CHANGED = 0xc189;
const PROP = { Battery: 0xd111, ShutterCounter: 0xd1ac, Serial: 0xd1af, LensName: 0xd1d8 };
const BATTERY_LEVEL = { 0: 'low', 1: '50', 2: '100', 4: '75', 5: '25' };

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const hexCode = (n) => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;

function packet(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), u32(type), body]);
}

// The camera remembers a computer by this ID, so it must stay the same between runs.
function computerId() {
  return crypto.createHash('sha256').update(`canon-camera-details:${os.hostname()}`).digest().subarray(0, 16);
}

/** Tries all hosts at once and keeps the first that connects. Returns null if none does. */
function connectFirst(hosts, port, signal) {
  return new Promise((resolve) => {
    const sockets = [];
    let left = hosts.length;
    let done = false;
    const finish = (found) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      for (const { socket } of sockets) if (socket !== found?.socket) socket.destroy();
      resolve(found);
    };
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, CONNECT_MS);
    signal?.addEventListener('abort', cancel, { once: true });
    if (!left || signal?.aborted) return finish(null);
    for (const host of hosts) {
      const socket = net.connect({ host, port });
      const entry = { host, socket };
      sockets.push(entry);
      socket.once('connect', () => finish(entry));
      socket.on('error', () => { left -= 1; if (!left) finish(null); }); // stays attached to absorb late errors
    }
  });
}

/** Splits a socket into PTP/IP packets. */
class Channel {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.packets = [];
    this.waiting = null;
    this.failure = null;
    socket.on('data', (chunk) => this.receive(chunk));
    socket.on('error', () => this.fail());
    socket.on('close', () => this.fail());
  }

  fail(error) {
    this.failure = this.failure || error
      || new CameraError('PTP_CLOSED', 'The camera closed the connection.', 'Keep the camera on its EOS Utility connection screen and try again.');
    this.waiting?.reject(this.failure);
    this.waiting = null;
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const length = this.buffer.readUInt32LE(0);
      if (length < 8 || length > MAX_PACKET) {
        this.fail(new CameraError('PTP_BAD_REPLY', 'The device did not answer like a camera.'));
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < length) return;
      const type = this.buffer.readUInt32LE(4);
      const data = this.buffer.subarray(8, length);
      this.buffer = this.buffer.subarray(length);
      if (type === PACKET.PING) { this.socket.write(packet(PACKET.PONG)); continue; }
      if (this.waiting) {
        this.waiting.resolve({ type, data });
        this.waiting = null;
      } else {
        this.packets.push({ type, data });
      }
    }
  }

  next(timeoutMs, timeoutError) {
    if (this.packets.length) return Promise.resolve(this.packets.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(timeoutError || new CameraError('TIMEOUT', 'The camera did not answer in time.', 'Wake the camera and try again.'));
      }, timeoutMs);
      const settle = (done) => (value) => { clearTimeout(timer); done(value); };
      this.waiting = { resolve: settle(resolve), reject: settle(reject) };
    });
  }
}

async function handshake(command, host, port, approvalMs) {
  command.socket.write(packet(PACKET.INIT_COMMAND, computerId(), Buffer.from(`${NAME}\0`, 'utf16le'), u32(0x00010000)));
  const ack = await command.next(approvalMs, new CameraError('PAIRING_NEEDED',
    'The camera is reachable but did not accept this laptop.',
    'On the camera, register a new EOS Utility (Remote control) connection, then approve "Canon Camera Details".'));
  if (ack.type === PACKET.INIT_FAIL) {
    throw new CameraError('PAIRING_REFUSED', 'The camera refused this laptop.',
      'It is probably paired with another computer. Register a new EOS Utility connection on the camera.');
  }
  if (ack.type !== PACKET.INIT_COMMAND_ACK || ack.data.length < 4) {
    throw new CameraError('PTP_BAD_REPLY', 'The device did not answer like a camera.');
  }

  // PTP/IP requires a second connection for events, even though Canon's state is polled on the first.
  const found = await connectFirst([host], port);
  if (!found) throw new CameraError('PTP_CLOSED', 'The camera did not open its event connection.');
  const events = new Channel(found.socket);
  try {
    events.socket.write(packet(PACKET.INIT_EVENT, ack.data.subarray(0, 4)));
    const reply = await events.next(REPLY_MS);
    if (reply.type !== PACKET.INIT_EVENT_ACK) throw new CameraError('PTP_BAD_REPLY', 'The camera refused its event connection.');
  } catch (error) {
    events.socket.destroy();
    throw error;
  }
  return events;
}

function createSender(channel) {
  let transaction = 0;
  return async function send(code, ...params) {
    if (!ALLOWED.has(code)) throw new Error(`Operation ${hexCode(code)} is not on the read-only list.`);
    // OpenSession must use transaction 0; so may GetDeviceInfo before a session exists.
    const id = code === OP.OpenSession || code === OP.GetDeviceInfo ? 0 : (transaction += 1);
    channel.socket.write(packet(PACKET.REQUEST, u32(1), u16(code), u32(id), ...params.map(u32)));
    const parts = [];
    let size = 0;
    for (;;) {
      const { type, data } = await channel.next(REPLY_MS);
      if (type === PACKET.DATA || type === PACKET.END_DATA) {
        size += data.length;
        if (size > MAX_PACKET) throw new CameraError('PTP_BAD_REPLY', 'The camera sent more data than expected.');
        parts.push(data.subarray(4));
      } else if (type === PACKET.RESPONSE && data.length >= 2) {
        return { code: data.readUInt16LE(0), data: Buffer.concat(parts) };
      }
    }
  };
}

function parseDeviceInfo(buffer) {
  let at = 0;
  const read16 = () => { at += 2; return buffer.readUInt16LE(at - 2); };
  const read32 = () => { at += 4; return buffer.readUInt32LE(at - 4); };
  const readText = () => {
    const bytes = buffer.readUInt8(at) * 2;
    const text = buffer.toString('utf16le', at + 1, at + 1 + bytes);
    at += 1 + bytes;
    return text.replace(/\0[\s\S]*$/, '').trim() || null;
  };
  const skipCodes = () => { const count = read32(); at += count * 2; };
  read16(); read32(); read16(); readText(); read16();
  for (let i = 0; i < 5; i += 1) skipCodes(); // operations, events, properties, capture and image formats
  return { manufacturer: readText(), model: readText(), version: readText(), serial: readText() };
}

/** Canon's event block: repeated { size, code, property, value }, ended by an empty record. */
function collectProperties(buffer, properties) {
  let records = 0;
  for (let at = 0; at + 8 <= buffer.length;) {
    const size = buffer.readUInt32LE(at);
    const code = buffer.readUInt32LE(at + 4);
    if (size < 8 || at + size > buffer.length || (size === 8 && code === 0)) break;
    if (code === PROP_VALUE_CHANGED && size >= 12) {
      properties.set(buffer.readUInt32LE(at + 8), buffer.subarray(at + 12, at + size));
    }
    records += 1;
    at += size;
  }
  return records;
}

function propText(properties, code) {
  const value = properties.get(code);
  return value ? value.toString('latin1').replace(/\0[\s\S]*$/, '').trim() || null : null;
}

const propNumber = (properties, code, bytes) => {
  const value = properties.get(code);
  return value && value.length >= bytes ? value.readUIntLE(0, bytes) : null;
};

async function readProperties(send) {
  const properties = new Map();
  const remote = await send(OP.SetRemoteMode, 1);
  const events = await send(OP.SetEventMode, 1);
  if (remote.code !== OK || events.code !== OK) return { properties, failed: remote.code !== OK ? remote.code : events.code };
  try {
    const drain = async () => {
      for (let i = 0; i < MAX_EVENT_READS; i += 1) {
        const reply = await send(OP.GetEvent);
        if (reply.code !== OK || !collectProperties(reply.data, properties)) return;
      }
    };
    await drain();
    const missing = Object.values(PROP).filter((code) => !properties.has(code));
    // A body without a property answers with an error, which is fine.
    for (const code of missing) await send(OP.RequestDevicePropValue, code);
    if (missing.length) await drain();
  } finally {
    // Hand the camera back in its normal state, whatever happened above.
    await send(OP.SetEventMode, 0).catch(() => {});
    await send(OP.SetRemoteMode, 0).catch(() => {});
  }
  return { properties, failed: null };
}

function buildDetails(info, { properties, failed }) {
  const details = emptyDetails('eos-utility');
  const lens = propText(properties, PROP.LensName);
  const battery = propNumber(properties, PROP.Battery, 2);
  const shutter = propNumber(properties, PROP.ShutterCounter, 4);
  const serial = propText(properties, PROP.Serial) || info.serial;

  // Seen on an EOS 760D: "3-1.0.0" for firmware 1.0.0. The unedited text stays in the raw data.
  const firmware = info.version && info.version.replace(/^\d+-(?=\d+\.\d+\.\d+$)/, '');
  Object.assign(details.fields, { model: info.model, manufacturer: info.manufacturer, firmware, serial });
  if (battery !== null) {
    details.batteries.push({ name: null, kind: null, level: BATTERY_LEVEL[battery] || `unknown (code ${battery})`, quality: null });
  }
  if (lens) details.lens = { mount: null, name: lens };
  // Some values mean "no data"; never show them as a count.
  const hasCount = shutter !== null && shutter > 0 && shutter < 0xffffffff;
  if (hasCount) {
    details.shutter = {
      state: 'candidate',
      candidates: [{ path: `EOS Utility property ${hexCode(PROP.ShutterCounter)}`, field: 'ShutterCounter', value: shutter }],
    };
  }

  const row = (key, label, code, present, message) => details.endpoints.push({
    key, label, path: `property ${hexCode(code)}`, status: null, state: present ? 'ok' : failed ? 'error' : 'unsupported',
    message: present ? '' : failed ? `The camera refused remote mode (${hexCode(failed)}).` : message || 'Not reported by this camera.',
  });
  details.endpoints.push({ key: 'deviceinfo', label: 'Device information', path: `operation ${hexCode(OP.GetDeviceInfo)}`, state: 'ok', status: null, message: '' });
  row('battery', 'Battery', PROP.Battery, battery !== null);
  row('lens', 'Lens', PROP.LensName, properties.has(PROP.LensName));
  row('shutter', 'Shutter counter', PROP.ShutterCounter, hasCount, shutter === null ? '' : `The camera sent ${shutter}, which is not a usable count.`);

  details.raw['EOS Utility device information'] = { status: null, data: { ...info, serialnumber: info.serial, serial: undefined }, error: null };
  // Codes only for other properties: their raw bytes may hold the owner's name.
  details.raw['EOS Utility properties'] = {
    status: null,
    data: {
      batteryCode: battery, lensName: lens, shutterCounter: shutter, serialnumber: propText(properties, PROP.Serial),
      reportedPropertyCodes: [...properties.keys()].sort((a, b) => a - b).map(hexCode),
    },
    error: null,
  };
  return details;
}

/** Returns details, or null when no host accepts a connection. Throws CameraError if one does but cannot be read. */
async function readEosUtility(hosts, { port = PORT, approvalMs = APPROVAL_MS, signal } = {}) {
  // The port is never probed first: opening and dropping it could disturb a camera waiting to pair.
  const found = await connectFirst(hosts, port, signal);
  if (!found) return null;
  const command = new Channel(found.socket);
  const cancel = () => found.socket.destroy();
  signal?.addEventListener('abort', cancel, { once: true });
  let events;
  try {
    events = await handshake(command, found.host, port, approvalMs);
    const send = createSender(command);
    const reply = await send(OP.GetDeviceInfo);
    if (reply.code !== OK) throw new CameraError('PTP_BAD_REPLY', `The camera refused to identify itself (${hexCode(reply.code)}).`);
    let info;
    try {
      info = parseDeviceInfo(reply.data);
    } catch {
      throw new CameraError('PTP_BAD_REPLY', 'The camera sent device information this app cannot read.');
    }
    const session = await send(OP.OpenSession, 1);
    if (session.code !== OK) throw new CameraError('PTP_BAD_REPLY', `The camera refused a session (${hexCode(session.code)}).`);
    const state = await readProperties(send);
    await send(OP.CloseSession).catch(() => {});
    return { host: found.host, details: buildDetails(info, state) };
  } finally {
    signal?.removeEventListener('abort', cancel);
    events?.socket.destroy();
    found.socket.destroy();
  }
}

module.exports = { readEosUtility, collectProperties, createSender, OP, PROP, PACKET, packet, PORT };
