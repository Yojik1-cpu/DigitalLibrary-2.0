const CHUNK_SIZE = 600;
const CHUNK_OVERLAP = 100;

export type SearchChunk = {
  startOffset: number;
  endOffset: number;
  text: string;
};

function beforeSurrogatePair(text: string, offset: number): number {
  const code = text.charCodeAt(offset);
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset;
}

export function chunkSection(text: string): SearchChunk[] {
  if (!text.trim()) {
    return [];
  }

  const chunks: SearchChunk[] = [];
  let startOffset = 0;
  while (startOffset < text.length) {
    const endOffset = beforeSurrogatePair(text, Math.min(startOffset + CHUNK_SIZE, text.length));
    const excerpt = text.slice(startOffset, endOffset);
    if (excerpt.trim()) {
      chunks.push({ startOffset, endOffset, text: excerpt });
    }
    if (endOffset === text.length) {
      break;
    }
    startOffset = beforeSurrogatePair(text, endOffset - CHUNK_OVERLAP);
  }
  return chunks;
}
