import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const threshold = 81;
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('The release coverage gate requires Node 24 or later');
const production = ['index.js', 'bin/peer.mjs', 'bin/stage.mjs', 'lib/config.mjs', 'lib/errors.mjs', 'lib/index.mjs', 'lib/metadata.mjs',
  'lib/protocol.mjs', 'lib/resolver.mjs', 'lib/ssh.mjs', 'lib/sync.mjs', 'lib/watermarks.mjs'];
const suite = ['unit', 'integration'].flatMap((kind) => readdirSync(new URL(`../tests/${kind}/`, import.meta.url))
  .filter((name) => name.endsWith('.test.mjs')).sort().map((name) => `tests/${kind}/${name}`));
mkdirSync(new URL('../coverage/', import.meta.url), { recursive: true });
const result = spawnSync(process.execPath, [
  '--test', '--experimental-test-coverage',
  ...['lines', 'branches', 'functions'].map((kind) => `--test-coverage-${kind}=${threshold}`),
  ...production.map((file) => `--test-coverage-include=${file}`),
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=lcov', '--test-reporter-destination=coverage/lcov.info',
  ...suite,
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status === 0) {
  // Native coverage can omit files that were never loaded. Such omissions must fail the gate.
  const lcov = readFileSync(new URL('../coverage/lcov.info', import.meta.url), 'utf8');
  const covered = [...lcov.matchAll(/^SF:(.*)$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(covered, production.toSorted(), 'Every production JS file must be included in coverage');
}
process.exitCode = result.status ?? 1;
