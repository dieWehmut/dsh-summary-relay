import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { validateConfig } from './config.mjs';
import { ConfigError, MetadataError, SyncError } from './errors.mjs';
import { decodeJson, MAX_MESSAGE_BYTES, verifyCredentialFile } from './metadata.mjs';
import { SSH_COMMAND, validateRequest } from './protocol.mjs';

export const SSH_BINARY = '/usr/bin/ssh';
const SSH_OPTIONS = [
  'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'VerifyHostKeyDNS=no',
  'GlobalKnownHostsFile=/dev/null', 'KnownHostsCommand=none',
  'ControlMaster=no', 'ControlPath=none', 'ProxyCommand=none', 'ProxyJump=none',
  'ClearAllForwardings=yes', 'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no',
  'IdentitiesOnly=yes', 'IdentityAgent=none', 'PreferredAuthentications=publickey',
  'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'HostbasedAuthentication=no',
  'ConnectTimeout=5', 'ConnectionAttempts=1', 'LogLevel=ERROR',
];

function buildArgs(config) {
  return ['-F', '/dev/null', '-T', '-p', String(config.sshPort), '-i', config.sshIdentityFile,
    ...[...SSH_OPTIONS, `UserKnownHostsFile=${config.sshKnownHostsFile}`].flatMap((option) => ['-o', option]),
    '--', config.sshTarget, SSH_COMMAND];
}

function verifyHostPin(config) {
  verifyCredentialFile(config.sshKnownHostsFile, 'known hosts');
  const host = config.sshTarget.split('@')[1].toLowerCase();
  const expected = config.sshPort === 22 ? host : `[${host}]:${config.sshPort}`;
  const lines = readFileSync(config.sshKnownHostsFile, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const pin = /^([^\s]+)[ \t]+(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))[ \t]+[A-Za-z0-9+/]+={0,2}(?:[ \t]+.*)?$/.exec(lines[0] ?? '');
  if (lines.length !== 1 || pin?.[1].toLowerCase() !== expected) {
    throw new MetadataError('Known hosts file must pin exactly one raw host key for the configured SSH hostname and port');
  }
}

// The only production transport. The executable, SSH options and remote command are fixed;
// record data is delivered over stdin, never via shell expansion or local/remote path arguments.
export function createSshTransport(input, { spawnProcess = spawn } = {}) {
  const config = validateConfig(input);
  if (!config.enabled) throw new ConfigError('Enable the plugin and explicitly pair a peer before creating an SSH transport');
  return async (request, signal) => {
    signal?.throwIfAborted();
    const payload = JSON.stringify(validateRequest(request));
    verifyCredentialFile(config.sshIdentityFile, 'identity');
    verifyHostPin(config);
    const child = spawnProcess(SSH_BINARY, buildArgs(config), {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      signal,
      timeout: config.timeoutMs,
      killSignal: 'SIGKILL',
    });
    const bytes = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let stderrSize = 0;
      let error = null;
      const fail = (message) => {
        error ??= new SyncError(message);
        child.kill('SIGKILL');
      };
      child.on('error', () => { error ??= new SyncError('Unable to run restricted SSH'); });
      child.stdin.on('error', () => fail('Restricted SSH input was interrupted'));
      child.stdout.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_MESSAGE_BYTES) fail('Peer response exceeded the byte limit');
        else chunks.push(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderrSize += chunk.length;
        if (stderrSize > MAX_MESSAGE_BYTES) fail('Restricted SSH exceeded the diagnostic byte limit');
      });
      // Do not settle on 'error' or abort until the child and its stdio have closed.
      child.once('close', (code) => {
        if (signal?.aborted) reject(signal.reason);
        else if (error || code !== 0) reject(error ?? new SyncError('Restricted SSH failed (connection, host/key verification, timeout or peer rejection)'));
        else resolve(Buffer.concat(chunks, size));
      });
      child.stdin.end(payload);
    });
    return decodeJson(bytes);
  };
}
