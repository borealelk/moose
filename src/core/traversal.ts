// The blueprint defines ownership and identity. A child never schedules another job.
export function traverse<T>(root: T, key: (node: T) => string, children: (node: T) => Iterable<T>,
  limits: { depth: number; nodes: number }): T[][] {
  const paths: T[][] = [[root]];
  const seen = new Set([key(root)]);
  for (const path of paths) {
    if (path.length > limits.depth || paths.length >= limits.nodes) break;
    for (const child of children(path[path.length - 1])) {
      const id = key(child);
      if (seen.has(id)) continue;
      seen.add(id);
      paths.push([...path, child]);
      if (paths.length >= limits.nodes) break;
    }
  }
  return paths;
}
