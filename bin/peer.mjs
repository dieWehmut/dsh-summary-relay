#!/usr/bin/env node
import { SummaryStore } from '../lib/metadata.mjs';
import { handleRequest, readMessage, SSH_COMMAND } from '../lib/protocol.mjs';

// Register this script as a fixed forced command for a dedicated unprivileged SSH key/account.
try {
  if (process.argv.length !== 3 || !process.getuid?.() || process.env.SSH_ORIGINAL_COMMAND !== SSH_COMMAND) throw new Error('Unauthorized command');
  const store = new SummaryStore(process.argv[2]);
  const request = await readMessage(process.stdin);
  process.stdout.write(`${JSON.stringify(handleRequest(store, request))}\n`);
} catch {
  process.stderr.write('Shared-memory peer rejected request\n');
  process.exitCode = 1;
}
