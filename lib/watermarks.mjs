import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasFields, readPrivateJson, validDigest, validateId } from './metadata.mjs';
import { MetadataError, SyncError } from './errors.mjs';

const WATERMARK_VERSION = 1;
const MAX_WATERMARK_ENTRIES = 512;

function keyFor(config) {
  return createHash('sha256').update(JSON.stringify([
    config.target, config.sshPort, config.sshIdentityFile, config.sshKnownHostsFile,
  ])).digest('hex');
}

function decodeEntries(value, key) {
  if (value === null) return new Map();
  if (!hasFields(value, ['version', 'key', 'entries']) || value.version !== WATERMARK_VERSION
      || value.key !== key || !Array.isArray(value.entries) || value.entries.length > MAX_WATERMARK_ENTRIES) {
    throw new MetadataError('Peer watermark has an invalid version, key or entry list');
  }
  const entries = new Map();
  for (const entry of value.entries) {
    if (!hasFields(entry, ['id', 'local', 'remote']) || !validDigest(entry.local) || !validDigest(entry.remote)) {
      throw new MetadataError('Peer watermark contains an invalid digest');
    }
    const id = validateId(entry.id);
    if (entries.has(id)) throw new MetadataError('Peer watermark contains duplicate IDs');
    entries.set(id, { id, local: entry.local, remote: entry.remote });
  }
  return entries;
}

export class WatermarkStore {
  #root;
  #key;
  #entries = new Map();
  #uid;

  constructor(root, config) {
    this.#root = root;
    this.#key = keyFor(config);
    this.#uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  }

  #path() { return join(this.#root, `.peer-${this.#key}.json`); }

  #load() {
    this.#entries = decodeEntries(readPrivateJson(this.#path(), this.#uid), this.#key);
  }

  plan(ids, local, direction) {
    this.#load();
    const pending = [];
    const actions = ids.map((id) => {
      const localHash = local.get(id);
      const cached = this.#entries.get(id);
      if (localHash && cached && cached.local === localHash && cached.remote === localHash) {
        return { id, action: direction === 'pull' ? 'skipped' : 'unchanged', remote: cached.remote };
      }
      pending.push(id);
      return { id, action: 'pending', remote: null };
    });
    return { pending, actions };
  }

  remember(id, local, remote) {
    this.#entries.delete(id);
    this.#entries.set(id, { id, local, remote });
  }

  reconcile(plan, local, remote) {
    return plan.map((entry) => {
      const cached = this.#entries.get(entry.id);
      const remoteHash = remote.get(entry.id);
      if (entry.action !== 'pending') {
        return { ...entry, action: cached && cached.local === local.get(entry.id) && cached.remote === remoteHash
          ? entry.action : 'pending' };
      }
      if (cached && cached.local === local.get(entry.id) && cached.remote === remoteHash) {
        return { id: entry.id, action: 'unchanged', remote: remoteHash };
      }
      return { id: entry.id, remote: remoteHash };
    });
  }

  flush() {
    const target = this.#path();
    const temporary = join(this.#root, `.watermark-${randomUUID()}`);
    const lock = join(this.#root, `.watermark-${this.#key}.lock`);
    let lockDescriptor;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          lockDescriptor = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (attempt === 1_000) throw new SyncError('Timed out waiting for a peer watermark writer');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
      }
      const latest = decodeEntries(readPrivateJson(this.#path(), this.#uid), this.#key);
      for (const [id, entry] of latest) if (!this.#entries.has(id)) this.#entries.set(id, entry);
      const descriptor = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(descriptor, JSON.stringify({ version: WATERMARK_VERSION, key: this.#key,
          entries: [...this.#entries.values()].slice(-MAX_WATERMARK_ENTRIES) }));
        fsyncSync(descriptor);
      } finally { closeSync(descriptor); }
      renameSync(temporary, target);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* Preserve the original failure. */ }
      if (error instanceof SyncError) throw error;
      throw new SyncError('Unable to persist confirmed peer watermarks', { cause: error });
    } finally {
      if (lockDescriptor !== undefined) {
        closeSync(lockDescriptor);
        try { rmSync(lock, { force: true }); } catch { /* A later writer reports a lock failure. */ }
      }
    }
  }
}
