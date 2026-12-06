import Schema from '@deepseek-ai/schemastery';
import { DEFAULT_CONFIG, isObject, validateConfig } from './config.mjs';
import { SyncError } from './errors.mjs';
import { MAX_IDS } from './metadata.mjs';
import { DIRECTIONS } from './resolver.mjs';
import { SyncEngine } from './sync.mjs';

export const name = 'dsh-summary-relay';
export const inject = ['tools'];
export const Config = Schema.object({
  enabled: Schema.boolean().default(false).description('Enable manual summary synchronization after explicitly pairing a restricted SSH account.'),
  storeRoot: Schema.string().default('').description('Separate absolute private directory ending in .dsh-shared-memory.'),
  sshTarget: Schema.string().default('').description('Paired non-root user@host, preferred over peer. Never discovered.'),
  peer: Schema.string().default('').description('Optional compatibility alias for sshTarget, not a discovery setting.'),
  peers: Schema.array(Schema.any()).default(undefined).description('Explicit peers: user@host strings or objects with target plus optional sshPort, SSH files, timeoutMs and retries (0-3).'),
  sshPort: Schema.natural().min(1).max(65535).default(DEFAULT_CONFIG.sshPort).description('Port of the explicitly paired SSH server.'),
  sshIdentityFile: Schema.string().default('').description('Absolute path to the dedicated restricted private key; never shared.'),
  sshKnownHostsFile: Schema.string().default('').description('Absolute path to a dedicated file containing the verified host-key pin.'),
  timeoutMs: Schema.natural().min(250).max(60000).default(DEFAULT_CONFIG.timeoutMs).description('Timeout per SSH request, in milliseconds.'),
});

const direction = { type: 'string', enum: DIRECTIONS };
const id = { type: 'string', description: 'Exact logical summary ID, maximum 96 UTF-8 bytes, not a path or pattern.' };
const dryRun = { type: 'boolean' };
const action = { type: 'string', enum: ['push', 'pull', 'unchanged', 'skipped', 'missing'] };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
// rc.5's supported schema subset has no length keywords. Execution enforces these bounds.
const array = (items) => ({ type: 'array', items });
const output = (schema) => ({ schema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] });

// Registry-ready definitions conform to rc.5's ToolDefinition; validation is also enforced at execution.
export function createTools(engine) {
  return [
    {
      name: 'dsh_shared_memory_sync',
      description: 'Preview or manually transfer explicitly selected summaries to/from the pre-paired SSH peer(s). dryRun defaults to true. Never overwrites, deletes or reads a Session. Transfer only with the user’s approval.',
      parameters: object({ ids: { ...array(id), description: `Select 1–${MAX_IDS} distinct IDs.` }, direction, dryRun }, ['ids']),
      output: output({ oneOf: [
        object({ direction, dryRun, actions: array(object({ id, action })), stored: { type: 'integer' } }),
        object({ direction, dryRun, peers: array(object({ target: { type: 'string' }, status: { type: 'string', enum: ['ok', 'conflict', 'error'] }, attempts: { type: 'integer' }, actions: array(object({ id, action })), stored: { type: 'integer' }, conflicts: array({ type: 'string' }), error: object({ code: { type: 'string' }, message: { type: 'string' } }) }, ['target', 'status', 'attempts', 'actions', 'stored', 'conflicts'])) }),
      ] }),
      execute: (args, exec) => {
        if (!isObject(args) || Object.keys(args).some((key) => !['ids', 'direction', 'dryRun'].includes(key))) {
          throw new SyncError('Only ids, direction and dryRun are accepted; the paired endpoint is fixed');
        }
        return engine.sync({ ...args, signal: exec.signal });
      },
    },
    {
      name: 'dsh_shared_memory_status',
      description: 'Read whether a manual summary synchronization call is running, without accessing disk or network.',
      parameters: object({}),
      output: output(object({ running: { type: 'boolean' } })),
      execute: async (args) => {
        if (!isObject(args) || Object.keys(args).length) throw new SyncError('Status takes no arguments');
        return { running: engine.running };
      },
    },
  ];
}

export function apply(ctx, input) {
  const config = validateConfig(input);
  if (!config.enabled) return;
  const engine = new SyncEngine(config);
  ctx.effect(() => () => engine.close(), `${name}: cancel in-flight synchronization`);
  for (const tool of createTools(engine)) ctx.tools.register(tool);
}
