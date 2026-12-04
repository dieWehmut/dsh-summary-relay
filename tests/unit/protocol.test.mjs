import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { MAX_MESSAGE_BYTES, SummaryStore } from '../../lib/metadata.mjs';
import { handleRequest, readMessage, validateReply, validateRequest } from '../../lib/protocol.mjs';
import { sample, sandbox } from '../fixtures.mjs';

const request = (kind, fields) => ({ version: 1, kind, ...fields });
const record = sample('One selected ID');
const other = sample('Unselected');
const entry = { id: record.id, sha256: record.sha256 };

test('peer requests reject list-all, paths, malformed digests, commands and undocumented fields', () => {
  for (const input of [null, [], request('ls', {}), request('manifest', { ids: [], all: true }), request('manifest', { ids: ['./path'] }),
    { ...request('manifest', { ids: [record.id] }), version: 2 }, request('put', { record, overwrite: true }),
    request('get', { ...entry, sha256: 'f' }), request('get', { ...entry, path: '/private' }), request('get', { ...entry, id: '../x' }),
    request('put', { record: { ...record, summary: 'Tampered' } }), request('put', { record: { ...record, session: {} } })]) {
    assert.throws(() => validateRequest(input), { code: 'ERR_METADATA' });
  }
});

test('manifest is exact and hash-only; GET and immutable PUT bind content to the chosen ID', (t) => {
  const store = new SummaryStore(join(sandbox(t), '.dsh-shared-memory'));
  store.put(record); store.put(other);
  const manifest = request('manifest', { ids: [record.id] });
  assert.deepEqual(handleRequest(store, manifest), { version: 1, entries: [entry] });
  assert.deepEqual(validateReply(manifest, handleRequest(store, manifest)), new Map([[record.id, record.sha256]]));
  const get = request('get', entry);
  assert.deepEqual(validateReply(get, handleRequest(store, get)), record);
  assert.deepEqual(handleRequest(store, request('get', { ...entry, sha256: other.sha256 })), { version: 1, record: null });
  assert.deepEqual(handleRequest(store, request('get', { ...entry, id: 'Missing' })), { version: 1, record: null });
  const put = request('put', { record });
  assert.equal(validateReply(put, handleRequest(store, put)), 'unchanged');
  assert.equal(validateReply(put, handleRequest(store, request('put', { record: sample(record.id, 'New') }))), 'conflict');
});

test('the client independently rejects unrequested, duplicate, malformed or mismatched replies', () => {
  const manifest = request('manifest', { ids: [record.id, 'Existing or not'] });
  for (const entries of [[{ ...entry, id: other.id }], [entry, entry], [entry, entry, entry], [null],
    [{ ...entry, sha256: 'x' }], [{ ...entry, summary: record.summary }], []]) {
    const reply = { version: 1, entries };
    if (entries.length === 0) assert.deepEqual(validateReply(manifest, reply), new Map());
    else assert.throws(() => validateReply(manifest, reply), { code: 'ERR_SYNC' });
  }
  const get = request('get', entry);
  assert.throws(() => validateReply(get, { version: 1, record: other }), { code: 'ERR_SYNC' });
  assert.throws(() => validateReply(get, { version: 1, record: null }), { code: 'ERR_SYNC' });
  assert.throws(() => validateReply(get, { version: 1, record: { ...record, sha256: other.sha256 } }), { code: 'ERR_METADATA' });
  assert.throws(() => validateReply(get, { version: 1, record, command: 'bogus' }), { code: 'ERR_SYNC' });
  assert.throws(() => validateReply(request('put', { record }), { version: 1, status: 'replaced' }), { code: 'ERR_SYNC' });
  assert.throws(() => validateReply(manifest, null), { code: 'ERR_SYNC' });
});

test('stream decoder bounds total size and rejects invalid UTF-8', async () => {
  const stream = (chunks) => Readable.from(chunks);
  assert.deepEqual(await readMessage(stream([Buffer.from('{"version"'), Buffer.from(':1}')])), { version: 1 });
  await assert.rejects(readMessage(stream([Buffer.alloc(MAX_MESSAGE_BYTES), Buffer.alloc(1)])), { code: 'ERR_METADATA' });
  await assert.rejects(readMessage(stream([Buffer.from([0xff])])), { code: 'ERR_METADATA' });
});
