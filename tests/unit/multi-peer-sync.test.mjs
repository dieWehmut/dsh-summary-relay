import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { handleRequest } from '../../lib/protocol.mjs';
import { SummaryStore } from '../../lib/metadata.mjs';
import { SyncEngine } from '../../lib/sync.mjs';
import { sample, sandbox } from '../fixtures.mjs';

function config(root, peers) {
  return { enabled: true, storeRoot: root,
    sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/test-summary-key', sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/test-summary-known', peers };
}

test('peer push/pull are concurrent, independently retried and isolated on failure', async (t) => {
  const base = sandbox(t);
  chmodSync(base, 0o700);
  for (const name of ['local', 'a', 'b']) mkdirSync(`${base}/${name}`, { mode: 0o700 });
  const local = new SummaryStore(`${base}/local/.dsh-shared-memory`);
  const a = new SummaryStore(`${base}/a/.dsh-shared-memory`);
  const b = new SummaryStore(`${base}/b/.dsh-shared-memory`);
  local.put(sample('from-local')); a.put(sample('from-a')); b.put(sample('from-b'));
  const stores = { 'summary@a.invalid': a, 'summary@b.invalid': b };
  const active = new Set(); let maximum = 0;
  const attempts = { 'summary@a.invalid': 0, 'summary@b.invalid': 0 };
  const engine = new SyncEngine(config(`${base}/local/.dsh-shared-memory`, [
    { target: 'summary@a.invalid', retries: 2 }, { target: 'summary@b.invalid', retries: 0 }, { target: 'summary@offline.invalid', retries: 1 },
  ]), { transportFactory(peer) {
    if (peer.sshTarget === 'summary@offline.invalid') return async () => { throw Object.assign(new Error('offline'), { code: 'ERR_SYNC' }); };
    return async (request) => {
      attempts[peer.sshTarget]++;
      active.add(peer.sshTarget); maximum = Math.max(maximum, active.size);
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        if (peer.sshTarget === 'summary@a.invalid' && attempts[peer.sshTarget] === 1) throw Object.assign(new Error('transient'), { code: 'ERR_SYNC' });
        return handleRequest(stores[peer.sshTarget], request);
      } finally { active.delete(peer.sshTarget); }
    };
  } });
  const result = await engine.sync({ ids: ['from-local', 'from-a', 'from-b'], direction: 'both', dryRun: false });
  assert.equal(result.peers.length, 3);
  assert.deepEqual(result.peers.map((peer) => peer.status), ['ok', 'ok', 'error'], JSON.stringify(result.peers));
  assert.equal(result.peers[0].attempts, 2);
  assert.equal(result.peers[2].attempts, 2);
  assert.ok(maximum >= 2, 'peers must be active concurrently');
  assert.equal(local.get('from-a').summary, sample('from-a').summary);
  assert.equal(local.get('from-b').summary, sample('from-b').summary);
  assert.equal(a.get('from-local').summary, sample('from-local').summary);
  assert.equal(b.get('from-local').summary, sample('from-local').summary);
  assert.equal(a.manifest(['from-b']).length, 0);
  await engine.close();
});

test('confirmed per-peer watermarks survive restart and skip get/put without hiding divergence', async (t) => {
  const base = sandbox(t);
  chmodSync(base, 0o700);
  for (const name of ['local', 'peer']) mkdirSync(`${base}/${name}`, { mode: 0o700 });
  const root = `${base}/local/.dsh-shared-memory`;
  const remote = new SummaryStore(`${base}/peer/.dsh-shared-memory`);
  const local = new SummaryStore(root);
  local.put(sample('same'));
  remote.put(sample('same'));
  local.put(sample('local only'));
  remote.put(sample('remote only'));
  const requests = [];
  const factory = () => async (request) => { requests.push(request); return handleRequest(remote, request); };
  const options = { transportFactory: factory };
  const first = new SyncEngine(config(root, ['summary@peer.invalid']), options);
  t.after(() => first.close());
  await first.sync({ ids: ['same', 'local only', 'remote only'], dryRun: false });
  requests.length = 0;
  const second = new SyncEngine(config(root, ['summary@peer.invalid']), options);
  t.after(() => second.close());
  const repeat = await second.sync({ ids: ['same', 'local only', 'remote only'], dryRun: false });
  assert.equal(repeat.peers[0].stored, 0);
  assert.deepEqual(repeat.peers[0].actions.map(({ action }) => action), ['unchanged', 'unchanged', 'unchanged']);
  assert.deepEqual(requests.map(({ kind, ids }) => [kind, ids]), [
    ['manifest', ['same']], ['manifest', ['local only']], ['manifest', ['remote only']],
  ]);
  const dryRun = await second.sync({ ids: ['same'], dryRun: true });
  assert.equal(dryRun.peers[0].stored, 0);
  assert.equal(dryRun.peers[0].actions[0].action, 'unchanged');
  assert.equal(readdirSync(root).filter((name) => name.startsWith('.peer-')).length, 1);
});

test('a retry keeps confirmed records and does not transfer them twice', async (t) => {
  const base = sandbox(t);
  chmodSync(base, 0o700);
  for (const name of ['local', 'remote']) mkdirSync(`${base}/${name}`, { mode: 0o700 });
  const root = `${base}/local/.dsh-shared-memory`;
  const local = new SummaryStore(root);
  const remote = new SummaryStore(`${base}/remote/.dsh-shared-memory`);
  local.put(sample('one')); local.put(sample('two'));
  const requests = [];
  let failures = 0;
  const engine = new SyncEngine(config(root, [{ target: 'summary@peer.invalid', retries: 1 }]), {
    transportFactory: () => async (request) => {
      requests.push(request);
      if (request.kind === 'put' && request.record.id === 'two' && failures++ === 0) {
        handleRequest(remote, request);
        throw Object.assign(new Error('lost after commit'), { code: 'ERR_SYNC' });
      }
      return handleRequest(remote, request);
    },
  });
  t.after(() => engine.close());
  const result = await engine.sync({ ids: ['one', 'two'], dryRun: false });
  assert.equal(result.peers[0].status, 'ok', JSON.stringify(result.peers));
  assert.equal(result.peers[0].attempts, 2);
  assert.deepEqual(requests.filter(({ kind }) => kind === 'put').map(({ record }) => record.id), ['one', 'two']);
  assert.deepEqual(requests.filter(({ kind }) => kind === 'manifest').map(({ ids }) => ids), [['one', 'two'], ['two'], ['one']]);
  assert.equal(remote.get('one').sha256, local.get('one').sha256);
  assert.equal(remote.get('two').sha256, local.get('two').sha256);
});

test('conflicts are isolated per peer and neither original is overwritten', async (t) => {
  const base = sandbox(t);
  chmodSync(base, 0o700);
  for (const name of ['local', 'left', 'right']) mkdirSync(`${base}/${name}`, { mode: 0o700 });
  const local = new SummaryStore(`${base}/local/.dsh-shared-memory`);
  const left = new SummaryStore(`${base}/left/.dsh-shared-memory`);
  const right = new SummaryStore(`${base}/right/.dsh-shared-memory`);
  const original = sample('conflict', 'original');
  local.put(original);
  left.put(sample('conflict', 'divergent'));
  const stores = { 'summary@left.invalid': left, 'summary@right.invalid': right };
  const engine = new SyncEngine(config(localRoot(base), ['summary@left.invalid', 'summary@right.invalid']), {
    transportFactory: ({ sshTarget }) => async (request) => handleRequest(stores[sshTarget], request),
  });
  t.after(() => engine.close());
  const preview = await engine.sync({ ids: ['conflict'], dryRun: true });
  assert.deepEqual(preview.peers.map(({ status }) => status), ['conflict', 'ok']);
  assert.equal(right.get('conflict'), null);
  const result = await engine.sync({ ids: ['conflict'], dryRun: false });
  assert.deepEqual(result.peers.map(({ status }) => status), ['conflict', 'ok']);
  assert.equal(local.get('conflict').sha256, original.sha256);
  assert.equal(left.get('conflict').summary, 'divergent');
  assert.equal(right.get('conflict').sha256, original.sha256);
});

function localRoot(base) { return `${base}/local/.dsh-shared-memory`; }

test('legacy one-peer configuration and injected transport preserve the original result shape', async (t) => {
  const base = sandbox(t);
  chmodSync(base, 0o700);
  const root = `${base}/local/.dsh-shared-memory`;
  const local = new SummaryStore(root);
  mkdirSync(`${base}/local`, { mode: 0o700 });
  mkdirSync(`${base}/remote`, { mode: 0o700 });
  const remote = new SummaryStore(`${base}/remote/.dsh-shared-memory`);
  local.put(sample('legacy'));
  const input = { enabled: true, storeRoot: root, sshTarget: 'summary@legacy.invalid',
    sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/test-summary-key', sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/test-summary-known' };
  const fromFactory = new SyncEngine(input, { transportFactory: () => async (request) => handleRequest(remote, request) });
  t.after(() => fromFactory.close());
  assert.deepEqual(await fromFactory.sync({ ids: ['legacy'], dryRun: true }), {
    direction: 'both', dryRun: true, actions: [{ id: 'legacy', action: 'push' }], stored: 0,
  });
  remote.put(sample('legacy'));
  const injected = new SyncEngine(input, { transport: async (request) => handleRequest(remote, request) });
  t.after(() => injected.close());
  assert.deepEqual(await injected.sync({ ids: ['legacy'], dryRun: false }), {
    direction: 'both', dryRun: false, actions: [{ id: 'legacy', action: 'unchanged' }], stored: 0,
  });
});
