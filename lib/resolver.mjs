// Resolution is deliberately immutable: any observed divergent digest blocks the batch.
export const DIRECTIONS = ['both', 'pull', 'push'];

export function planSync(ids, local, remote, direction) {
  return ids.map((id) => {
    const left = local.get(id);
    const right = remote.get(id);
    if (left && right) return { id, action: left === right ? 'unchanged' : 'conflict' };
    if (left) return { id, action: direction === 'pull' ? 'skipped' : 'push' };
    if (right) return { id, action: direction === 'push' ? 'skipped' : 'pull' };
    return { id, action: 'missing' };
  });
}
