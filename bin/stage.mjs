#!/usr/bin/env node
import { makeSummary, SummaryStore } from '../lib/metadata.mjs';
import { SharedMemoryError } from '../lib/errors.mjs';
import { readMessage } from '../lib/protocol.mjs';

try {
  if (process.argv.length !== 3) throw new Error('Usage: dsh-shared-memory-stage </absolute/path/.dsh-shared-memory> < reviewed-summary.json');
  const store = new SummaryStore(process.argv[2]);
  const record = makeSummary(await readMessage(process.stdin));
  const status = store.put(record);
  if (status === 'conflict') {
    process.stderr.write('ERR_CONFLICT: this ID already has different content; the original was preserved\n');
    process.exitCode = 2;
  } else {
    process.stdout.write(`${JSON.stringify({ id: record.id, sha256: record.sha256, status })}\n`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof SharedMemoryError ? `${error.code}: ${error.message}` : 'Stage rejected; check usage or store permissions'}\n`);
  process.exitCode = 1;
}
