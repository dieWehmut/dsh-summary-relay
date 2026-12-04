import assert from 'node:assert/strict';
import test from 'node:test';
import { DIRECTIONS, planSync } from '../../lib/resolver.mjs';

test('hash equality, not modification time, controls deduplication and conflict', () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  assert.deepEqual(DIRECTIONS, ['both', 'pull', 'push']);
  const plan = planSync(['same', 'diverged', 'missing'], new Map([['same', a], ['diverged', b]]), new Map([['same', a], ['diverged', a]]), 'both');
  assert.deepEqual(plan, [{ id: 'same', action: 'unchanged' }, { id: 'diverged', action: 'conflict' }, { id: 'missing', action: 'missing' }]);
});

test('direction selection neither includes unselected records nor overrides conflicts', () => {
  const local = new Map([['local', 'a'], ['conflict', 'b'], ['unselected', 'c']]);
  const remote = new Map([['remote', 'a'], ['conflict', 'a']]);
  const ids = ['remote', 'local', 'conflict'];
  assert.deepEqual(planSync(ids, local, remote, 'pull').map(({ action }) => action), ['pull', 'skipped', 'conflict']);
  assert.deepEqual(planSync(ids, local, remote, 'push').map(({ action }) => action), ['skipped', 'push', 'conflict']);
});
