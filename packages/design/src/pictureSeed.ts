/**
 * FNV-1a (32 bits), then the last step of MurmurHash3. Not for security: it only spreads the seeds
 * over the symbols. FNV-1a alone moves few bits for a change in the last characters, so two
 * addresses that differ at the end got faces that were partly the same.
 */
export const pictureSeed = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};
