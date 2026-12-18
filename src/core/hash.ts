function fnv1a(s: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Compact stable id (16 hex chars) for long keys such as URLs. Not a security hash. */
export function shortHash(s: string): string {
  return fnv1a(s, 0x811c9dc5) + fnv1a(s, 0x9e3779b9);
}
