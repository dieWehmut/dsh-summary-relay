import { isObject, validateConfig } from './config.mjs';
import { ConfigError, ConflictError, SyncError } from './errors.mjs';
import { SummaryStore, validateIds } from './metadata.mjs';
import { validateReply } from './protocol.mjs';
import { DIRECTIONS, planSync } from './resolver.mjs';
import { createSshTransport } from './ssh.mjs';
import { WatermarkStore } from './watermarks.mjs';

export { planSync };
const OPTIONS = ['ids', 'direction', 'dryRun', 'signal'];

export class SyncEngine {
  #store;
  #transport;
  #transportFactory;
  #peers;
  #flight;
  #stop = new AbortController();

  constructor(input, { transport, transportFactory } = {}) {
    const config = validateConfig(input);
    if (!config.enabled) throw new ConfigError('Shared-memory synchronization is not enabled');
    this.#store = new SummaryStore(config.storeRoot);
    // validateConfig is the single authority for target selection: an enabled engine must carry
    // either a non-empty peers list or the one legacy target, never neither and never both.
    const { peers: _peers, peer: _legacyPeer, ...shared } = config;
    this.#peers = config.peers?.map((peer) => ({ ...shared, ...peer, enabled: true, sshTarget: peer.target }));
    this.#transportFactory = transportFactory ?? createSshTransport;
    this.#transport = transport ?? (this.#peers ? undefined : this.#transportFactory(config));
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

  async #request(request, signal, transport = this.#transport) {
    signal.throwIfAborted();
    const envelope = { version: 1, ...request };
    const reply = await transport(envelope, signal);
    signal.throwIfAborted();
    return validateReply(envelope, reply);
  }

  async #withRetries(config, operation, signal) {
    let attempt = 0;
    for (;;) {
      try { return await operation(++attempt); } catch (error) {
        if (signal.aborted || error?.code === 'ERR_CONFLICT' || attempt > config.retries) throw error;
      }
    }
  }

  async #syncPeer(ids, direction, dryRun, signal, peer) {
    const target = peer.sshTarget;
    const result = { target, status: 'ok', attempts: 0, actions: [], stored: 0, conflicts: [] };
    const watermarks = new WatermarkStore(peer.storeRoot, peer);
    try {
      return await this.#withRetries(peer, async (attempt) => {
        result.attempts = attempt;
        const { target: _target, retries: _retries, ...sshConfig } = peer;
        const transport = this.#transportFactory(sshConfig);
        const local = new Map(this.#store.manifest(ids).map(({ id, sha256 }) => [id, sha256]));
        const remote = new Map();
        const incremental = watermarks.plan(ids, local, direction);
        if (incremental.pending.length) {
          const manifest = await this.#request({ kind: 'manifest', ids: incremental.pending }, signal, transport);
          for (const [id, sha256] of manifest) remote.set(id, sha256);
        }
        for (const entry of incremental.actions) {
          if (entry.action !== 'pending') {
            const probe = await this.#request({ kind: 'manifest', ids: [entry.id] }, signal, transport);
            const digest = probe.get(entry.id);
            if (digest === undefined) remote.delete(entry.id);
            else remote.set(entry.id, digest);
          }
        }
        const planned = watermarks.reconcile(incremental.actions, local, remote);
        const hashes = new Map(planned.map(({ id, remote: sha256 }) => [id, sha256]));
        const plan = planSync(ids, local, hashes, direction);
        result.actions = plan;
        const conflicts = plan.filter(({ action }) => action === 'conflict').map(({ id }) => id);
        if (conflicts.length) {
          result.status = 'conflict';
          result.conflicts = conflicts;
          return result;
        }
        result.stored = 0;
        if (!dryRun) {
          for (const { id, action } of plan) {
            signal.throwIfAborted();
            let status;
            if (action === 'push') {
              const record = this.#store.get(id);
              if (record?.sha256 !== local.get(id)) throw new SyncError('Local summary changed after planning');
              status = await this.#request({ kind: 'put', record }, signal, transport);
              if (status === 'stored' || status === 'unchanged') {
                watermarks.remember(id, record.sha256, record.sha256);
                watermarks.flush();
              }
            } else if (action === 'pull') {
              const record = await this.#request({ kind: 'get', id, sha256: remote.get(id) }, signal, transport);
              if (!record) throw new SyncError('Peer summary changed after planning');
              status = this.#store.put(record);
              if (status === 'stored' || status === 'unchanged') {
                watermarks.remember(id, record.sha256, record.sha256);
                watermarks.flush();
              }
            } else if (action === 'unchanged' && local.has(id)) {
              watermarks.remember(id, local.get(id), local.get(id));
            }
            if (status === 'conflict') {
              result.status = 'conflict';
              result.conflicts = [...result.conflicts, id];
              return result;
            }
            if (status === 'stored') result.stored++;
          }
          if (plan.some(({ action, id }) => action === 'unchanged' && local.has(id))) watermarks.flush();
        }
        return result;
      }, signal);
    } catch (error) {
      result.status = 'error';
      result.error = { code: error?.code ?? 'ERR_SYNC', message: error?.message ?? String(error) };
      return result;
    }
  }

  async #run(ids, direction, dryRun, signal) {
    signal.throwIfAborted();
    if (this.#peers) {
      // Discovery/configuration errors are validated before this point; every peer is independent.
      const peers = await Promise.all(this.#peers.map((peer) => this.#syncPeer(ids, direction, dryRun, signal, peer)));
      return { direction, dryRun, peers };
    }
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
