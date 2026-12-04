import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SummaryStore } from '../../lib/metadata.mjs';
import { handleRequest } from '../../lib/protocol.mjs';
import { SyncEngine } from '../../lib/sync.mjs';
import { pairConfig, sample, sandbox } from '../fixtures.mjs';

function twoHosts(t, intercept = () => {}) {
  const base = sandbox(t);
  const directories = ['left host', 'right host'].map((name) => join(base, name));
  const roots = directories.map((dir) => { mkdirSync(dir); return join(dir, '.dsh-shared-memory'); });
  const left = new SummaryStore(roots[0]);
  const right = new SummaryStore(roots[1]);
  const requests = [];
  const leftEngine = new SyncEngine(pairConfig(roots[0]), { transport: async (payload) => {
    const request = JSON.parse(JSON.stringify(payload));
    requests.push(request);
    intercept(request, { left, right });
    return JSON.parse(JSON.stringify(handleRequest(right, request)));
  } });
  return { directories, roots, left, right, leftEngine, requests };
}

test('two isolated hosts exchange selected summary records and deduplicate on retry', async (t) => {
  const { directories, roots, left, right, leftEngine, requests } = twoHosts(t);
  const l = sample('Approved left item');
  const r = sample('Approved right item');
  const unselected = sample('Not selected');
  left.put(l);
  left.put(unselected);
  right.put(r);
  for (const directory of directories) {
    mkdirSync(join(directory, 'sessions'));
    writeFileSync(join(directory, 'sessions', 'synthetic-private.txt'), 'must not be transferred');
  }
  const ids = [l.id, r.id];
  const report = await leftEngine.sync({ ids, dryRun: false });
  assert.equal(report.stored, 2);
  assert.deepEqual(requests.map(({ kind }) => kind), ['manifest', 'put', 'get']);
  assert.deepEqual(left.get(r.id), r);
  assert.deepEqual(right.get(l.id), l);
  assert.equal(right.get(unselected.id), null);
  assert.ok(roots.every((root) => readdirSync(root, { withFileTypes: true }).every((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))));
  requests.length = 0;
  assert.equal((await leftEngine.sync({ ids, dryRun: false })).stored, 0);
  assert.deepEqual(requests, [{ version: 1, kind: 'manifest', ids }]);
});

test('two hosts detect divergent checksums and dry run does not create stores, staging or backups', async (t) => {
  const { roots, left, right, leftEngine, requests } = twoHosts(t);
  const id = 'same length and ID';
  assert.equal((await leftEngine.sync({ ids: [id] })).actions[0].action, 'missing');
  assert.ok(roots.every((root) => !existsSync(root)));
  const first = sample(id, 'AAA');
  const second = sample(id, 'BBB');
  left.put(first);
  right.put(second);
  for (const dryRun of [true, false]) {
    await assert.rejects(leftEngine.sync({ ids: [id], dryRun }), { code: 'ERR_CONFLICT' });
  }
  assert.deepEqual(requests.map(({ kind }) => kind), ['manifest', 'manifest', 'manifest']);
  assert.deepEqual(left.get(id), first);
  assert.deepEqual(right.get(id), second);
  assert.ok(roots.every((root) => readdirSync(root).length === 1));
});

test('late concurrent destination writes never replace either host original (push and pull)', async (t) => {
  for (const direction of ['push', 'pull']) {
    const id = `late writer ${direction}`;
    const original = sample(id, 'Original');
    const late = sample(id, 'Late concurrent writer');
    const { left, right, leftEngine } = twoHosts(t, ({ kind }, stores) => {
      if (kind === 'get') stores.left.put(late);
      if (kind === 'put') stores.right.put(late);
    });
    const [source, target] = direction === 'push' ? [left, right] : [right, left];
    source.put(original);
    await assert.rejects(leftEngine.sync({ ids: [id], direction, dryRun: false }), { code: 'ERR_CONFLICT', conflict: [id] });
    assert.deepEqual(source.get(id), original);
    assert.deepEqual(target.get(id), late);
  }
});
