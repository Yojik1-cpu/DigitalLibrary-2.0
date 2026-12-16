export type SearchChunk = { startOffset: number; endOffset: number; text: string };
export type ChunkBudget = { count: (text: string) => number; target: number; max: number; overlap: number };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const estimatedBudget: ChunkBudget = {
  target: 384, max: 512, overlap: 64,
  count(text) {
    let count = 0;
    for (const _ of graphemes.segment(text)) count++;
    return count;
  },
};

export function chunkSection(text: string, budget = estimatedBudget): SearchChunk[] {
  if (!text.trim()) return [];
  const { count, target, max, overlap } = budget;
  if (!(0 <= overlap && overlap < target && target <= max)) throw new Error("Invalid chunk budget");
  const cuts = [0];
  const rank = [0];
  let punctuation = false;
  for (const { segment, index } of graphemes.segment(text)) {
    const space = /^\s+$/u.test(segment);
    if (!space) punctuation = /[.!?…]/u.test(segment);
    cuts.push(index + segment.length);
    const paragraph = /[\r\n]/u.test(segment) && !/[\r\n]/u.test(text[index + segment.length] ?? "");
    rank.push(paragraph ? 3 : space && punctuation ? 2 : space ? 1 : 0);
  }
  const last = cuts.length - 1;
  const cost = (a: number, b: number) => count(text.slice(cuts[a], cuts[b]));
  // Bound the text passed to a tokenizer even for a chapter with no paragraph breaks.
  function fit(start: number, limit: number, high: number) {
    let low = start;
    let right = Math.min(high, start + limit);
    while (right < high && cost(start, right) <= limit) {
      low = right;
      right = Math.min(high, start + 2 * (right - start));
    }
    while (low < right) {
      const mid = Math.ceil((low + right) / 2);
      if (cost(start, mid) <= limit) low = mid;
      else right = mid - 1;
    }
    return low;
  }

  const chunks: SearchChunk[] = [];
  let previous = 0;
  let start = 0;
  while (start < last) {
    const limit = fit(start, max, last);
    if (limit <= previous) {
      if (start < previous) { start = previous; continue; }
      throw new Error("A single grapheme exceeds the embedding budget");
    }
    let end = limit;
    if (limit < last) {
      const wanted = Math.max(previous + 1, fit(start, target, limit));
      end = wanted;
      const minimum = Math.max(previous + 1, Math.ceil((start + wanted) / 2));
      for (let i = minimum; i <= limit; i++) {
        if (rank[i] > rank[end] || (rank[i] === rank[end] && Math.abs(i - wanted) < Math.abs(end - wanted))) end = i;
      }
    }
    // A real tokenizer can have non-monotone costs at word boundaries.
    while (end > previous && cost(start, end) > max) end--;
    if (end === previous) end = limit;
    const excerpt = text.slice(cuts[start], cuts[end]);
    if (excerpt.trim()) chunks.push({ startOffset: cuts[start], endOffset: cuts[end], text: excerpt });
    if (end === last) break;
    let low = start + 1;
    let high = end;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (cost(mid, end) <= overlap) high = mid;
      else low = mid + 1;
    }
    previous = end;
    start = low;
  }
  return chunks;
}
