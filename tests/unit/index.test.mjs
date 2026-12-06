import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Config, apply, inject } from '../../index.js';
import { createTools, name } from '../../lib/index.mjs';
import { pairConfig, sandbox } from '../fixtures.mjs';

const exec = { signal: new AbortController().signal };

test('plugin does not register unpaired tools or touch disk merely by applying config', async (t) => {
  const tools = new Map();
  const cleanups = [];
  const ctx = { effect(start) { cleanups.push(start()); }, tools: { register(tool) { tools.set(tool.name, tool); } } };
  assert.deepEqual(inject, ['tools']);
  const schema = Config['~standard'];
  assert.equal(schema.validate({}).value.enabled, false);
  assert.ok(schema.validate({ timeoutMs: 249 }).issues.length);
  apply(ctx, schema.validate({}).value);
  assert.equal(tools.size, 0);
  assert.equal(cleanups.length, 0);
  assert.throws(() => apply(ctx, { enabled: true }), { code: 'ERR_CONFIG' });
  const root = join(sandbox(t), '.dsh-shared-memory');
  apply(ctx, schema.validate(pairConfig(root)).value);
  assert.equal(tools.size, 2);
  assert.equal(existsSync(root), false);
  const status = tools.get('dsh_shared_memory_status');
  assert.deepEqual(await status.execute({}, exec), { running: false });
  await assert.rejects(status.execute({ peer: 'forbidden' }, exec), { code: 'ERR_SYNC' });
  await assert.rejects(status.execute(null, exec), { code: 'ERR_SYNC' });
  const sync = tools.get('dsh_shared_memory_sync');
  assert.throws(() => sync.execute({ ids: ['Public'], peer: 'unapproved@fixture.invalid' }, exec), { code: 'ERR_SYNC' });
  assert.throws(() => sync.execute(null, exec), { code: 'ERR_SYNC' });
  await cleanups[0]();
  await assert.rejects(sync.execute({ ids: ['Public'] }, exec), /disposed/);
  assert.equal(existsSync(root), false);
});

test('registry definitions forward cancellation and render only structured, lossless results', async () => {
  const calls = [];
  const report = { direction: 'pull', dryRun: true, actions: [{ id: 'Single ID', action: 'missing' }], stored: 0 };
  const [sync, status] = createTools({ running: true, async sync(args) { calls.push(args); return report; } });
  assert.deepEqual(await sync.execute({ ids: ['Single ID'], dryRun: true }, exec), report);
  assert.deepEqual(calls, [{ ids: ['Single ID'], dryRun: true, signal: exec.signal }]);
  assert.deepEqual(await status.execute({}, exec), { running: true });
  assert.deepEqual(JSON.parse(sync.output.render({}, report)[0].text), report);
});

test('package identity and forced-command peer binaries use the summary-relay name', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');
  assert.equal(name, 'dsh-summary-relay');
  assert.equal(manifest.name, name);
  assert.deepEqual(Object.keys(manifest.bin).sort(), ['dsh-summary-relay-peer', 'dsh-summary-relay-stage']);
  assert.match(patch, /id: dsh-summary-relay/);
  assert.match(patch, /name: dsh-summary-relay/);
  assert.equal(manifest.bin['dsh-summary-relay-peer'], './bin/peer.mjs');
  assert.equal(manifest.bin['dsh-summary-relay-stage'], './bin/stage.mjs');
});
