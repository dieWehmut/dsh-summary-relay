import assert from 'node:assert/strict';
import test from 'node:test';
import { assertStorePath, DEFAULT_CONFIG, validateConfig } from '../../lib/config.mjs';
import { pairConfig } from '../fixtures.mjs';

const root = '/tmp/summary fixture/.dsh-shared-memory';
const cfg = pairConfig(root);

test('defaults are immutable and deny implicit enablement, discovery and ambient inputs', (t) => {
  t.mock.method(process, 'getuid', () => 1234);
  const original = process.env.DSH_SHARED_MEMORY_ENABLED;
  process.env.DSH_SHARED_MEMORY_ENABLED = 'true';
  t.after(() => {
    if (original === undefined) delete process.env.DSH_SHARED_MEMORY_ENABLED;
    else process.env.DSH_SHARED_MEMORY_ENABLED = original;
  });
  assert.deepEqual(validateConfig(), { enabled: false, sshPort: 22, timeoutMs: 12000 });
  assert.deepEqual(validateConfig({ enabled: false, storeRoot: '', sshTarget: '', sshKnownHostsFile: '', sshIdentityFile: '' }), DEFAULT_CONFIG);
  assert.ok(Object.isFrozen(validateConfig()));
  assert.ok(Object.isFrozen(DEFAULT_CONFIG));
});

test('isolates dedicated store paths, requiring a canonical absolute location', () => {
  assert.equal(assertStorePath(root), root);
  for (const invalid of [null, '', '.dsh-shared-memory', '/.dsh-shared-memory', '/tmp/dsh', `${root}/`,
    '/tmp//.dsh-shared-memory', '/tmp/ok/../.dsh-shared-memory', '/tmp/a\\b/.dsh-shared-memory', '/tmp/\u0000/.dsh-shared-memory',
    '/tmp/.dsh/.dsh-shared-memory', '/tmp/.ssh/.dsh-shared-memory', '/tmp/.OPENVIKING/.dsh-shared-memory',
    '/tmp/Ｓessions/.dsh-shared-memory', '/tmp/credentials/.dsh-shared-memory', '/tmp/.dsh-shared-memory-ssh/.dsh-shared-memory',
    `${root}/again/.dsh-shared-memory`]) {
    assert.throws(() => assertStorePath(invalid), { code: 'ERR_CONFIG' });
  }
});

test('custom DSH and OpenViking data roots may only veto, never supply or enable sync config', (t) => {
  const previous = { DSH_HOME: process.env.DSH_HOME, OPENVIKING_DATA_DIR: process.env.OPENVIKING_DATA_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.DSH_HOME = '/tmp/synthetic-host-data/';
  process.env.OPENVIKING_DATA_DIR = '/tmp/synthetic-ov-data';
  assert.deepEqual(validateConfig(), DEFAULT_CONFIG);
  assert.throws(() => assertStorePath('/tmp/synthetic-host-data/.dsh-shared-memory'), { code: 'ERR_CONFIG' });
  assert.throws(() => assertStorePath('/tmp/synthetic-ov-data/.dsh-shared-memory'), { code: 'ERR_CONFIG' });
  assert.equal(assertStorePath('/tmp/synthetic-host-data-sibling/.dsh-shared-memory'), '/tmp/synthetic-host-data-sibling/.dsh-shared-memory');
});

test('rejects malformed options, unknown keys, and legacy broad-directory sync features', () => {
  for (const invalid of [null, [], 'config', new Date(0), { enabled: 'true' }, { enabled: true }, { peer: null }, { storeRoot: false },
    { sshPort: 0 }, { sshPort: 65536 }, { sshPort: '22' }, { timeoutMs: 249 }, { timeoutMs: 60001 }, { timeoutMs: Infinity },
    { discovery: 'none' }, { autoSync: true }, { watch: true }, { configFile: '/tmp/anything' }, { sharedRoot: '/tmp/somewhere' }]) {
    assert.throws(() => validateConfig(invalid), { code: 'ERR_CONFIG' });
  }
  assert.equal(validateConfig({ ...cfg, sshPort: 65535, timeoutMs: 250 }).sshPort, 65535);
  assert.equal(validateConfig({ ...cfg, sshPort: 1, timeoutMs: 60000 }).timeoutMs, 60000);
});

test('requires an explicit non-root endpoint, with sshTarget taking precedence over peer', () => {
  assert.equal(validateConfig({ ...cfg, peer: 'legacy@fallback.invalid' }).sshTarget, cfg.sshTarget);
  assert.equal(validateConfig({ ...cfg, sshTarget: '', peer: 'legacy@fallback.invalid' }).sshTarget, 'legacy@fallback.invalid');
  for (const sshTarget of ['root@server.invalid', 'bad', 'someone@host:22', 'someone@-host', 'someone@host-', 'dsh@host..invalid',
    'dsh@host.invalid ', 'dsh@host$(date)', '-oProxyCommand=example', '', 'dsh@example.invalid\n']) {
    assert.throws(() => validateConfig({ ...cfg, sshTarget }), { code: 'ERR_CONFIG' });
  }
});

test('key and host pin must be different, dedicated, token-free absolute file paths', () => {
  for (const sshIdentityFile of ['/tmp/identity', '/tmp/.dsh/.dsh-shared-memory-ssh/identity', `${root}/.dsh-shared-memory-ssh/identity`,
    '/tmp/.dsh-shared-memory-ssh/${HOME}', '/tmp/.dsh-shared-memory-ssh/%d', '/tmp/.dsh-shared-memory-ssh/a b',
    '/tmp/.dsh-shared-memory-ssh/../identity', '/tmp/.dsh-shared-memory-ssh/a/*.key', 'none', cfg.sshKnownHostsFile]) {
    assert.throws(() => validateConfig({ ...cfg, sshIdentityFile }), { code: 'ERR_CONFIG' });
  }
  assert.throws(() => validateConfig({ ...cfg, sshKnownHostsFile: '' }), { code: 'ERR_CONFIG' });
  assert.deepEqual(validateConfig(cfg), { sshPort: 22, timeoutMs: 12000, ...cfg });
});

test('peers accepts at least three independent endpoints while legacy peer remains unchanged', () => {
  const input = { enabled: true, storeRoot: root,
    sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/shared-id',
    sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/shared-known', peers: [
    'one@a.invalid',
    { target: 'two@b.invalid', sshPort: 2202, timeoutMs: 500, retries: 2, sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/id', sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/known' },
    { peer: 'three@c.invalid', retries: 0 },
  ] };
  const result = validateConfig(input);
  assert.equal(result.peers.length, 3);
  assert.equal(result.peers[0].target, 'one@a.invalid');
  assert.equal(result.peers[0].retries, 1);
  assert.equal(result.peers[1].sshPort, 2202);
  assert.equal(result.peers[2].target, 'three@c.invalid');
  assert.ok(Object.isFrozen(result.peers));
  const { peers: _peers, ...shared } = input;
  assert.equal(validateConfig({ ...shared, peer: 'legacy@one.invalid' }).sshTarget, 'legacy@one.invalid');
  for (const peers of [[], ['root@a.invalid'], ['a@x.invalid', 'a@x.invalid'], [{ target: 'a@x.invalid', retries: 4 }], [{ target: 'a@x.invalid', unknown: true }], 'a@x.invalid']) {
    assert.throws(() => validateConfig({ ...shared, peers }), { code: 'ERR_CONFIG' });
  }
});

test('target selection is explicit: no target, an empty peer list, an oversized list and peers mixed with a legacy target are rejected', () => {
  const shared = { enabled: true, storeRoot: root,
    sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/shared-id',
    sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/shared-known' };
  assert.throws(() => validateConfig(shared), {
    code: 'ERR_CONFIG',
    message: 'An explicit sshTarget (or legacy peer) is required when enabled; set peers to a non-empty list of explicit SSH targets, or set sshTarget for a single endpoint',
  });
  assert.throws(() => validateConfig({ ...shared, peers: [] }), {
    code: 'ERR_CONFIG',
    message: 'peers must contain between 1 and 32 explicit SSH targets; remove the empty peers array or add a target such as { target: "user@host" }',
  });
  assert.throws(() => validateConfig({ ...shared, peers: Array.from({ length: 33 }, (_, index) => 'peer' + index + '@a.invalid') }), {
    code: 'ERR_CONFIG',
    message: 'peers must contain between 1 and 32 explicit SSH targets; remove the empty peers array or add a target such as { target: "user@host" }',
  });
  assert.throws(() => validateConfig({ ...shared, peers: ['one@a.invalid'], sshTarget: 'legacy@one.invalid' }), {
    code: 'ERR_CONFIG',
    message: 'Use either peers or the legacy sshTarget/peer field, not both',
  });
  assert.throws(() => validateConfig({ ...shared, peers: ['one@a.invalid'], peer: 'legacy@one.invalid' }), {
    code: 'ERR_CONFIG',
    message: 'Use either peers or the legacy sshTarget/peer field, not both',
  });
  assert.equal(validateConfig({ ...shared, peers: ['one@a.invalid'] }).peers.length, 1);
  assert.equal(validateConfig({ ...shared, sshTarget: 'legacy@one.invalid' }).sshTarget, 'legacy@one.invalid');
  assert.equal(validateConfig({ ...shared, enabled: false }).enabled, false);
});
