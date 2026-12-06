/** UDP LAN discovery: native mDNS service records and a broadcast fallback. @module discovery */

import dgram from 'node:dgram';
import os from 'node:os';
import { sshEndpoint } from './config.mjs';
import { DiscoveryError } from './errors.mjs';
export const DISCOVERY_PROTOCOL = 'dsh-shared-memory-v1';
export const MDNS_SERVICE = '_dsh-shared-memory._tcp.local';

const encodeName = (name) => Buffer.concat([...name.split('.').filter(Boolean).map((part) => {
  const label = Buffer.from(part);
  if (label.length > 63) throw new DiscoveryError('mDNS label exceeds 63 bytes');
  return Buffer.concat([Buffer.from([label.length]), label]);
}), Buffer.from([0])]);

function readName(packet, start, depth = 0) {
  if (depth > 10) throw new DiscoveryError('mDNS compression pointer loop');
  const labels = [];
  let offset = start;
  let next = null;
  while (offset < packet.length) {
    const length = packet[offset];
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) throw new DiscoveryError('truncated mDNS pointer');
      const pointer = ((length & 0x3f) << 8) | packet[offset + 1];
      const target = readName(packet, pointer, depth + 1);
      labels.push(...target.name.split('.').filter(Boolean));
      next ??= offset + 2;
      return { name: labels.join('.'), offset: next };
    }
    if (length === 0) return { name: labels.join('.'), offset: next ?? offset + 1 };
    if (offset + length + 1 > packet.length) throw new DiscoveryError('truncated mDNS name');
    labels.push(packet.subarray(offset + 1, offset + 1 + length).toString('utf8'));
    offset += length + 1;
  }
  throw new DiscoveryError('unterminated mDNS name');
}

/** Encode a minimal standard mDNS question. */
export function encodeMdnsQuery(service = MDNS_SERVICE) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // QDCOUNT: one PTR question.
  return Buffer.concat([header, encodeName(service), Buffer.from([0, 12, 0, 1])]);
}

/** Encode a PTR/SRV/TXT/A answer packet for this plugin's service. */
export function encodeMdnsResponse({ hostId, port, address, service = MDNS_SERVICE, ttl = 120 }) {
  const hostname = `${hostId}.local`;
  const record = (name, type, data, extra = Buffer.alloc(0)) => Buffer.concat([
    encodeName(name), Buffer.from([0, type, 0x80, 0x01]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(ttl); return b; })(),
    (() => { const b = Buffer.alloc(2); b.writeUInt16BE(data.length + extra.length); return b; })(), data, extra,
  ]);
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(port, 4);
  const txt = Buffer.from(`${DISCOVERY_PROTOCOL.length}${DISCOVERY_PROTOCOL}host=${hostId}`, 'utf8');
  const ip = address.split('.').map(Number);
  if (ip.length !== 4 || ip.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) throw new DiscoveryError('invalid IPv4 address');
  return Buffer.concat([
    Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 4, 0, 0, 0, 0]),
    record(service, 12, encodeName(hostname)),
    record(hostname, 33, srv, encodeName(hostname)),
    record(hostname, 16, txt),
    record(hostname, 1, Buffer.from(ip)),
  ]);
}

/**
 * Parse mDNS responses. Returns zero or more independent peer records.
 * Unsupported/truncated records are ignored; malformed DNS framing throws.
 */
export function decodeMdnsPacket(packet, sender = {}) {
  if (!Buffer.isBuffer(packet) || packet.length < 12) throw new DiscoveryError('invalid mDNS packet');
  const questions = packet.readUInt16BE(4);
  const answers = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
  let offset = 12;
  for (let i = 0; i < questions; i += 1) {
    offset = readName(packet, offset).offset + 4;
    if (offset > packet.length) throw new DiscoveryError('truncated mDNS question');
  }
  const records = [];
  for (let i = 0; i < answers; i += 1) {
    const nameResult = readName(packet, offset);
    offset = nameResult.offset;
    if (offset + 10 > packet.length) throw new DiscoveryError('truncated mDNS record header');
    const type = packet.readUInt16BE(offset);
    const length = packet.readUInt16BE(offset + 8);
    const dataOffset = offset + 10;
    const end = dataOffset + length;
    if (end > packet.length) throw new DiscoveryError('truncated mDNS record data');
    const record = { name: nameResult.name, type, ttl: packet.readUInt32BE(offset + 4), packet, dataOffset, length };
    if (type === 33 && length >= 6) {
      record.port = packet.readUInt16BE(dataOffset + 4);
      record.target = readName(packet, dataOffset + 6).name;
    } else if (type === 1 && length === 4) {
      record.address = [...packet.subarray(dataOffset, end)].join('.');
    } else if (type === 12) record.target = readName(packet, dataOffset).name;
    else if (type === 16) {
      record.txt = [];
      let cursor = dataOffset;
      while (cursor < end) {
        const size = packet[cursor];
        if (cursor + size + 1 > end) break;
        record.txt.push(packet.subarray(cursor + 1, cursor + size + 1).toString('utf8'));
        cursor += size + 1;
      }
    }
    records.push(record);
    offset = end;
  }
  const peers = new Map();
  const hosts = new Set(records.filter((record) => record.type === 12 && record.name.toLowerCase() === MDNS_SERVICE).map((record) => record.target));
  for (const record of records.filter((record) => record.type === 33)) hosts.add(record.target);
  for (const host of hosts) {
    const srv = records.find((record) => record.type === 33 && record.target === host);
    const a = records.find((record) => record.type === 1 && record.name === host);
    const txt = records.find((record) => record.type === 16 && record.name === host);
    const hostId = host.replace(/\.local$/i, '');
    if (srv) peers.set(hostId, { hostId, protocol: DISCOVERY_PROTOCOL, address: a?.address ?? sender.address, port: srv.port, method: 'mdns', txt: txt?.txt ?? [], lastSeen: Date.now() });
  }
  return [...peers.values()];
}

function peerFromBroadcast(message, address, selfId) {
  let value;
  try { value = JSON.parse(message.toString('utf8')); } catch { return null; }
  if (!value || value.protocol !== DISCOVERY_PROTOCOL || typeof value.hostId !== 'string' || value.hostId === selfId) return null;
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return null;
  return { hostId: value.hostId, protocol: DISCOVERY_PROTOCOL, address: value.address ?? address, port: value.port, sharedRoot: value.sharedRoot, method: 'broadcast', lastSeen: Date.now() };
}

/** Select a non-internal IPv4 address, or loopback when no LAN interface exists. */
export function localAddress(interfaces = os.networkInterfaces()) {
  return Object.values(interfaces).flat().find((item) => item && item.family === 'IPv4' && !item.internal)?.address ?? '127.0.0.1';
}

function fallbackAddress() {
  try { return localAddress(); } catch { return '127.0.0.1'; }
}

/**
 * Lifecycle-owned LAN discovery service. No external mDNS dependency is needed.
 * Network failures are emitted as structured events; one malformed datagram
 * cannot kill the plugin.
 */
export class DiscoveryService {
  /** @param {object} config @param {{logger?:(event:object)=>void, socketFactory?:()=>object, now?:()=>number}} [options] */
  constructor(config, { logger = () => {}, socketFactory = (type) => dgram.createSocket({ type, reuseAddr: true }), now = Date.now } = {}) {
    this.config = config;
    this.logger = logger;
    this.socketFactory = socketFactory;
    this.now = now;
    this.peers = new Map();
    this.sockets = [];
    this.running = false;
    this.timers = new Set();
    this.handlers = new Map();
    this.address = fallbackAddress();
  }

  /** Subscribe to peer/discovered, peer/lost, log or error. Returns unsubscribe. */
  on(event, handler) {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler);
    this.handlers.set(event, handlers);
    return () => handlers.delete(handler);
  }

  emit(event, value) {
    for (const handler of this.handlers.get(event) ?? []) {
      try { handler(value); } catch (error) { this.logger({ level: 'warn', event: 'discovery.handler_error', error: error.message }); }
    }
  }

  remember(peer) {
    if (peer.hostId === this.config.hostId) return;
    this.peers.set(peer.hostId, { ...peer, lastSeen: this.now() });
    this.emit('peer', peer);
  }

  async bind(socket, port, address, onListening) {
    return new Promise((resolve, reject) => {
      const cleanup = () => { socket.off('error', failed); socket.off('listening', ready); };
      const failed = (error) => { cleanup(); reject(error); };
      const ready = () => { cleanup(); onListening?.(); resolve(); };
      socket.once('error', failed);
      socket.once('listening', ready);
      try { socket.bind(port, address); } catch (error) { cleanup(); reject(error); }
    });
  }

  async start() {
    if (this.running) return this;
    if (this.config.discovery === 'none') return this;
    this.running = true;
    try {
      if (this.config.discovery === 'broadcast' || this.config.discovery === 'both') await this.startBroadcast();
      if (this.config.discovery === 'mdns' || this.config.discovery === 'both') await this.startMdns();
      this.advertise();
      this.timers.add(setInterval(() => this.advertise(), Math.max(1000, Math.floor(this.config.intervalMs / 2))));
      this.timers.add(setInterval(() => this.prune(), Math.max(1000, this.config.quietMs)));
      for (const timer of this.timers) timer.unref?.();
      return this;
    } catch (error) {
      await this.stop();
      throw new DiscoveryError('cannot start LAN discovery', { cause: error });
    }
  }

  async startBroadcast() {
    const socket = this.socketFactory('udp4');
    this.sockets.push(socket);
    socket.on('message', (message, remote) => {
      try {
        const peer = peerFromBroadcast(message, remote.address, this.config.hostId);
        if (peer) this.remember(peer);
      } catch (error) { this.emit('error', new DiscoveryError('invalid broadcast datagram', { cause: error })); }
    });
    socket.on('error', (error) => this.emit('error', new DiscoveryError('broadcast socket error', { cause: error })));
    await this.bind(socket, this.config.discoveryPort, '0.0.0.0', () => socket.setBroadcast(true));
  }

  async startMdns() {
    const socket = this.socketFactory('udp4');
    this.sockets.push(socket);
    socket.on('message', (message, remote) => {
      try { for (const peer of decodeMdnsPacket(message, remote)) this.remember(peer); } catch (error) { this.emit('error', new DiscoveryError('invalid mDNS datagram', { cause: error })); }
    });
    socket.on('error', (error) => this.emit('error', new DiscoveryError('mDNS socket error', { cause: error })));
    await this.bind(socket, this.config.mdnsPort, '0.0.0.0', () => {
      try { socket.addMembership(this.config.mdnsAddress); } catch (error) { this.logger({ level: 'warn', event: 'discovery.multicast_unavailable', error: error.message }); }
    });
  }

  /** Advertise and request peers over enabled protocols. */
  advertise() {
    if (!this.running) return;
    const body = JSON.stringify({ protocol: DISCOVERY_PROTOCOL, hostId: this.config.hostId, port: this.config.discoveryPort, sharedRoot: this.config.sharedRoot, address: this.address });
    const packets = [];
    if (this.config.discovery === 'broadcast' || this.config.discovery === 'both') {
      packets.push({ socket: this.sockets[0], data: Buffer.from(body), port: this.config.discoveryPort, address: this.config.discoveryAddress });
    }
    if (this.config.discovery === 'mdns' || this.config.discovery === 'both') {
      const socket = this.sockets.at(-1);
      packets.push({ socket, data: encodeMdnsQuery(), port: this.config.mdnsPort, address: this.config.mdnsAddress });
      packets.push({ socket, data: encodeMdnsResponse({ hostId: this.config.hostId, port: this.config.discoveryPort, address: this.address }), port: this.config.mdnsPort, address: this.config.mdnsAddress });
    }
    for (const packet of packets) {
      packet.socket?.send(packet.data, packet.port, packet.address, (error) => { if (error) this.emit('error', new DiscoveryError('discovery advertisement failed', { cause: error })); });
    }
  }

  prune() {
    const threshold = this.now() - Math.max(this.config.quietMs * 2, this.config.intervalMs * 2);
    for (const [id, peer] of this.peers) {
      if (peer.lastSeen < threshold) { this.peers.delete(id); this.emit('lost', peer); }
    }
  }

  listPeers() { return [...this.peers.values()]; }

  async stop() {
    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    const sockets = this.sockets.splice(0);
    await Promise.all(sockets.map((socket) => new Promise((resolve) => {
      try { socket.close(resolve); } catch { resolve(); }
    })));
    this.handlers.clear();
  }
}

/** Convert all eligible advertisements without weakening the fixed SSH account policy. */
export function discoverySshTargets(peers, user = 'summary') {
  if (!Array.isArray(peers)) throw new DiscoveryError('Discovered peers must be an array');
  return [...new Set(peers.map((peer) => {
    if (!peer || peer.protocol !== DISCOVERY_PROTOCOL || !peer.address) return null;
    try { return sshEndpoint(peer.address.includes('@') ? peer.address : `${user}@${peer.address}`); }
    catch { return null; }
  }).filter(Boolean))];
}
