import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { decodeJson, makeSummary, MAX_IDS, MAX_MESSAGE_BYTES, MAX_SUMMARY_BYTES, SummaryStore, validateId, validateIds, validateSummary, verifyCredentialFile } from '../../lib/metadata.mjs';
import { sample, sandbox, syntheticCredentials } from '../fixtures.mjs';

const name = (id) => createHash('sha256').update(id).digest('hex');
const errorCode = { code: 'ERR_METADATA' };

test('IDs are exact bounded NFC logical values, not paths, shell expansions or glob patterns', () => {
  assert.deepEqual(validateIds(['计划 摘要', 'report 01', 'v1.0-0', 'a_b']), ['计划 摘要', 'report 01', 'v1.0-0', 'a_b']);
  for (const input of [null, '', 1, '../x', 'a/../x', 'a\\b', 'A;cmd', '$(command)', 'a*[b]', '.hidden', '  spaced', 'id ', 'N\u0303', 'a\n', '中'.repeat(33), 'a\u202eb']) {
    assert.throws(() => validateId(input), errorCode);
  }
  for (const input of [null, 'one', [], ['same', 'same'], ['good', undefined], Array(MAX_IDS + 1).fill('x'), Array(1)]) {
    assert.throws(() => validateIds(input), errorCode);
  }
});

test('only the reviewed summary envelope plus SHA is accepted, with UTF-8 byte limits', () => {
  const record = sample('Draft 01', 'A line\nA second line', 'Public title (v2)');
  assert.deepEqual(validateSummary(record), record);
  assert.deepEqual(Object.keys(record), ['id', 'summary', 'source', 'sha256']);
  assert.notEqual(sample(record.id, record.summary, 'Other source').sha256, record.sha256);
  const base = { id: 'One', summary: 'Synthetic', source: 'Public' };
  for (const input of [[], { ...base, filename: 'fake' }, { ...base, source: 'https://invalid' }, { ...base, source: '/private/file' },
    { ...base, source: 'a'.repeat(161) }, { ...base, source: 'e\u0301' }, { ...base, source: 1 }, { ...base, summary: '' },
    { ...base, summary: 1 }, { ...base, summary: '\u0000' }, { ...base, summary: '\ud800' }, { ...base, summary: 'a'.repeat(MAX_SUMMARY_BYTES + 1) }]) {
    assert.throws(() => makeSummary(input), errorCode);
  }
  assert.throws(() => validateSummary(base), errorCode);
  assert.throws(() => validateSummary({ ...record, sha256: 'f'.repeat(64) }), errorCode);
  assert.throws(() => decodeJson(Buffer.from([0xff])), errorCode);
  assert.throws(() => decodeJson(Buffer.from('not JSON')), errorCode);
});

test('store writes private immutable content by exact ID without opening unrelated entries', (t) => {
  const root = join(sandbox(t), '.dsh-shared-memory');
  const record = sample('One exact ID');
  const other = sample('One exact');
  const store = new SummaryStore(root);
  assert.deepEqual(store.manifest([record.id]), []);
  assert.equal(existsSync(root), false);
  assert.equal(store.put(record), 'stored');
  assert.equal(lstatSync(root).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(root, name(record.id))).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(root, name(record.id), 'summary.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(root), [name(record.id)]);
  assert.equal(store.put(record), 'unchanged');
  assert.equal(store.put(sample(record.id, 'different')), 'conflict');
  assert.deepEqual(store.get(record.id), record);
  writeFileSync(join(root, name(other.id)), 'invalid unselected record', { mode: 0o600 });
  assert.deepEqual(store.manifest([record.id]), [{ id: record.id, sha256: record.sha256 }]);
  assert.throws(() => store.get(other.id), errorCode);
  assert.equal(store.get('Not selected'), null);
});

test('a complete slot published during rename always wins; the loser cleans up and reports conflict or deduplication', (t) => {
  const rename = fs.renameSync;
  for (const sameContent of [false, true]) {
    const root = join(sandbox(t), '.dsh-shared-memory');
    const store = new SummaryStore(root);
    const first = sample('Same exact ID', 'First candidate');
    const winner = sameContent ? first : sample(first.id, 'Concurrent candidate');
    try {
      fs.renameSync = (from, to) => {
        fs.renameSync = rename;
        syncBuiltinESMExports();
        assert.equal(store.get(first.id), null, 'Unpublished staging directory is not readable by ID');
        assert.equal(store.put(winner), 'stored');
        return rename(from, to);
      };
      syncBuiltinESMExports();
      assert.equal(store.put(first), sameContent ? 'unchanged' : 'conflict');
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    assert.deepEqual(store.get(first.id), winner);
    assert.deepEqual(readdirSync(root), [name(first.id)]);
  }
});

test('no record can alias another ID, symlink, hardlink, FIFO, directory or overly permissive file', (t) => {
  const base = sandbox(t);
  const root = join(base, '.dsh-shared-memory');
  const record = sample('Exact');
  const bucket = join(root, name(record.id));
  const file = join(bucket, 'summary.json');
  const outside = join(base, 'synthetic-private-record');
  const store = new SummaryStore(root);
  writeFileSync(outside, JSON.stringify(record), { mode: 0o600 });
  mkdirSync(root, { mode: 0o700 });
  symlinkSync(base, bucket);
  assert.throws(() => store.get(record.id), errorCode);
  assert.throws(() => store.put(record), errorCode);
  unlinkSync(bucket);
  mkdirSync(bucket, { mode: 0o700 });
  assert.throws(() => store.put(record), errorCode, 'An incomplete slot is not silently replaced');
  for (const create of [() => symlinkSync(outside, file), () => linkSync(outside, file), () => {
    const result = spawnSync('/usr/bin/mkfifo', [file]);
    assert.equal(result.status, 0, result.stderr?.toString());
  }, () => writeFileSync(file, JSON.stringify(record), { mode: 0o644 }),
  () => writeFileSync(file, JSON.stringify(sample('Wrong ID')), { mode: 0o600 }),
  () => writeFileSync(file, Buffer.alloc(MAX_MESSAGE_BYTES + 1), { mode: 0o600 })]) {
    create();
    assert.throws(() => store.get(record.id), errorCode);
    assert.throws(() => store.put(record), errorCode);
    unlinkSync(file);
  }
  mkdirSync(file);
  assert.throws(() => store.get(record.id), errorCode);
  assert.equal(readFileSync(outside, 'utf8'), JSON.stringify(record));
});

test('store and credential roots reject unsafe parents, symlinks, permissions and missing files', (t) => {
  const base = sandbox(t);
  const outside = sandbox(t);
  const root = join(base, '.dsh-shared-memory');
  symlinkSync(outside, root);
  assert.throws(() => new SummaryStore(root).get('one'), errorCode);
  unlinkSync(root);
  mkdirSync(root, { mode: 0o755 });
  assert.throws(() => new SummaryStore(root).get('one'), errorCode);
  const link = join(base, 'linked-parent');
  symlinkSync(outside, link);
  for (const parent of [link, join(base, 'missing')]) {
    assert.throws(() => new SummaryStore(join(parent, '.dsh-shared-memory')).put(sample('one')), errorCode);
  }
  const shared = join(base, 'writeable');
  mkdirSync(shared, { mode: 0o700 });
  chmodSync(shared, 0o777);
  assert.throws(() => new SummaryStore(join(shared, '.dsh-shared-memory')).get('one'), errorCode);
  const { sshIdentityFile, sshKnownHostsFile } = syntheticCredentials(base);
  assert.doesNotThrow(() => verifyCredentialFile(sshIdentityFile, 'identity'));
  assert.doesNotThrow(() => verifyCredentialFile(sshKnownHostsFile, 'known hosts'));
  assert.throws(() => verifyCredentialFile(join(base, '.dsh-shared-memory-ssh', 'missing'), 'identity'), errorCode);
  chmodSync(sshIdentityFile, 0o644);
  assert.throws(() => verifyCredentialFile(sshIdentityFile, 'identity'), errorCode);
  chmodSync(sshIdentityFile, 0o600);
  const alias = join(base, 'credential-alias');
  linkSync(sshIdentityFile, alias);
  assert.throws(() => verifyCredentialFile(sshIdentityFile, 'identity'), errorCode);
  unlinkSync(alias);
  unlinkSync(sshIdentityFile);
  symlinkSync(sshKnownHostsFile, sshIdentityFile);
  assert.throws(() => verifyCredentialFile(sshIdentityFile, 'identity'), errorCode);
  unlinkSync(sshIdentityFile);
  writeFileSync(sshIdentityFile, '', { mode: 0o600 });
  assert.throws(() => verifyCredentialFile(sshIdentityFile, 'identity'), errorCode);
  chmodSync(join(base, '.dsh-shared-memory-ssh'), 0o755);
  assert.throws(() => verifyCredentialFile(sshKnownHostsFile, 'known hosts'), errorCode);
});
