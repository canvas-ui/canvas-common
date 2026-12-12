// Folder instructions: plain-English guidance for agents in a layer's
// metadata.instructions. A path inherits the instructions of every path
// above it; they are collected root first at read time, never copied.
export const instructionsOf = (layer) => {
  const json = layer && typeof layer.toJSON === 'function' ? layer.toJSON() : layer;
  const value = json?.metadata?.instructions;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};
export function effectiveInstructions(tree, path, base = null) {
  if (typeof tree.getLayerForPath !== 'function') return [];
  const segments = path.split('/').filter(Boolean);
  const prefixes = ['/', ...segments.map((_, i) => `/${segments.slice(0, i + 1).join('/')}`)];
  return prefixes.filter(p => !base || p === base || p.startsWith(`${base}/`)).flatMap((prefix) => {
    const instructions = instructionsOf(tree.getLayerForPath(prefix));
    return instructions ? [{ path: prefix, instructions }] : [];
  });
}
