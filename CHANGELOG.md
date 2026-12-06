# Changelog

## 0.2.0 — explicit multi-peer targets

- `peers` accepts 1–32 explicit SSH targets with per-peer `retries`, `timeoutMs`, `sshPort`, identity and known-hosts overrides; every peer fails in isolation and reports `{ target, status, attempts, actions, stored, conflicts, error }`.
- Target selection is never implicit: an enabled engine without `sshTarget`/`peer` and without a non-empty `peers` list is rejected, an empty `peers` array is rejected, and `peers` cannot be combined with the legacy single-target fields.
- Legacy single-peer configuration and its `{ direction, dryRun, actions, stored }` result are unchanged; the wire protocol stays `dsh-shared-memory-v1` version 1.
- Per-peer incremental watermarks skip repeated transfers and fall back to full hash comparison when a watermark cannot be read.
- The three-process integration test now runs the real peer entrypoint as an unprivileged uid/gid 65534 child that owns its own store; the Host contract test discovers the official installation itself.
- Documentation: multi-peer deployment model, configuration table and a single-peer/multi-peer migration table.

## 0.1.0 — local review candidate

- DSH Host `0.2.2-rc.5` bundle with disabled-by-default structured configuration and manually invoked sync/status tools.
- Explicitly selected, reviewed, immutable summary envelopes with SHA-256; no directory, Session, credential, or OpenViking synchronization.
- Fixed forced-command SSH protocol for a single paired non-root account and independently pinned host key. No discovery, background sync, arbitrary paths, or shell interpolation.
- Read-only default preview; checksum deduplication and `ERR_CONFLICT` without overwrites; exclusive publication across processes.
- Locked dependencies, synthetic two-endpoint and isolated Host tests, a three-metric coverage gate and an audited package-file allowlist.
- Local tarball only. No registry publishing or production installation. Live SSH deployment requires separately authorized verification.
