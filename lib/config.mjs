import { posix } from 'node:path';
import { ConfigError } from './errors.mjs';

const FIELDS = new Set(['enabled', 'storeRoot', 'sshTarget', 'peer', 'sshPort', 'sshIdentityFile', 'sshKnownHostsFile', 'timeoutMs']);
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

function sshEndpoint(value) {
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
  const { enabled, sshPort, timeoutMs, storeRoot, sshTarget, peer, sshIdentityFile, sshKnownHostsFile } = { ...DEFAULT_CONFIG, ...input };
  if (typeof enabled !== 'boolean') throw new ConfigError('enabled must be a boolean');
  for (const value of [storeRoot, sshTarget, peer, sshIdentityFile, sshKnownHostsFile]) {
    if (value !== undefined && typeof value !== 'string') throw new ConfigError('Paths and paired SSH targets must be strings');
  }
  const config = {
    enabled,
    sshPort: boundedInteger(sshPort, 1, 65535, 'sshPort'),
    timeoutMs: boundedInteger(timeoutMs, 250, 60_000, 'timeoutMs'),
  };
  // Blank fields are acceptable only on the inactive bundle row. No environment/discovery fallback.
  if (storeRoot || enabled) config.storeRoot = assertStorePath(storeRoot);
  if (sshTarget || peer || enabled) config.sshTarget = sshEndpoint(sshTarget || peer);
  if (sshIdentityFile || enabled) config.sshIdentityFile = credentialsPath(sshIdentityFile, 'sshIdentityFile');
  if (sshKnownHostsFile || enabled) config.sshKnownHostsFile = credentialsPath(sshKnownHostsFile, 'sshKnownHostsFile');
  if (config.sshIdentityFile && config.sshIdentityFile === config.sshKnownHostsFile) {
    throw new ConfigError('Use separate dedicated files for the SSH private key and pinned host key');
  }
  return Object.freeze(config);
}
