import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertStorePath, isObject } from './config.mjs';
import { MetadataError, SharedMemoryError } from './errors.mjs';

export const MAX_IDS = 20;
export const MAX_SUMMARY_BYTES = 8192;
export const MAX_MESSAGE_BYTES = 64 * 1024;
const BAD_TEXT = /(?![\t\n])\p{Cc}|\p{Cs}/u;
const SHA256 = /^[a-f0-9]{64}$/;
const ID = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_. -]*$/u;
const SOURCE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_. ()-]*$/u;
const PRIVATE = 0o077;
const MUTABLE_BY_OTHERS = 0o022;
const RECORD_FILE = 'summary.json';

export function hasFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

export function validDigest(value) {
  return typeof value === 'string' && SHA256.test(value);
}

export function validateId(value) {
  if (typeof value !== 'string' || !ID.test(value) || value !== value.normalize('NFC').trim() || Buffer.byteLength(value) > 96) {
    throw new MetadataError('Invalid summary ID: use letters/digits, spaces, dots, dashes or underscores (maximum 96 UTF-8 bytes)');
  }
  return value;
}

export function validateIds(ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS || new Set(ids).size !== ids.length) {
    throw new MetadataError(`Specify 1–${MAX_IDS} distinct, explicitly selected summary IDs`);
  }
  return Array.from(ids, validateId);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function makeSummary(value) {
  if (!hasFields(value, ['id', 'summary', 'source'])) throw new MetadataError('A staged record must contain only id, summary and source');
  const { id, summary, source } = value;
  validateId(id);
  if (typeof summary !== 'string' || !summary.trim() || BAD_TEXT.test(summary) || Buffer.byteLength(summary) > MAX_SUMMARY_BYTES) {
    throw new MetadataError(`Summary must be non-empty UTF-8 text of at most ${MAX_SUMMARY_BYTES} bytes without control characters`);
  }
  if (typeof source !== 'string' || !SOURCE.test(source) || source !== source.normalize('NFC').trim() || Buffer.byteLength(source) > 160) {
    throw new MetadataError('Source must be a short public label, not a path, URL, credential or session reference');
  }
  return { id, summary, source, sha256: sha256(JSON.stringify([id, source, summary])) };
}

export function validateSummary(value) {
  if (!hasFields(value, ['id', 'summary', 'source', 'sha256'])) throw new MetadataError('Invalid summary record fields');
  const { id, summary, source } = value;
  const record = makeSummary({ id, summary, source });
  if (value.sha256 !== record.sha256) throw new MetadataError('Summary checksum mismatch');
  return record;
}

export function decodeJson(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new MetadataError('Invalid UTF-8 JSON');
  }
}

function statIfPresent(path) {
  try { return lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function verifyParents(path, uid) {
  const parts = dirname(path).split('/').filter(Boolean);
  let current = '/';
  for (const part of parts) {
    current = join(current, part);
    const info = statIfPresent(current);
    if (!info?.isDirectory() || (info.uid !== uid && info.uid !== 0)
        || ((info.mode & MUTABLE_BY_OTHERS) && !(info.mode & 0o1000))) {
      throw new MetadataError('Store/credential parent must be a real directory owned by the current user or root; writable shared parents must be sticky');
    }
  }
}

function ownedFile(info, uid, modeMask) {
  return info.isFile() && info.uid === uid && !(info.mode & modeMask) && info.nlink === 1;
}

export function verifyCredentialFile(path, kind) {
  const uid = process.getuid();
  verifyParents(path, uid);
  const directory = lstatSync(dirname(path));
  const info = statIfPresent(path);
  if (directory.uid !== uid || directory.mode & PRIVATE || !info
      || !ownedFile(info, uid, kind === 'identity' ? PRIVATE : MUTABLE_BY_OTHERS) || info.size === 0 || info.size > MAX_MESSAGE_BYTES) {
    throw new MetadataError('SSH credentials must be non-empty, separately owned regular files, not symlinks/hardlinks, in a private directory');
  }
}

export function readPrivateJson(path, uid) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!ownedFile(info, uid, PRIVATE) || info.size > MAX_MESSAGE_BYTES) {
      throw new MetadataError('Peer watermark must be a private regular file with one link');
    }
    return readJsonFile(descriptor);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SharedMemoryError) throw error;
    throw new MetadataError('Cannot read peer watermark safely', { cause: error });
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readJsonFile(descriptor) {
  const bytes = Buffer.alloc(MAX_MESSAGE_BYTES + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
    if (count === 0) return decodeJson(bytes.subarray(0, offset));
    offset += count;
  }
  throw new MetadataError('Stored record exceeds the byte limit');
}

export class SummaryStore {
  #root;
  #uid;

  constructor(root) {
    this.#root = assertStorePath(root);
    if (typeof process.getuid !== 'function' || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) {
      throw new MetadataError('A POSIX filesystem with O_NOFOLLOW and UID ownership is required');
    }
    this.#uid = process.getuid();
  }

  #verifyRoot(create = false) {
    verifyParents(this.#root, this.#uid);
    let info = statIfPresent(this.#root);
    if (!info && create) {
      try { mkdirSync(this.#root, { mode: 0o700 }); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      info = statIfPresent(this.#root);
    }
    if (!info) return false;
    if (!info.isDirectory() || info.uid !== this.#uid || info.mode & PRIVATE) {
      throw new MetadataError('Summary store must be a real private directory owned by the current user (mode 0700)');
    }
    return true;
  }

  get(id) {
    validateId(id);
    if (!this.#verifyRoot()) return null;
    const bucket = join(this.#root, sha256(id));
    const directory = statIfPresent(bucket);
    if (!directory) return null;
    if (!directory.isDirectory() || directory.uid !== this.#uid || directory.mode & PRIVATE) {
      throw new MetadataError('Summary slot must be a real private directory owned by the current user');
    }
    let fd;
    try {
      fd = openSync(join(bucket, RECORD_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(fd);
      if (!ownedFile(info, this.#uid, PRIVATE)) throw new MetadataError('Stored record must be a private regular file with one link');
      if (info.size > MAX_MESSAGE_BYTES) throw new MetadataError('Stored record exceeds the byte limit');
      const record = validateSummary(readJsonFile(fd));
      if (record.id !== id) throw new MetadataError('Record does not match its requested ID');
      return record;
    } catch (error) {
      if (error instanceof SharedMemoryError) throw error;
      throw new MetadataError('Cannot read summary record safely', { cause: error });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  manifest(ids) {
    return validateIds(ids).flatMap((id) => {
      const record = this.get(id);
      return record ? [{ id, sha256: record.sha256 }] : [];
    });
  }

  // A fully staged, nonempty directory is atomically published within the same private root.
  // POSIX rename cannot replace another nonempty directory, so every valid published slot wins.
  put(value) {
    const record = validateSummary(value);
    const existing = this.get(record.id);
    if (existing) return existing.sha256 === record.sha256 ? 'unchanged' : 'conflict';
    this.#verifyRoot(true);
    const target = join(this.#root, sha256(record.id));
    const temp = join(this.#root, `.pending-${randomUUID()}`);
    const staged = join(temp, RECORD_FILE);
    mkdirSync(temp, { mode: 0o700 });
    let published = false;
    let stagedFile = false;
    try {
      const fd = openSync(staged, 'wx', 0o600);
      stagedFile = true;
      try {
        writeFileSync(fd, JSON.stringify(record));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        renameSync(temp, target);
        published = true;
        return 'stored';
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    } finally {
      if (!published) {
        // Cleanup only the two paths this call just created; never walk a directory.
        if (stagedFile) unlinkSync(staged);
        rmdirSync(temp);
      }
    }
    const winner = this.get(record.id);
    if (!winner) throw new MetadataError('Concurrent summary publication could not be verified');
    return winner.sha256 === record.sha256 ? 'unchanged' : 'conflict';
  }
}
