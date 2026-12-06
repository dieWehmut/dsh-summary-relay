import { posix } from 'node:path';
import { ConfigError } from './errors.mjs';

const FIELDS = new Set(['enabled', 'storeRoot', 'sshTarget', 'peer', 'peers', 'sshPort', 'sshIdentityFile', 'sshKnownHostsFile', 'timeoutMs']);
const PEER_FIELDS = new Set(['target', 'sshTarget', 'peer', 'sshPort', 'sshIdentityFile', 'sshKnownHostsFile', 'timeoutMs', 'retries']);
const PRIVATE_COMPONENTS = new Set(['.dsh', '.openclaw', '.openviking', 'openviking', 'session', 'sessions', 'credential', 'credentials', 'secrets']);
export const STORE_NAME = '.dsh-shared-memory';
const SSH_DIRECTORY = '.dsh-shared-memory-ssh';

function pathParts(value) { return value.split('/').map((part) => part.normalize('NFKC').toLowerCase()); }

// Data-root overrides are vetoes only, never a source of shared-storage or pairing config.
function isWithinPrivateRoot(value) {
  return ['DSH_HOME', 'OPENVIKING_HOME', 'OPENVIKING_DATA_DIR'].some((key) => {
    const raw = process.env[key];
    if (!raw?.startsWith('/')) return false;
    const root = posix.resolve(raw);
    return root === '/' || value === root || value.startsWith(`${root}/`);
  });
}

export const DEFAULT_CONFIG = Object.freeze({ enabled: false, sshPort: 22, timeoutMs: 12_000 });

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function assertStorePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || posix.resolve(value) !== value
      || value.includes('\\') || /[\p{Cc}]/u.test(value) || posix.basename(value) !== STORE_NAME || posix.dirname(value) === '/') {
    throw new ConfigError(`storeRoot must be an absolute, canonical path ending in ${STORE_NAME}, below an existing parent`);
  }
  if (isWithinPrivateRoot(value) || pathParts(value).slice(1, -1).some((part) => PRIVATE_COMPONENTS.has(part) || part === '.ssh' || part === SSH_DIRECTORY || part === STORE_NAME)) {
    throw new ConfigError('storeRoot must not be inside Session, credential, OpenViking or DSH configuration directories');
  }
  return value;
}

function credentialsPath(value, field) {
  // OpenSSH interprets whitespace, %, ${...}, glob characters and escapes in -o values.
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(value) || posix.resolve(value) !== value
      || isWithinPrivateRoot(value) || posix.basename(posix.dirname(value)) !== SSH_DIRECTORY || ['.', '..'].includes(posix.basename(value))
      || pathParts(posix.dirname(posix.dirname(value))).some((part) => PRIVATE_COMPONENTS.has(part) || part === '.ssh' || part === STORE_NAME || part === SSH_DIRECTORY)) {
    throw new ConfigError(`${field} must be an absolute ASCII path to a file directly inside a dedicated ${SSH_DIRECTORY} directory`);
  }
  return value;
}

export function sshEndpoint(value) {
  if (typeof value !== 'string') throw new ConfigError('Specify an explicit, non-root SSH endpoint as user@host');
  const parts = /^([a-z_][a-z0-9_-]{0,31})@([A-Za-z0-9][A-Za-z0-9.-]{0,252})$/.exec(value);
  if (!parts || parts[1] === 'root' || parts[2].split('.').some((part) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part))) {
    throw new ConfigError('Specify an explicit, non-root SSH endpoint as user@host (port is separate)');
  }
  return value;
}

function boundedInteger(value, low, high, field) {
  if (!Number.isInteger(value) || value < low || value > high) {
    throw new ConfigError(`${field} must be an integer between ${low} and ${high}`);
  }
  return value;
}

export function validateConfig(input = {}) {
  if (!isObject(input) || Object.keys(input).some((key) => !FIELDS.has(key))) {
    throw new ConfigError('Expected only supported shared-memory configuration fields');
  }
  const { enabled, sshPort, timeoutMs, storeRoot, sshTarget, peer, peers, sshIdentityFile, sshKnownHostsFile } = { ...DEFAULT_CONFIG, ...input };
  if (typeof enabled !== 'boolean') throw new ConfigError('enabled must be a boolean');
  for (const value of [storeRoot, sshTarget, peer, sshIdentityFile, sshKnownHostsFile]) {
    if (value !== undefined && typeof value !== 'string') throw new ConfigError('Paths and paired SSH targets must be strings');
  }
  const legacyTarget = sshTarget || peer;
  if (peers !== undefined) {
    if (!Array.isArray(peers) || peers.length === 0 || peers.length > 32) {
      throw new ConfigError('peers must contain between 1 and 32 explicit SSH targets; remove the empty peers array or add a target such as { target: "user@host" }');
    }
    if (legacyTarget) throw new ConfigError('Use either peers or the legacy sshTarget/peer field, not both');
  }
  if (enabled && !legacyTarget && peers === undefined) {
    throw new ConfigError('An explicit sshTarget (or legacy peer) is required when enabled; set peers to a non-empty list of explicit SSH targets, or set sshTarget for a single endpoint');
  }
  const config = {
    enabled,
    sshPort: boundedInteger(sshPort, 1, 65535, 'sshPort'),
    timeoutMs: boundedInteger(timeoutMs, 250, 60_000, 'timeoutMs'),
  };
  // Blank fields are acceptable only on the inactive bundle row. No environment/discovery fallback.
  if (storeRoot || enabled) config.storeRoot = assertStorePath(storeRoot);
  if (legacyTarget || (enabled && peers === undefined)) config.sshTarget = sshEndpoint(legacyTarget);
  if (sshIdentityFile || enabled) config.sshIdentityFile = credentialsPath(sshIdentityFile, 'sshIdentityFile');
  if (sshKnownHostsFile || enabled) config.sshKnownHostsFile = credentialsPath(sshKnownHostsFile, 'sshKnownHostsFile');
  if (config.sshIdentityFile && config.sshIdentityFile === config.sshKnownHostsFile) {
    throw new ConfigError('Use separate dedicated files for the SSH private key and pinned host key');
  }
  if (peers !== undefined) {
    const targets = new Set();
    config.peers = Object.freeze(peers.map((entry, index) => {
      const peer = typeof entry === 'string' ? { target: entry } : entry;
      if (!isObject(peer) || Object.keys(peer).some((field) => !PEER_FIELDS.has(field))) throw new ConfigError(`peers[${index}] has unsupported fields`);
      const peerTarget = peer.target ?? peer.sshTarget ?? peer.peer;
      if (typeof peerTarget !== 'string' || !peerTarget) throw new ConfigError(`peers[${index}] requires a target`);
      if ([peer.target, peer.sshTarget, peer.peer].filter((value) => value !== undefined).some((value) => value !== peerTarget)) throw new ConfigError(`peers[${index}] target aliases must match`);
      const normalizedTarget = sshEndpoint(peerTarget);
      if (targets.has(normalizedTarget)) throw new ConfigError(`Duplicate peer target: ${normalizedTarget}`);
      targets.add(normalizedTarget);
      if (peer.retries !== undefined) boundedInteger(peer.retries, 0, 3, `peers[${index}].retries`);
      if (peer.sshPort !== undefined) boundedInteger(peer.sshPort, 1, 65535, `peers[${index}].sshPort`);
      if (peer.timeoutMs !== undefined) boundedInteger(peer.timeoutMs, 250, 60_000, `peers[${index}].timeoutMs`);
      for (const field of ['sshIdentityFile', 'sshKnownHostsFile']) {
        if (peer[field] !== undefined) credentialsPath(peer[field], `peers[${index}].${field}`);
      }
      const normalized = { target: normalizedTarget, retries: peer.retries ?? 1 };
      for (const field of ['sshPort', 'timeoutMs', 'sshIdentityFile', 'sshKnownHostsFile']) {
        if (peer[field] !== undefined) normalized[field] = peer[field];
      }
      normalized.sshIdentityFile ??= config.sshIdentityFile;
      normalized.sshKnownHostsFile ??= config.sshKnownHostsFile;
      if (normalized.sshIdentityFile === normalized.sshKnownHostsFile) {
        throw new ConfigError(`peers[${index}] must use separate SSH identity and known-hosts files`);
      }
      return Object.freeze(normalized);
    }));
  }
  return Object.freeze(config);
}
