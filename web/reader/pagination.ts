import type { ReaderSection } from "../../src/contracts/book.js";

type Glyph = { node: Text; start: number; end: number; offset: number };
export type SectionPages = { sectionId: string; starts: number[]; columns: number[] };

// Keep DOM coordinates separate from NFC/whitespace-normalized UTF-16 offsets.
export function indexSection(article: HTMLElement, plainText: string): Glyph[] | null {
  if (!Intl.Segmenter) return null;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  const glyphs: Glyph[] = [];
  let text = "";
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    let space = true;
    for (const { index, segment } of segments.segment(node.data)) {
      if (/^\s+$/u.test(segment)) {
        space = true;
        continue;
      }
      if (space && text.length) text += " ";
      space = false;
      glyphs.push({ node, start: index, end: index + segment.length, offset: text.length });
      text += segment.normalize("NFC");
    }
  }
  return text === plainText && glyphs.length ? glyphs : null;
}

export function measurePages(
  section: Pick<ReaderSection, "id" | "plainText">, viewport: HTMLElement, glyphs: Glyph[],
): SectionPages | null {
  const box = viewport.getBoundingClientRect();
  if (!box.width || !glyphs.length) return null;
  const origin = box.left - viewport.scrollLeft;
  const count = Math.max(1, Math.round(viewport.scrollWidth / box.width));
  const range = document.createRange();
  function column(i: number) {
    const g = glyphs[i];
    range.setStart(g.node, g.start);
    range.setEnd(g.node, g.end);
    const rect = range.getBoundingClientRect();
    return Math.floor((rect.left + rect.width / 2 - origin) / box.width);
  }
  const illustrations = new Set<number>();
  for (const image of viewport.querySelectorAll("img")) {
    const rect = image.getBoundingClientRect();
    if (rect.width && rect.height) illustrations.add(Math.floor((rect.left + rect.width / 2 - origin) / box.width));
  }
  const starts: number[] = [];
  const columns: number[] = [];
  let first = 0;
  for (let page = 0; page < count; page++) {
    let low = first;
    let high = glyphs.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (column(mid) < page) low = mid + 1;
      else high = mid;
    }
    if (low < glyphs.length && column(low) === page) {
      starts.push(glyphs[low].offset);
      first = low + 1;
    } else if (illustrations.has(page)) {
      // Use the inter-paragraph space if present. Adjacent plates can share an
      // address, so navigation also tracks the visual page within this layout.
      const next = glyphs[low]?.offset ?? section.plainText.length;
      starts.push(next && section.plainText[next - 1] === " " ? next - 1 : next);
    } else {
      // A forced column break can leave a completely empty column.
      continue;
    }
    columns.push(page);
  }
  return starts[0] === 0 ? { sectionId: section.id, starts, columns } : null;
}

export function pageAt(starts: number[], offset: number) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid] <= offset) low = mid;
    else high = mid;
  }
  return low;
}

// Some books have inline markup inside a word. Only remove synthetic gaps if
// the resulting glyph sequence agrees exactly with the imported text.
export function indexArticle(article: HTMLElement, text: string) {
  const indexed = indexSection(article, text);
  if (indexed) return indexed;
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const part = node.textContent?.normalize("NFC").replace(/\s+/gu, " ").trim();
    if (part) parts.push(part);
  }
  const glyphs = indexSection(article, parts.join(" "));
  if (!glyphs) return null;
  let offset = 0;
  let previous: Text | undefined;
  let end = 0;
  for (const g of glyphs) {
    if (text[offset] === " ") offset++;
    else if (previous === g.node && end !== g.start) return null;
    const value = g.node.data.slice(g.start, g.end).normalize("NFC");
    if (!text.startsWith(value, offset)) return null;
    g.offset = offset;
    offset += value.length;
    previous = g.node;
    end = g.end;
  }
  return offset === text.length ? glyphs : null;
}

// Resolve both ends against the same normalized glyph map used by pagination.
export function selectedGlyphRange(article: HTMLElement, glyphs: ReturnType<typeof indexArticle>) {
  const selection = document.getSelection();
  if (!glyphs?.length || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return null;
  const left = range.cloneRange(), right = range.cloneRange(), probe = document.createRange();
  left.collapse(true); right.collapse(false);
  function bound(end: boolean) {
    let lo = 0, hi = glyphs!.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, g = glyphs![mid];
      probe.setStart(g.node, end ? g.start : g.end); probe.collapse(true);
      const cmp = (end ? right : left).compareBoundaryPoints(Range.START_TO_START, probe);
      if (end ? cmp > 0 : cmp >= 0) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  const i = bound(false), j = bound(true);
  if (i >= j) return null;
  const last = glyphs[j - 1];
  return { offset: glyphs[i].offset,
    endOffset: last.offset + last.node.data.slice(last.start, last.end).normalize("NFC").length };
}
