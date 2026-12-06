import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SummaryStore } from '../../lib/metadata.mjs';
import { SSH_COMMAND } from '../../lib/protocol.mjs';
import { SyncEngine } from '../../lib/sync.mjs';
import { sample, sandbox, syntheticCredentials } from '../fixtures.mjs';

const UNPRIVILEGED = 65534;
const PEER_FILES = ['bin/peer.mjs', 'lib/config.mjs', 'lib/errors.mjs', 'lib/metadata.mjs', 'lib/protocol.mjs'];

// The repository lives under a root-only home, so the unprivileged peer account cannot read it.
// Stage the forced-command entrypoint with its complete import closure in the readable sandbox.
function stagePeer(base) {
  chmodSync(base, 0o755);
  for (const folder of ['bin', 'lib']) {
    mkdirSync(join(base, folder));
    chmodSync(join(base, folder), 0o755);
  }
  for (const file of PEER_FILES) {
    const copy = join(base, file);
    copyFileSync(new URL('../../' + file, import.meta.url), copy);
    chmodSync(copy, 0o644);
  }
  return join(base, 'bin', 'peer.mjs');
}

// A real restricted account owns its own store root; only the unprivileged peer process creates it.
function peerAccount(base, name) {
  const account = join(base, name);
  mkdirSync(account, { mode: 0o700 });
  chownSync(account, UNPRIVILEGED, UNPRIVILEGED);
  return join(account, '.dsh-shared-memory');
}

// The repository copy of the forced-command entrypoint must stay loaded by this suite: an unauthorized
// launch is refused by its own guard, and that refusal is the only coverage this file gets outside a staged peer.
test('the original forced-command entrypoint refuses an unauthorized launch', () => {
  const entry = fileURLToPath(new URL('../../bin/peer.mjs', import.meta.url));
  const env = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};
  const result = spawnSync(process.execPath, [entry, '/tmp/.dsh-shared-memory-unauthorized'], { input: '', encoding: 'utf8', env });
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Shared-memory peer rejected request/);
});

test('three isolated protocol processes replicate, survive outage and deduplicate', { timeout: 60_000 }, async (t) => {
  if (process.getuid?.() !== 0) {
    t.skip('a real privilege drop needs root to spawn a different uid');
    return;
  }
  try {
    const probe = sandbox(t, 'dsh-three-probe-');
    chownSync(probe, UNPRIVILEGED, UNPRIVILEGED);
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { cwd: probe, uid: UNPRIVILEGED, gid: UNPRIVILEGED, stdio: 'ignore' });
    if (child.error || child.status !== 0) throw child.error ?? new Error('spawning another uid failed');
  } catch (error) {
    t.skip('this container does not allow a real privilege drop: ' + (error?.code ?? error?.message));
    return;
  }
  const base = sandbox(t, 'dsh-three-process-');
  const entry = stagePeer(base);
  const roots = { a: join(base, 'a', '.dsh-shared-memory'), b: peerAccount(base, 'b'), c: peerAccount(base, 'c') };
  mkdirSync(join(base, 'a'), { mode: 0o700 });
  const local = new SummaryStore(roots.a);
  const ids = ['summary-from-a', 'summary-from-b', 'summary-from-c'];
  const request = (root, value) => {
    const result = spawnSync(process.execPath, [entry, root], {
      cwd: base, input: JSON.stringify(value), encoding: 'utf8', uid: UNPRIVILEGED, gid: UNPRIVILEGED,
      env: { NODE_V8_COVERAGE: '', SSH_ORIGINAL_COMMAND: SSH_COMMAND },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  };
  const remoteIds = (root) => request(root, { version: 1, kind: 'manifest', ids }).entries.map(({ id }) => id).sort();

  // Seed every endpoint through its own protocol process: the root engine never touches peer files.
  assert.equal(existsSync(roots.b), false);
  assert.equal(existsSync(roots.c), false);
  assert.equal(local.put(sample(ids[0])), 'stored');
  assert.deepEqual(request(roots.b, { version: 1, kind: 'put', record: sample(ids[1]) }), { version: 1, status: 'stored' });
  assert.deepEqual(request(roots.c, { version: 1, kind: 'put', record: sample(ids[2]) }), { version: 1, status: 'stored' });
  for (const root of [roots.b, roots.c]) {
    const info = statSync(root);
    assert.equal(info.uid, UNPRIVILEGED, 'the unprivileged peer account owns its store');
    assert.equal(info.mode & 0o077, 0, 'the peer store stays private to its account');
    // Ownership checks stay enforced: the root engine cannot read a peer-owned store.
    assert.throws(() => new SummaryStore(root).manifest(ids), { code: 'ERR_METADATA' });
  }

  const children = new Set();
  const active = new Set();
  let maximum = 0;
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  const factory = (peer) => {
    const name = (peer.sshTarget ?? peer.target).split('@')[1].split('.')[0];
    // The engine validates every reply, so this transport returns the raw protocol answer.
    return (envelope, signal) => new Promise((resolve, reject) => {
      if (name === 'offline') {
        reject(Object.assign(new Error('offline fixture'), { code: 'ERR_SYNC' }));
        return;
      }
      let stdout = '';
      let stderr = '';
      const child = spawn(process.execPath, [entry, roots[name]], {
        cwd: base, stdio: ['pipe', 'pipe', 'pipe'], uid: UNPRIVILEGED, gid: UNPRIVILEGED,
        env: { NODE_V8_COVERAGE: '', SSH_ORIGINAL_COMMAND: SSH_COMMAND },
      });
      children.add(child);
      active.add(name);
      maximum = Math.max(maximum, active.size);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => {
        children.delete(child);
        active.delete(name);
        if (signal?.aborted) reject(signal.reason);
        else if (code !== 0) reject(Object.assign(new Error('real peer failed: ' + stderr), { code: 'ERR_SYNC' }));
        else {
          try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
        }
      });
      child.stdin.on('error', (error) => { if (!child.killed) reject(error); });
      child.stdin.end(JSON.stringify(envelope));
    });
  };
  const credentials = syntheticCredentials(base);
  const a = new SyncEngine({ enabled: true, storeRoot: roots.a, ...credentials,
    peers: [{ target: 'summary@b.invalid' }, { target: 'summary@c.invalid' },
      { target: 'summary@offline.invalid', retries: 2 }] }, { transportFactory: factory });
  t.after(() => a.close());

  // One round is a single hop per peer: A reaches both peers, each peer returns only its own record.
  const first = await a.sync({ ids, direction: 'both', dryRun: false });
  assert.deepEqual(first.peers.map(({ status }) => status), ['ok', 'ok', 'error'], JSON.stringify(first.peers));
  assert.equal(first.peers[2].attempts, 3);
  assert.ok(maximum >= 2, 'independent processes are active concurrently');
  assert.deepEqual(local.manifest(ids).map(({ id }) => id).sort(), ids);
  assert.deepEqual(remoteIds(roots.b), [ids[0], ids[1]].sort());
  assert.deepEqual(remoteIds(roots.c), [ids[0], ids[2]].sort());

  const second = await a.sync({ ids, direction: 'both', dryRun: false });
  assert.deepEqual(second.peers.map(({ status }) => status), ['ok', 'ok', 'error'], JSON.stringify(second.peers));
  assert.deepEqual(Object.fromEntries(second.peers[0].actions.map(({ id, action }) => [id, action])),
    { [ids[0]]: 'unchanged', [ids[1]]: 'unchanged', [ids[2]]: 'push' });
  assert.deepEqual(Object.fromEntries(second.peers[1].actions.map(({ id, action }) => [id, action])),
    { [ids[0]]: 'unchanged', [ids[1]]: 'push', [ids[2]]: 'unchanged' });
  for (const result of second.peers.slice(0, 2)) assert.equal(result.stored, 1);
  assert.deepEqual(remoteIds(roots.b), ids.slice().sort());
  assert.deepEqual(remoteIds(roots.c), ids.slice().sort());

  const third = await a.sync({ ids, direction: 'both', dryRun: false });
  assert.deepEqual(third.peers.map(({ status }) => status), ['ok', 'ok', 'error'], JSON.stringify(third.peers));
  assert.equal(third.peers[2].attempts, 3);
  for (const result of third.peers.slice(0, 2)) {
    assert.deepEqual(result.actions.map(({ action }) => action), ['unchanged', 'unchanged', 'unchanged']);
    assert.equal(result.stored, 0);
  }
});
