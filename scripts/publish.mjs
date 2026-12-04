// Registry publishing is intentionally disabled; only verification artifacts are allowed.
console.error('Automatic publishing is disabled. Run npm run pack:artifact to build a verified local tarball.');
process.exitCode = 1;
