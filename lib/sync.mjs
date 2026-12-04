import { isObject, validateConfig } from './config.mjs';
import { ConfigError, ConflictError, SyncError } from './errors.mjs';
import { SummaryStore, validateIds } from './metadata.mjs';
import { validateReply } from './protocol.mjs';
import { DIRECTIONS, planSync } from './resolver.mjs';
import { createSshTransport } from './ssh.mjs';

export { planSync };
const OPTIONS = ['ids', 'direction', 'dryRun', 'signal'];

export class SyncEngine {
  #store;
  #transport;
  #flight;
  #stop = new AbortController();

  constructor(input, { transport } = {}) {
    const config = validateConfig(input);
    if (!config.enabled) throw new ConfigError('Shared-memory synchronization is not enabled');
    this.#store = new SummaryStore(config.storeRoot);
    this.#transport = transport ?? createSshTransport(config);
  }

  get running() { return Boolean(this.#flight); }

  async close() {
    this.#stop.abort(new SyncError('Shared-memory plugin was disposed'));
    try { await this.#flight; } catch { /* Active caller receives the failure. */ }
  }

  async sync(options) {
    if (!isObject(options) || Object.keys(options).some((key) => !OPTIONS.includes(key))) {
      throw new SyncError('Sync accepts only explicitly selected IDs, direction and dryRun; the paired endpoint cannot be overridden');
    }
    const { ids, direction = 'both', dryRun = true, signal } = options;
    if (!DIRECTIONS.includes(direction) || typeof dryRun !== 'boolean') throw new SyncError('Invalid synchronization direction or dryRun value');
    const selected = validateIds(ids);
    const combined = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    combined.throwIfAborted();
    if (this.#flight) throw new SyncError('Synchronization is already running; no request was queued');
    const run = Promise.resolve().then(() => this.#run(selected, direction, dryRun, combined));
    this.#flight = run;
    try { return await run; } finally { this.#flight = undefined; }
  }

  async #request(request, signal) {
    signal.throwIfAborted();
    const envelope = { version: 1, ...request };
    const reply = await this.#transport(envelope, signal);
    signal.throwIfAborted();
    return validateReply(envelope, reply);
  }

  async #run(ids, direction, dryRun, signal) {
    signal.throwIfAborted();
    const local = new Map(this.#store.manifest(ids).map(({ id, sha256 }) => [id, sha256]));
    const remote = await this.#request({ kind: 'manifest', ids }, signal);
    const plan = planSync(ids, local, remote, direction);
    const divergent = plan.filter(({ action }) => action === 'conflict').map(({ id }) => id);
    if (divergent.length) throw new ConflictError('ERR_CONFLICT: selected summaries have the same ID but different hashes; neither copy was changed', divergent);
    let stored = 0;
    if (!dryRun) {
      for (const { id, action } of plan) {
        signal.throwIfAborted();
        let status;
        if (action === 'push') {
          const record = this.#store.get(id);
          if (record?.sha256 !== local.get(id)) throw new SyncError('Local summary changed after planning');
          status = await this.#request({ kind: 'put', record }, signal);
        } else if (action === 'pull') {
          const record = await this.#request({ kind: 'get', id, sha256: remote.get(id) }, signal);
          status = this.#store.put(record);
        }
        if (status === 'conflict') throw new ConflictError('ERR_CONFLICT: a summary with a different hash was published during sync; no existing copy was changed', [id]);
        if (status === 'stored') stored++;
      }
    }
    return { direction, dryRun, actions: plan, stored };
  }
}
