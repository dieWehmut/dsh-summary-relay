import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SummaryStore } from '../../lib/metadata.mjs';
import { handleRequest } from '../../lib/protocol.mjs';
import { planSync, SyncEngine } from '../../lib/sync.mjs';
import { pairConfig, sample, sandbox } from '../fixtures.mjs';

function setup(t) {
  const path = sandbox(t);
  const localRoot = join(path, '.dsh-shared-memory');
  const local = new SummaryStore(localRoot);
  const requests = [];
  const remote = new Map();
  const peer = {
    manifest: (ids) => ids.filter((id) => remote.has(id)).map((id) => ({ id, sha256: remote.get(id).sha256 })),
    get: (id) => remote.get(id) ?? null,
    put: (record) => { remote.set(record.id, record); return 'stored'; },
  };
  const engine = new SyncEngine(pairConfig(localRoot), {
    transport: async (request) => { requests.push(request); return handleRequest(peer, request); },
  });
  return { engine, localRoot, local, remote, requests };
}

test('planSync returns the ordered actions array for push, pull and both', () => {
  const ids = ['left', 'right', 'same', 'collision', 'absent'];
  const local = new Map([['left', 'A'], ['same', 'X'], ['collision', 'Y']]);
  const remote = new Map([['right', 'B'], ['same', 'X'], ['collision', 'Z']]);
  const plan = (direction) => planSync(ids, local, remote, direction).map(({ action }) => action);
  assert.deepEqual(plan('both'), ['push', 'pull', 'unchanged', 'conflict', 'missing']);
  assert.deepEqual(plan('push'), ['push', 'skipped', 'unchanged', 'conflict', 'missing']);
  assert.deepEqual(plan('pull'), ['skipped', 'pull', 'unchanged', 'conflict', 'missing']);
  assert.deepEqual(planSync(['right'], local, remote, 'both'), [{ id: 'right', action: 'pull' }]);
});

test('pull and push preserve one exact ID containing spaces, in opposite endpoint roles', async (t) => {
  const { engine, local, remote, requests } = setup(t);
  const pushed = sample('left side 中文');
  const pulled = sample('right side 中文', 'Only remote has this fixture');
  local.put(pushed);
  remote.set(pulled.id, pulled);
  const ids = [pushed.id, pulled.id];
  assert.equal((await engine.sync({ ids, direction: 'push', dryRun: false })).stored, 1);
  assert.deepEqual(requests.splice(0), [{ version: 1, kind: 'manifest', ids }, { version: 1, kind: 'put', record: pushed }]);
  assert.equal(local.get(pulled.id), null);
  assert.deepEqual(remote.get(pushed.id), pushed);
  assert.equal((await engine.sync({ ids, direction: 'pull', dryRun: false })).stored, 1);
  assert.deepEqual(requests, [{ version: 1, kind: 'manifest', ids }, { version: 1, kind: 'get', id: pulled.id, sha256: pulled.sha256 }]);
  assert.deepEqual(local.get(pulled.id), pulled);
});

test('dry run defaults on and issues only a manifest; does not create the absent local store', async (t) => {
  const { engine, localRoot, remote, requests } = setup(t);
  const record = sample('remote only');
  remote.set(record.id, record);
  const ids = [record.id];
  assert.equal(existsSync(localRoot), false);
  assert.deepEqual(await engine.sync({ ids }), { dryRun: true, direction: 'both', stored: 0, actions: [{ id: record.id, action: 'pull' }] });
  assert.equal(existsSync(localRoot), false);
  assert.equal(engine.running, false);
  assert.deepEqual(requests, [{ version: 1, kind: 'manifest', ids }]);
});

test('explicit selection and direction are enforced before any peer request; overrides are rejected', async (t) => {
  const { engine, requests } = setup(t);
  for (const args of [null, { ids: [], dryRun: false }, { ids: ['../private'] }, { ids: ['x', 'x'] },
    { ids: ['x'], direction: 'delete' }, { ids: ['x'], dryRun: 0 }, { ids: ['x'], peer: 'rogue@discovered.invalid' },
    { ids: ['x'], sshTarget: 'rogue@discovered.invalid' }]) await assert.rejects(engine.sync(args));
  assert.deepEqual(requests, []);
});

test('manual ERR_CONFLICT exits after manifest and before transfer, preserving both copies', async (t) => {
  const { engine, local, remote, requests } = setup(t);
  const left = sample('same ID', 'Local original');
  const right = sample('same ID', 'Other original');
  const otherwisePush = sample('new record');
  local.put(left);
  local.put(otherwisePush);
  remote.set(right.id, right);
  const ids = [otherwisePush.id, left.id];
  await assert.rejects(engine.sync({ ids, dryRun: false }), { code: 'ERR_CONFLICT', conflict: [left.id] });
  assert.deepEqual(requests, [{ version: 1, kind: 'manifest', ids }]);
  assert.deepEqual(local.get(left.id), left);
  assert.deepEqual(remote.get(right.id), right);
  assert.equal(remote.has(otherwisePush.id), false);
});

test('overlapping call is rejected, not queued; closing cancels and waits for the active request', async (t) => {
  const base = sandbox(t);
  let gotRequest;
  const entered = new Promise((resolve) => { gotRequest = resolve; });
  let calls = 0;
  let quiescent = false;
  const transport = (_request, signal) => new Promise((_, reject) => {
    calls++;
    signal.addEventListener('abort', () => { quiescent = true; reject(signal.reason); }, { once: true });
    gotRequest();
  });
  const engine = new SyncEngine(pairConfig(join(base, '.dsh-shared-memory')), { transport });
  const active = engine.sync({ ids: ['x'], dryRun: false });
  const aborted = assert.rejects(active, /disposed/);
  await entered;
  assert.equal(engine.running, true);
  await assert.rejects(engine.sync({ ids: ['y'] }), /no request was queued/);
  await engine.close();
  await aborted;
  assert.equal(engine.running, false);
  assert.ok(quiescent);
  assert.equal(calls, 1);
  await assert.rejects(engine.sync({ ids: ['x'] }), /disposed/);
});

test('external cancellation before first peer request has no side effects', async (t) => {
  const { engine, localRoot, requests } = setup(t);
  await assert.rejects(engine.sync({ ids: ['x'], signal: AbortSignal.abort(Error('cancelled')) }), /cancelled/);
  assert.deepEqual(requests, []);
  assert.equal(existsSync(localRoot), false);
});

test('engine construction refuses an implicit target, an empty peer list, peers mixed with a legacy target and a disabled engine', async (t) => {
  const path = sandbox(t);
  const base = { enabled: true, storeRoot: join(path, '.dsh-shared-memory'),
    sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/shared-id',
    sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/shared-known' };
  const rejects = (input, pattern) => assert.throws(() => new SyncEngine(input), (error) => {
    assert.equal(error.code, 'ERR_CONFIG');
    assert.match(error.message, pattern);
    return true;
  });
  rejects(base, /set peers to a non-empty list of explicit SSH targets/);
  rejects({ ...base, peers: [] }, /between 1 and 32 explicit SSH targets/);
  rejects({ ...base, peers: ['one@a.invalid'], sshTarget: 'legacy@one.invalid' }, /not both/);
  rejects({ ...base, enabled: false, peers: ['one@a.invalid'] }, /not enabled/);
  const engine = new SyncEngine({ ...base, peers: ['one@a.invalid'] }, { transportFactory: async () => ({}) });
  await engine.close();
});
