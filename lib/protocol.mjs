import { MetadataError, SyncError } from './errors.mjs';
import { decodeJson, hasFields, MAX_MESSAGE_BYTES, validateId, validateIds, validateSummary, validDigest } from './metadata.mjs';

export const SSH_COMMAND = 'dsh-shared-memory-v1';
const VERSION = 1;
const STATUSES = ['stored', 'unchanged', 'conflict'];

export function validateRequest(request) {
  if (request?.version === VERSION) {
    if (request.kind === 'manifest' && hasFields(request, ['version', 'kind', 'ids'])) {
      return { version: VERSION, kind: 'manifest', ids: validateIds(request.ids) };
    }
    if (request.kind === 'get' && hasFields(request, ['version', 'kind', 'id', 'sha256']) && validDigest(request.sha256)) {
      return { version: VERSION, kind: 'get', id: validateId(request.id), sha256: request.sha256 };
    }
    if (request.kind === 'put' && hasFields(request, ['version', 'kind', 'record'])) {
      return { version: VERSION, kind: 'put', record: validateSummary(request.record) };
    }
  }
  throw new MetadataError('Unsupported shared-memory protocol request');
}

export function handleRequest(store, input) {
  const request = validateRequest(input);
  switch (request.kind) {
    case 'manifest': return { version: VERSION, entries: store.manifest(request.ids) };
    case 'get': {
      const record = store.get(request.id);
      return { version: VERSION, record: record?.sha256 === request.sha256 ? record : null };
    }
    case 'put': return { version: VERSION, status: store.put(request.record) };
  }
}

export function validateReply(request, reply) {
  if (reply?.version === VERSION) {
    if (request.kind === 'manifest' && hasFields(reply, ['version', 'entries']) && Array.isArray(reply.entries)
        && reply.entries.length <= request.ids.length) {
      const entries = new Map();
      for (const entry of reply.entries) {
        if (!hasFields(entry, ['id', 'sha256']) || !request.ids.includes(entry.id) || entries.has(entry.id) || !validDigest(entry.sha256)) {
          throw new SyncError('Peer returned an invalid or unrequested manifest entry');
        }
        entries.set(entry.id, entry.sha256);
      }
      return entries;
    }
    if (request.kind === 'get' && hasFields(reply, ['version', 'record'])) {
      if (reply.record === null) throw new SyncError('Peer no longer has the planned summary');
      const record = validateSummary(reply.record);
      if (record.id === request.id && record.sha256 === request.sha256) return record;
    }
    if (request.kind === 'put' && hasFields(reply, ['version', 'status']) && STATUSES.includes(reply.status)) return reply.status;
  }
  throw new SyncError('Peer returned an invalid shared-memory response');
}

export async function readMessage(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_MESSAGE_BYTES) throw new MetadataError('Protocol message exceeds the byte limit');
    chunks.push(bytes);
  }
  return decodeJson(Buffer.concat(chunks, size));
}
