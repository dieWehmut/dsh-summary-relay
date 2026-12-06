import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sample, sandbox } from '../fixtures.mjs';
import { WatermarkStore } from '../../lib/watermarks.mjs';

const peer = { target: 'summary@a.invalid', sshPort: 22,
  sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/a-key', sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/a-known' };

function setup(t) {
  const base = sandbox(t);
  chmodSync(base, 0o700);
  const root = join(base, '.dsh-shared-memory');
  mkdirSync(root, { mode: 0o700 });
  return { base, root };
}

test('watermarks are private, persist across readers and merge independent writers', (t) => {
  const { root } = setup(t);
  const first = new WatermarkStore(root, peer);
  const second = new WatermarkStore(root, peer);
  const one = sample('one').sha256;
  const two = sample('two').sha256;
  first.plan(['one', 'two'], new Map(), 'both');
  second.plan(['one', 'two'], new Map(), 'both');
  first.remember('one', one, one);
  second.remember('two', two, two);
  second.flush();
  first.flush();
  const restarted = new WatermarkStore(root, peer);
  const plan = restarted.plan(['one', 'two'], new Map([['one', one], ['two', two]]), 'both');
  assert.deepEqual(plan.pending, []);
  assert.deepEqual(plan.actions.map(({ id, action }) => ({ id, action })), [
    { id: 'one', action: 'unchanged' }, { id: 'two', action: 'unchanged' },
  ]);
  const files = readdirSync(root);
  assert.equal(files.filter((file) => file.startsWith('.peer-')).length, 1);
  assert.equal(files.some((file) => file.startsWith('.watermark-')), false);
});

test('malformed or nonprivate watermark files are rejected instead of silently discarded', (t) => {
  const { root } = setup(t);
  const store = new WatermarkStore(root, peer);
  const digest = sample('one').sha256;
  store.remember('one', digest, digest);
  store.flush();
  const file = readdirSync(root).find((name) => name.startsWith('.peer-'));
  writeFileSync(join(root, file), '{"version":1,"key":"wrong","entries":[]}');
  assert.throws(() => store.plan(['one'], new Map([['one', digest]]), 'both'), { code: 'ERR_METADATA' });
});
