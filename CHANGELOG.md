# Changelog

## 0.1.0 — local review candidate

- DSH Host `0.2.2-rc.5` bundle with disabled-by-default structured configuration and manually invoked sync/status tools.
- Explicitly selected, reviewed, immutable summary envelopes with SHA-256; no directory, Session, credential, or OpenViking synchronization.
- Fixed forced-command SSH protocol for a single paired non-root account and independently pinned host key. No discovery, background sync, arbitrary paths, or shell interpolation.
- Read-only default preview; checksum deduplication and `ERR_CONFLICT` without overwrites; exclusive publication across processes.
- Locked dependencies, synthetic two-endpoint and isolated Host tests, a three-metric coverage gate and an audited package-file allowlist.
- Local tarball only. No registry publishing or production installation. Live SSH deployment requires separately authorized verification.
