'use strict';

/*
 * Simulated EOS Utility (PTP/IP) camera for tests and UI work. Every value is invented.
 *   node dev/mock-eos-utility.js [--silent]     --silent never answers, like an unpaired camera
 */

const net = require('node:net');
const { OP, PROP, PACKET, packet, PORT } = require('../proxy/eos-utility');

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const text = (value) => (value ? Buffer.concat([Buffer.from([value.length + 1]), Buffer.from(`${value}\0`, 'utf16le')]) : Buffer.from([0]));
const property = (code, value) => Buffer.concat([u32(12 + value.length), u32(0xc189), u32(code), value]);
const END = Buffer.concat([u32(8), u32(0)]);

const DEVICE_INFO = Buffer.concat([
  u16(100), u32(0xb), u16(100), text(''), u16(0),
  u32(1), u16(0x1001), u32(0), u32(0), u32(0), u32(0),
  text('Simulated'), text('DEMO EOS (simulated)'), text('0.0.0-demo'), text('DEMO-000000'),
]);

/** options: { port, silent, refuse, shutter }. Resolves to { port, operations, close }. */
function start({ port = PORT, silent = false, refuse = false, shutter = 123456 } = {}) {
  const operations = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let pending = [];
    const reply = (id, data) => {
      if (data) {
        const half = data.length >> 1; // split, as a real network may
        socket.write(packet(PACKET.START_DATA, u32(id), u32(data.length), u32(0)));
        socket.write(packet(PACKET.DATA, u32(id), data.subarray(0, half)));
        socket.write(packet(PACKET.END_DATA, u32(id), data.subarray(half)));
      }
      socket.write(packet(PACKET.RESPONSE, u16(0x2001), u32(id)));
    };
    const onPacket = (type, data) => {
      if (type === PACKET.INIT_COMMAND) {
        if (silent) return;
        if (refuse) { socket.write(packet(PACKET.INIT_FAIL, u32(1))); return; }
        socket.write(packet(PACKET.INIT_COMMAND_ACK, u32(7), Buffer.alloc(16), Buffer.from('DEMO\0', 'utf16le'), u32(0x10000)));
      } else if (type === PACKET.INIT_EVENT) {
        socket.write(packet(PACKET.INIT_EVENT_ACK));
      } else if (type === PACKET.REQUEST) {
        const code = data.readUInt16LE(4);
        const id = data.readUInt32LE(6);
        const parameter = data.length >= 14 ? data.readUInt32LE(10) : null;
        operations.push({ code, parameter });
        if (code === OP.GetDeviceInfo) return reply(id, DEVICE_INFO);
        if (code === OP.SetEventMode && parameter === 1) {
          pending.push(property(PROP.Battery, u16(4)), property(PROP.LensName, Buffer.from('DEMO 50mm lens (simulated)\0')));
        }
        // Sent only on request, so the request path is exercised too.
        if (code === OP.RequestDevicePropValue && parameter === PROP.ShutterCounter && shutter !== null) {
          pending.push(property(PROP.ShutterCounter, u32(shutter)));
        }
        if (code === OP.GetEvent) {
          const data = Buffer.concat([...pending, END]);
          pending = [];
          return reply(id, data);
        }
        reply(id);
      }
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8 && buffer.length >= buffer.readUInt32LE(0)) {
        const length = buffer.readUInt32LE(0);
        const current = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        onPacket(current.readUInt32LE(4), current.subarray(8));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      port: server.address().port,
      operations,
      close: () => { sockets.forEach((socket) => socket.destroy()); return new Promise((done) => server.close(done)); },
    }));
  });
}

if (require.main === module) {
  start({ silent: process.argv.includes('--silent') })
    .then(({ port }) => console.log(`Simulated EOS Utility camera on 127.0.0.1:${port}. In the app, connect to 127.0.0.1 with a port nothing uses, such as 9.`))
    .catch((error) => { console.error(error.message); process.exit(1); });
}

module.exports = { start };
