import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSummary } from '../lib/metadata.mjs';

export function sandbox(t, prefix = 'dsh-summary-') {
  const base = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

export function pairConfig(storeRoot, extra = {}) {
  return { enabled: true, storeRoot, sshTarget: 'summary@paired.invalid',
    sshIdentityFile: '/tmp/.dsh-shared-memory-ssh/test-summary-key', sshKnownHostsFile: '/tmp/.dsh-shared-memory-ssh/test-summary-known', ...extra };
}

export function syntheticCredentials(base, { host = 'paired.invalid', port = 22 } = {}) {
  const dir = join(base, '.dsh-shared-memory-ssh');
  mkdirSync(dir, { mode: 0o700 });
  const sshIdentityFile = join(dir, 'test-key');
  const sshKnownHostsFile = join(dir, 'known-hosts');
  writeFileSync(sshIdentityFile, 'synthetic not-a-real-key', { mode: 0o600 });
  const destination = port === 22 ? host : `[${host}]:${port}`;
  writeFileSync(sshKnownHostsFile, `${destination} ssh-ed25519 U3ludGhldGlj\n`, { mode: 0o600 });
  chmodSync(sshIdentityFile, 0o600);
  return { sshIdentityFile, sshKnownHostsFile };
}

export function sample(id, summary = `Public fixture for ${id}`, source = 'Synthetic source') {
  return makeSummary({ id, summary, source });
}
