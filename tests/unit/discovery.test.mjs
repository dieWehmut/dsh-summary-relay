import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { decodeMdnsPacket, DiscoveryService, discoverySshTargets, DISCOVERY_PROTOCOL, encodeMdnsQuery, encodeMdnsResponse, localAddress, MDNS_SERVICE } from '../../lib/discovery.mjs';
// Regression tests for the archived discovery codec only; every socket is synthetic.
function config(extra = {}) {
  return { hostId: 'self', discovery: 'none', quietMs: 1000, intervalMs: 1000, discoveryPort: 53540,
    mdnsPort: 5353, mdnsAddress: '224.0.0.251', discoveryAddress: '255.255.255.255', ...extra };
}

class FakeSocket extends EventEmitter {
  constructor() { super(); this.sent = []; this.closed = false; }
  bind(port, address) { this.bound = { port, address }; queueMicrotask(() => this.emit('listening')); }
  setBroadcast(value) { this.broadcast = value; }
  addMembership(value) { this.membership = value; }
  send(data, port, address, callback) { this.sent.push({ data, port, address }); callback?.(); }
  close(callback) { this.closed = true; callback?.(); }
}

test('mDNS query and response round-trip through the native codec', () => {
  const query = encodeMdnsQuery();
  assert.equal(query.readUInt16BE(4), 1);
  const packet = encodeMdnsResponse({ hostId: 'peer', port: 53540, address: '192.0.2.17' });
  const peers = decodeMdnsPacket(packet);
  assert.deepEqual(peers.map(({ hostId, address, port, method }) => ({ hostId, address, port, method })), [{ hostId: 'peer', address: '192.0.2.17', port: 53540, method: 'mdns' }]);
  assert.equal(MDNS_SERVICE, '_dsh-shared-memory._tcp.local');
  assert.throws(() => decodeMdnsPacket(Buffer.alloc(2)));
  assert.deepEqual(decodeMdnsPacket(Buffer.alloc(12)), []);
  assert.throws(() => encodeMdnsResponse({ hostId: 'x'.repeat(64), port: 1, address: '127.0.0.1' }));
  assert.throws(() => encodeMdnsResponse({ hostId: 'x', port: 1, address: 'not-an-ip' }));
});

test('localAddress selects a non-internal IPv4 address or loopback', () => {
  assert.equal(localAddress({ eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.2' }] }), '192.168.1.2');
  assert.equal(localAddress({ lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] }), '127.0.0.1');
});

test('broadcast discovery filters datagrams and expires old peers', async (t) => {
  const socket = new FakeSocket();
  let now = 0;
  const service = new DiscoveryService(config({ discovery: 'broadcast', intervalMs: 1000 }), { socketFactory: () => socket, now: () => now });
  t.after(() => service.stop());
  const discovered = [];
  const lost = [];
  service.on('peer', (peer) => discovered.push(peer.hostId));
  service.on('lost', (peer) => lost.push(peer.hostId));
  await service.start();
  assert.equal(socket.broadcast, true);
  socket.emit('message', Buffer.from('bad json'), { address: '192.0.2.17' });
  socket.emit('message', Buffer.from(JSON.stringify({ protocol: DISCOVERY_PROTOCOL, hostId: 'peer', port: 53540 })), { address: '192.0.2.17' });
  socket.emit('message', Buffer.from(JSON.stringify({ protocol: DISCOVERY_PROTOCOL, hostId: 'self', port: 53540 })), { address: '192.0.2.5' });
  socket.emit('message', Buffer.from(JSON.stringify({ protocol: 'wrong', hostId: 'other', port: 53540 })), { address: '192.0.2.3' });
  assert.deepEqual(discovered, ['peer']);
  assert.equal(service.listPeers()[0].address, '192.0.2.17');
  now = 3000;
  service.prune();
  assert.deepEqual(lost, ['peer']);
  assert.equal(service.listPeers().length, 0);
  await service.stop();
  assert.equal(socket.closed, true);
});

test('mDNS mode decodes peer messages and emits malformed packet errors', async (t) => {
  const socket = new FakeSocket();
  const service = new DiscoveryService(config({ discovery: 'mdns', mdnsPort: 15353 }), { socketFactory: () => socket });
  const errors = [];
  service.on('error', (error) => errors.push(error));
  t.after(() => service.stop());
  await service.start();
  socket.emit('message', encodeMdnsResponse({ hostId: 'peer', port: 53540, address: '192.0.2.17' }), { address: '192.0.2.17' });
  assert.equal(service.listPeers()[0].hostId, 'peer');
  socket.emit('message', Buffer.alloc(1), {});
  assert.equal(errors.at(-1).code, 'ERR_DISCOVERY');
});

test('both protocols advertise and startup failures clean every socket', async () => {
  const sockets = [new FakeSocket(), new FakeSocket()];
  const service = new DiscoveryService(config({ discovery: 'both', intervalMs: 1000 }), { socketFactory: () => sockets.shift() });
  await service.start();
  assert.equal(service.sockets.length, 2);
  service.advertise();
  assert.ok(service.sockets[0].sent.length >= 1);
  assert.ok(service.sockets[1].sent.length >= 2);
  await service.stop();
  const failing = new FakeSocket();
  failing.bind = () => { throw new Error('bind denied'); };
  const broken = new DiscoveryService(config({ discovery: 'broadcast' }), { socketFactory: () => failing });
  await assert.rejects(broken.start(), { code: 'ERR_DISCOVERY' });
  assert.equal(broken.sockets.length, 0);
  const none = new DiscoveryService(config());
  await none.start();
  await none.stop();
});

test('event subscribers are isolated and can unsubscribe', () => {
  const service = new DiscoveryService(config());
  const warnings = [];
  const logger = (event) => warnings.push(event);
  service.logger = logger;
  let calls = 0;
  const unsubscribe = service.on('peer', () => { calls += 1; throw new Error('consumer failed'); });
  service.remember({ hostId: 'peer' });
  assert.equal(calls, 1);
  assert.equal(warnings[0].event, 'discovery.handler_error');
  unsubscribe();
  service.remember({ hostId: 'peer' });
  assert.equal(calls, 1);
});

test('one mDNS socket retains three independent nodes and resolves multiple safe targets', async (t) => {
  const socket = new FakeSocket();
  const service = new DiscoveryService(config({ discovery: 'mdns', mdnsPort: 15353 }), { socketFactory: () => socket });
  t.after(() => service.stop());
  await service.start();
  for (const [hostId, address] of [['peer-a', '192.0.2.21'], ['peer-b', '192.0.2.22'], ['peer-c', '192.0.2.23']]) {
    socket.emit('message', encodeMdnsResponse({ hostId, port: 53540, address }), { address });
  }
  assert.deepEqual(service.listPeers().map((peer) => peer.hostId).sort(), ['peer-a', 'peer-b', 'peer-c']);
  assert.deepEqual(discoverySshTargets(service.listPeers()), ['summary@192.0.2.21', 'summary@192.0.2.22', 'summary@192.0.2.23']);
  assert.deepEqual(discoverySshTargets([
    ...service.listPeers(), { protocol: DISCOVERY_PROTOCOL, address: 'root@192.0.2.24' },
    { protocol: 'wrong', address: '192.0.2.25' }, { protocol: DISCOVERY_PROTOCOL, address: 'bad target' },
  ]), ['summary@192.0.2.21', 'summary@192.0.2.22', 'summary@192.0.2.23']);
});
