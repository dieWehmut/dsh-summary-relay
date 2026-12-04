import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SummaryStore } from '../../lib/metadata.mjs';
import { SSH_COMMAND } from '../../lib/protocol.mjs';
import { sample, sandbox } from '../fixtures.mjs';

const stage = fileURLToPath(new URL('../../bin/stage.mjs', import.meta.url));
const fixture = { id: 'One candidate ID', summary: 'Synthetic reviewed information', source: 'Synthetic source' };
const nodeEnv = () => process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};
const local = (entry, args, value, extra = {}) => spawnSync(process.execPath, [entry, ...args], {
  input: typeof value === 'string' ? value : JSON.stringify(value), encoding: 'utf8', env: nodeEnv(), ...extra,
});

test('stage only consumes reviewed JSON, rejects conflicts and never returns summary text', (t) => {
  const root = join(sandbox(t), '.dsh-shared-memory');
  const first = local(stage, [root], fixture);
  assert.equal(first.status, 0, first.stderr);
  const { id, sha256 } = sample(fixture.id, fixture.summary, fixture.source);
  assert.deepEqual(JSON.parse(first.stdout), { id, sha256, status: 'stored' });
  assert.equal(JSON.parse(local(stage, [root], fixture).stdout).status, 'unchanged');
  const conflict = local(stage, [root], { ...fixture, summary: 'Another fixture' });
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /ERR_CONFLICT/);
  assert.equal(new SummaryStore(root).get(fixture.id).summary, fixture.summary);
  assert.equal(local(stage, [root], '{').status, 1);
  assert.equal(local(stage, [], fixture).status, 1);
});

test('real forced-command executable uses one non-root synthetic endpoint and rejects arbitrary commands', (t) => {
  const base = sandbox(t);
  const account = join(base, 'fake-account');
  const root = join(account, '.dsh-shared-memory');
  const uid = process.getuid();
  mkdirSync(account, { mode: 0o700 });
  const isRoot = uid === 0;
  const source = fileURLToPath(new URL('../../bin/peer.mjs', import.meta.url));
  let entry = source;
  if (isRoot) {
    // A synthetic UID can only traverse this temporary fixture; no account or daemon is created.
    chmodSync(base, 0o755);
    chownSync(account, 65534, 65534);
    for (const folder of ['bin', 'lib']) {
      mkdirSync(join(base, folder));
      chmodSync(join(base, folder), 0o755);
    }
    for (const file of ['bin/peer.mjs', 'lib/config.mjs', 'lib/errors.mjs', 'lib/metadata.mjs', 'lib/protocol.mjs']) {
      const copy = join(base, file);
      copyFileSync(new URL(`../../${file}`, import.meta.url), copy);
      chmodSync(copy, 0o644);
    }
    entry = join(base, 'bin', 'peer.mjs');
  }
  const peer = (value, command = SSH_COMMAND) => local(entry, [root], value, {
    cwd: base,
    ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
    // Node forwards NODE_V8_COVERAGE even with an explicit env, so clear it for this UID.
    env: { ...(isRoot ? { NODE_V8_COVERAGE: '' } : nodeEnv()), SSH_ORIGINAL_COMMAND: command },
  });
  const selected = { version: 1, kind: 'manifest', ids: [fixture.id] };
  for (const command of ['', `${SSH_COMMAND} extra`, 'rsync --server /private', 'sh']) {
    const rejected = peer(selected, command);
    assert.equal(rejected.status, 1, rejected.error?.stack);
    assert.equal(rejected.stdout, '');
    assert.equal(rejected.stderr, 'Shared-memory peer rejected request\n');
  }
  if (isRoot) {
    // Exercise the denial path in the original executable (also included in its coverage).
    const rejected = local(source, [root], selected, { cwd: base, env: { ...nodeEnv(), SSH_ORIGINAL_COMMAND: SSH_COMMAND } });
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stderr, 'Shared-memory peer rejected request\n');
  }
  assert.equal(existsSync(root), false);
  assert.deepEqual(JSON.parse(peer(selected).stdout), { version: 1, entries: [] });
  assert.equal(existsSync(root), false);
  assert.equal(peer({ ...selected, ids: ['../fake-session'] }).status, 1);
  const record = sample(fixture.id, fixture.summary, fixture.source);
  assert.deepEqual(JSON.parse(peer({ version: 1, kind: 'put', record }).stdout), { version: 1, status: 'stored' });
  assert.deepEqual(JSON.parse(peer({ version: 1, kind: 'put', record: sample(fixture.id, 'New synthetic text') }).stdout), { version: 1, status: 'conflict' });
  assert.deepEqual(JSON.parse(peer({ version: 1, kind: 'get', id: record.id, sha256: record.sha256 }).stdout), { version: 1, record });
});

test('concurrent isolated processes cannot replace the one successful publication', async (t) => {
  const root = join(sandbox(t), '.dsh-shared-memory');
  const records = Array.from({ length: 8 }, (_, i) => ({ ...fixture, summary: `Synthetic attempt ${i}` }));
  const write = (value) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [stage, root], { env: nodeEnv() });
    let out = '', err = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { err += data; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out, err, value }));
    child.stdin.end(JSON.stringify(value));
  });
  const results = await Promise.all(records.map(write));
  const success = results.filter(({ status }) => status === 0);
  assert.equal(success.length, 1);
  assert.equal(JSON.parse(success[0].out).status, 'stored');
  for (const { status, err } of results.filter(({ status }) => status !== 0)) {
    assert.equal(status, 2);
    assert.match(err, /ERR_CONFLICT/);
  }
  assert.equal(new SummaryStore(root).get(fixture.id).summary, success[0].value.summary);
  assert.equal(readdirSync(root).length, 1);
});
