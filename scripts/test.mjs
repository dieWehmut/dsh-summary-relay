// Delegate to the standard package scripts so CI and local runs share behavior.
import { spawnSync } from 'node:child_process'

for (const args of [['run', 'check'], ['test']]) {
  const result = spawnSync('npm', args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
