function normalize(text: string) {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function indexText(content: HTMLElement) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const parts: { node: Text; normalized: string; start: number }[] = [];
  let start = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const normalized = normalize(node.data);
    if (!normalized) continue;
    parts.push({ node, normalized, start });
    start += normalized.length + 1;
  }
  return parts;
}

function matchesSection(parts: ReturnType<typeof indexText>, plainText: string) {
  // The importer replaces markup tags with whitespace.
  return parts.map(part => part.normalized).join(" ") === plainText;
}

function readingTop() {
  return document.querySelector(".reader-header")?.getBoundingClientRect().bottom ?? 0;
}

function offsetInPart(part: ReturnType<typeof indexText>[number], rawOffset: number) {
  const prefix = part.node.data.slice(0, rawOffset).normalize("NFC").replace(/\s+/gu, " ").trimStart();
  return part.start + Math.min(prefix.length, part.normalized.length);
}

export function bookmarkPosition(content: HTMLElement, plainText: string, fallback: number) {
  const selection = document.getSelection();
  const selected = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  const inSection = selected && content.contains(selected.startContainer) && content.contains(selected.endContainer);
  const parts = indexText(content);
  if (!matchesSection(parts, plainText)) {
    return inSection ? null : { offset: fallback };
  }
  if (inSection) {
    const selectedParts = parts.filter(({ node }) => selected.intersectsNode(node));
    const first = selectedParts.find(({ node }) => node !== selected.startContainer || selected.startOffset < node.length);
    const last = selectedParts.at(-1)?.node === selected.endContainer && selected.endOffset === 0
      ? selectedParts.at(-2) : selectedParts.at(-1);
    if (first && last) {
      const offset = offsetInPart(first, selected.startContainer === first.node ? selected.startOffset : 0);
      const endOffset = offsetInPart(last, selected.endContainer === last.node ? selected.endOffset : last.node.length);
      if (endOffset > offset) return { offset, endOffset };
    }
  }

  if (content.parentElement?.hasAttribute("data-columns")) return { offset: fallback };
  const top = readingTop();
  const range = document.createRange();
  for (const part of parts) {
    range.selectNodeContents(part.node);
    if (range.getBoundingClientRect().bottom <= top) continue;
    let left = 0;
    let right = part.node.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      range.setStart(part.node, middle);
      range.collapse(true);
      if (range.getBoundingClientRect().bottom <= top) left = middle + 1;
      else right = middle;
    }
    return { offset: offsetInPart(part, left) };
  }
  return { offset: fallback };
}

export function scrollToTextOffset(content: HTMLElement, plainText: string, offset: number): void {
  if (offset === 0) {
    window.scrollTo(0, 0);
    return;
  }
  let parts = indexText(content);
  if (!matchesSection(parts, plainText)) {
    const text = document.createTextNode(plainText);
    content.replaceChildren(text);
    parts = [{ node: text, normalized: plainText, start: 0 }];
  }
  for (const part of parts) {
    const { node, normalized, start } = part;
    if (offset > start + normalized.length) continue;
    let left = 0;
    let right = node.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (offsetInPart(part, middle) < offset) left = middle + 1;
      else right = middle;
    }
    const range = document.createRange();
    range.setStart(node, Math.min(left, node.length));
    range.collapse(true);
    window.scrollBy(0, range.getBoundingClientRect().top - readingTop() - 24);
    return;
  }
  content.scrollIntoView({ block: "end" });
}
