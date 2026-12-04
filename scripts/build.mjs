import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import * as entry from '../index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const pkg = JSON.parse(read('../package.json'));
const patch = parse(read('../cordis.patch.yml'));
assert.equal(pkg.engines.dsh, '0.2.2-rc.5');
assert.equal(pkg.private, true, 'The unscoped package name is not authorized for registry publishing');
assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
assert.deepEqual(patch, [{ insert: [{ id: pkg.name, name: pkg.name, config: { enabled: false } }] }]);
assert.deepEqual(entry.inject, ['tools']);
assert.equal(entry.Config['~standard'].validate({}).value.enabled, false);
assert.equal(typeof entry.apply, 'function');
for (const lang of ['en', 'zh']) {
  const { title, description } = JSON.parse(read(`../locale/${lang}.json`));
  assert.ok(title && description, `Missing localized bundle metadata: ${lang}`);
}
const lock = JSON.parse(read('../package-lock.json'));
assert.equal(lock.version, pkg.version);
assert.ok(Object.entries(lock.packages).every(([name, item]) => !name || (
  name.startsWith('node_modules/') && !item.link && item.integrity && item.resolved?.startsWith('https://registry.npmjs.org/')
)), 'Non-portable package-lock entry');

const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--dry-run', '--offline', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }));
const expected = [
  'CHANGELOG.md', 'LICENSE', 'README.md', 'bin/peer.mjs', 'bin/stage.mjs', 'cordis.patch.yml', 'icon.svg', 'index.js', 'package.json',
  'lib/config.mjs', 'lib/errors.mjs', 'lib/index.mjs', 'lib/metadata.mjs', 'lib/protocol.mjs', 'lib/resolver.mjs', 'lib/ssh.mjs', 'lib/sync.mjs',
  'locale/en.json', 'locale/zh.json',
].sort();
assert.deepEqual(pack.files.map(({ path }) => path).sort(), expected, 'Pack contents must match the audited allowlist');
for (const path of expected) assert.ok(lstatSync(new URL(`../${path}`, import.meta.url)).isFile(), `${path} must not be a symlink`);
mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('../dist/bundle-manifest.json', import.meta.url), `${JSON.stringify({
  package: pkg.name, version: pkg.version, engines: pkg.engines, archive: pack.filename, files: expected,
}, null, 2)}\n`);
console.log(`Validated ${expected.length} source-only bundle members for DSH ${pkg.engines.dsh}.`);
