import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_MESSAGE_BYTES } from '../../lib/metadata.mjs';
import { SSH_COMMAND } from '../../lib/protocol.mjs';
import { createSshTransport, SSH_BINARY } from '../../lib/ssh.mjs';
import { pairConfig, sandbox, syntheticCredentials } from '../fixtures.mjs';

const wire = { version: 1, kind: 'manifest', ids: ['One single ID'] };
const response = { version: 1, entries: [] };
const script = 'let input=""; for await (const x of process.stdin) input+=x; process.stdout.write(input)';

// Keep the real child_process pipe/close ordering. An earlier file-backed fake
// could emit close before delivering the final bytes and made size tests racy.
const nodeSpawn = (source, options, setup) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ssh-fixture-'));
  const entry = join(directory, 'child.mjs');
  writeFileSync(entry, source, { mode: 0o600 });
  const child = spawn(process.execPath, [entry], {
    ...options,
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  setup?.(child);
  child.on('close', () => rmSync(directory, { recursive: true, force: true }));
  return child;
};
const config = (t, extra = {}) => {
  const base = sandbox(t);
  const host = (extra.sshTarget ?? 'summary@paired.invalid').split('@')[1];
  return pairConfig(join(base, '.dsh-shared-memory'), { ...syntheticCredentials(base, { host, port: extra.sshPort }), ...extra });
};

test('stock ssh -G confirms strict noninteractive, unforwarded, one-target options; exact ID is only JSON stdin', async (t) => {
  const cfg = config(t, { sshPort: 2230, sshTarget: 'explicit@selected.invalid', peer: 'fallback@ignored.invalid' });
  const transport = createSshTransport(cfg, { spawnProcess(binary, args, opts) {
    assert.equal(binary, SSH_BINARY);
    assert.equal(opts.shell, false);
    assert.deepEqual(opts.env, { PATH: '/usr/bin:/bin', LANG: 'C' });
    assert.deepEqual(args.slice(-3), ['--', 'explicit@selected.invalid', SSH_COMMAND]);
    assert.deepEqual(args.slice(0, 7), ['-F', '/dev/null', '-T', '-p', '2230', '-i', cfg.sshIdentityFile]);
    assert.ok(!args.some((item) => item.includes(wire.ids[0]) || item === cfg.storeRoot || item.includes(cfg.storeRoot + '/') || item.includes('ignored.invalid')));
    const output = join(mkdtempSync(join(tmpdir(), 'dsh-ssh-config-')), 'output');
    const quote = (value) => '"' + String(value).replaceAll(String.fromCharCode(92), '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`') + '"';
    const command = [binary, '-G', ...args].map(quote).join(' ') + ' > ' + quote(output) + ' 2>/dev/null';
    execFileSync('/bin/sh', ['-c', command], { env: opts.env, stdio: 'ignore' });
    const result = { status: 0, stdout: readFileSync(output, 'utf8'), stderr: '' };
    rmSync(join(output, '..'), { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr);
    for (const [key, value] of [['batchmode', 'yes'], ['stricthostkeychecking', 'true'], ['clearallforwardings', 'yes'],
      ['identitiesonly', 'yes'], ['forwardagent', 'no'], ['forwardx11', 'no'], ['updatehostkeys', 'false'], ['port', '2230'],
      ['userknownhostsfile', cfg.sshKnownHostsFile], ['hostname', 'selected.invalid']]) {
      assert.ok(result.stdout.split('\n').includes(key + ' ' + value), 'Missing ' + key + ' ' + value);
    }
    return nodeSpawn(script, opts, (child) => {
      const originalEnd = child.stdin.end.bind(child.stdin);
      child.stdin.end = (payload) => {
        assert.equal(payload, JSON.stringify(wire));
        originalEnd(payload);
      };
    });
  } });
  assert.deepEqual(await transport(wire), wire);
});

test('strict transport fails closed without starting on missing credentials, invalid input or pre-cancellation', async (t) => {
  assert.throws(() => createSshTransport({}), { code: 'ERR_CONFIG' });
  const cfg = config(t, { sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/missing-fake-key' });
  let calls = 0;
  const transport = createSshTransport(cfg, { spawnProcess() { calls++; } });
  await assert.rejects(transport(wire), { code: 'ERR_METADATA' });
  await assert.rejects(transport({ ...wire, ids: ['../../fake-private'] }), { code: 'ERR_METADATA' });
  const reason = new Error('cancelled before SSH');
  await assert.rejects(transport(wire, AbortSignal.abort(reason)), reason);
  assert.equal(calls, 0);
});

test('wildcard, certificate authority, mismatching and multiple host pins never open a connection', async (t) => {
  const cfg = config(t);
  let started = false;
  const transport = createSshTransport(cfg, { spawnProcess() { started = true; } });
  const pin = 'paired.invalid ssh-ed25519 U3ludGhldGlj';
  for (const list of ['* ssh-ed25519 U3ludGhldGlj', '@cert-authority ' + pin, '[paired.invalid]:2222 ssh-ed25519 U3ludGhldGlj',
    pin + '\n' + pin, 'foo.invalid ssh-ed25519 U3ludGhldGlj', 'paired.invalid,other.invalid ssh-ed25519 U3ludGhldGlj', '# Only a comment']) {
    writeFileSync(cfg.sshKnownHostsFile, list + '\n');
    await assert.rejects(transport(wire), /pin exactly one/);
  }
  assert.equal(started, false);
});

test('subprocess status, invalid UTF-8 JSON, excessive output and timeout fail without forwarding stderr', async (t) => {
  const cfg = config(t);
  const cases = [
    ['process.stdout.write(' + JSON.stringify(JSON.stringify(response)) + "); process.stderr.write('fixture-only-secret'); process.exitCode=255;", /Restricted SSH failed|Restricted SSH input was interrupted/],
    ['process.stdout.write(Buffer.alloc(' + (MAX_MESSAGE_BYTES + 10) + '));', /Peer response exceeded the byte limit/],
    ['process.stderr.write(Buffer.alloc(' + (MAX_MESSAGE_BYTES + 10) + '));', /Restricted SSH exceeded the diagnostic byte limit/],
    ['process.stdout.write(Buffer.from([0xff]));', /Invalid UTF-8 JSON/],
  ];
  for (const [source, message] of cases) {
    const transport = createSshTransport(cfg, { spawnProcess(_binary, _args, options) {
      return nodeSpawn('for await (const _ of process.stdin) {}; ' + source, options);
    } });
    await assert.rejects(transport(wire), (error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /fixture-only-secret/);
      return true;
    });
  }
  const noExec = createSshTransport(cfg, { spawnProcess(_binary, _args, opts) { return spawn('/synthetic-no-such-ssh', [], opts); } });
  await assert.rejects(noExec(wire), { code: 'ERR_SYNC' });
  const timeout = createSshTransport({ ...cfg, timeoutMs: 250 }, { spawnProcess(_binary, _args, opts) {
    return nodeSpawn('await new Promise((resolve) => setTimeout(resolve, 10000));', opts);
  } });
  await assert.rejects(timeout(wire), { code: 'ERR_SYNC' });
});

test('abort only settles after spawned SSH and its streams have closed', async (t) => {
  const cfg = config(t);
  const controller = new AbortController();
  let child;
  let closed = false;
  const transport = createSshTransport(cfg, { spawnProcess(_binary, _args, opts) {
    child = nodeSpawn('await new Promise((resolve) => setTimeout(resolve, 10000));', opts);
    child.once('close', () => { closed = true; });
    return child;
  } });
  const call = transport(wire, controller.signal);
  await once(child, 'spawn');
  const reason = new Error('manual cancellation');
  controller.abort(reason);
  await assert.rejects(call, reason);
  assert.equal(closed, true);
});
