
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, dirname } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { SummaryStore } from '../../lib/metadata.mjs';
import { handleRequest } from '../../lib/protocol.mjs';
import { SyncEngine } from '../../lib/sync.mjs';
import { pairConfig, sample, sandbox } from '../fixtures.mjs';

const syncName = 'dsh_shared_memory_sync';
const statusName = 'dsh_shared_memory_status';

// The official host is located, never assumed: an explicit override wins, then a package this
// repository can resolve, then the global installation that owns the running Node binary.
function contractRoot() {
  const override = process.env.DSH_CONTRACT_ROOT;
  if (override) {
    assert.ok(isAbsolute(override), 'DSH_CONTRACT_ROOT must be an absolute path to the installed official @deepseek-ai/dsh package directory');
    return override;
  }
  try {
    return dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'));
  } catch {}
  const globalRoot = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  return existsSync(join(globalRoot, 'package.json')) ? globalRoot : undefined;
}

test('official DSH rc.5 Cordis Host loads Config and owns tool registration/dispatch/disposal', async (t) => {
  const root = contractRoot();
  if (!root) {
    t.skip('No official @deepseek-ai/dsh installation was found; set DSH_CONTRACT_ROOT to its package directory');
    return;
  }
  const hostRequire = createRequire(join(root, 'package.json'));
  const hostPackage = hostRequire(join(root, 'package.json'));
  assert.equal(hostPackage.name, '@deepseek-ai/dsh');
  assert.equal(hostPackage.version, '0.2.2-rc.5');
  const installed = (name) => import(pathToFileURL(hostRequire.resolve(`@deepseek-ai/${name}`)));
  const bundleRoot = process.env.DSH_CONTRACT_PLUGIN_ROOT;
  let entry = new URL('../../index.js', import.meta.url);
  let source = new URL('../../lib/index.mjs', import.meta.url);
  if (bundleRoot) {
    assert.ok(isAbsolute(bundleRoot), 'The optional tarball install location must be absolute');
    const manifestPath = join(bundleRoot, 'package.json');
    const bundleRequire = createRequire(manifestPath);
    const manifest = bundleRequire(manifestPath);
    assert.equal(manifest.name, 'dsh-summary-relay');
    assert.equal(manifest.engines.dsh, hostPackage.version);
    assert.equal(bundleRequire.resolve(manifest.name), join(bundleRoot, 'index.js'));
    assert.equal(bundleRequire.resolve(`${manifest.name}/cordis.patch.yml`), join(bundleRoot, 'cordis.patch.yml'));
    const profile = sandbox(t, 'dsh-bundle-profile-');
    mkdirSync(join(profile, 'node_modules'));
    symlinkSync(bundleRoot, join(profile, 'node_modules', manifest.name), 'dir');
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      name: 'synthetic-bundle-profile', private: true, dsh: { profile: { bundles: [manifest.name] } },
    }));
    const { loadProfileDirectory } = await installed('dsh-app-boot');
    const loaded = loadProfileDirectory('shared-memory-test', profile, join(root, 'package.json'), { userLayer: false });
    assert.deepEqual(loaded.skippedBundles, []);
    assert.equal(loaded.layers.length, 1);
    assert.deepEqual(loaded.layers[0].patches, [{ insert: [{ id: manifest.name, name: manifest.name, config: { enabled: false } }] }]);
    entry = pathToFileURL(join(bundleRoot, 'index.js'));
    source = pathToFileURL(join(bundleRoot, 'lib/index.mjs'));
  }
  const [plugin, { createTools }] = await Promise.all([import(entry), import(source)]);
  const [{ Context }, { SystemPrompt }, { ToolsService }, native] = await Promise.all([
    installed('cordis'), installed('dsh-system-prompt'), installed('dsh-tools'), installed('dsh-tool-executor-native'),
  ]);
  const host = new Context();
  t.after(async () => { await host.fiber.dispose(); });
  await host.plugin(SystemPrompt);
  await host.plugin(ToolsService);
  await host.plugin(native);

  const rootDir = sandbox(t);
  const local = join(rootDir, '.dsh-shared-memory');
  const config = pairConfig(local);
  const validate = plugin.Config['~standard'].validate;
  assert.equal(validate({}).value.enabled, false);
  assert.ok(validate({ sshPort: 65536 }).issues.length);
  assert.ok(validate({ enabled: 'true' }).issues.length);
  const defaults = host.plugin(plugin, {});
  await defaults;
  assert.equal(host.tools.get(syncName), undefined);
  await defaults.dispose();

  const fork = host.plugin(plugin, config);
  await fork;
  assert.equal(host.tools.get(syncName).parameters.additionalProperties, false);
  assert.ok(!Object.hasOwn(host.tools.get(syncName).parameters.properties, 'peer'));
  assert.equal(existsSync(local), false);
  let seq = 0;
  const execute = async (name, args, signal = new AbortController().signal) => {
    const id = `summary-call-${++seq}`;
    const batch = await host.tools.execute({ calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], signal });
    assert.equal(batch.results[0].callId, id);
    return batch.results[0].result;
  };
  const result = await execute(statusName, {});
  assert.deepEqual(result.content, [{ type: 'text', text: '{"running":false}' }]);
  const invalid = await execute(syncName, { ids: ['Only a fixture'], peer: 'unpaired@evil.invalid' });
  assert.match(JSON.stringify(invalid.content), /paired endpoint is fixed/);
  await fork.dispose();
  assert.equal(host.tools.get(statusName), undefined);
  assert.equal(host.tools.get(syncName), undefined);

  // The same registry-ready tool contract, exercised through the real Native executor with no SSH/network.
  const peer = new SummaryStore(join(sandbox(t), '.dsh-shared-memory'));
  peer.put(sample('Only a fixture'));
  const requests = [];
  const engine = new SyncEngine(config, { transport: async (request) => { requests.push(request); return handleRequest(peer, request); } });
  const synthetic = host.plugin({ inject: ['tools'], apply(ctx) {
    for (const tool of createTools(engine)) ctx.tools.register(tool);
  } });
  await synthetic;
  t.after(() => synthetic.dispose());
});