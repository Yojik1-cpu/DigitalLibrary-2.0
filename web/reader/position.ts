function normalize(text: string) {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function scrollToTextOffset(content: HTMLElement, plainText: string, offset: number): void {
  if (offset === 0) {
    window.scrollTo(0, 0);
    return;
  }
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const parts: { node: Text; normalized: string }[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const normalized = normalize(node.textContent ?? "");
    if (normalized) parts.push({ node: node as Text, normalized });
  }
  // Match the importer, which replaces every markup tag with whitespace.
  if (parts.map(part => part.normalized).join(" ") !== plainText) {
    const text = document.createTextNode(plainText);
    content.replaceChildren(text);
    parts.splice(0, parts.length, { node: text, normalized: plainText });
  }
  let remaining = offset;
  for (const { node, normalized } of parts) {
    if (remaining > normalized.length) {
      remaining -= normalized.length + 1;
      continue;
    }
    let left = 0;
    let right = node.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (normalize(node.data.slice(0, middle)).length < remaining) left = middle + 1;
      else right = middle;
    }
    const range = document.createRange();
    range.setStart(node, Math.min(left, node.length));
    range.collapse(true);
    const headerHeight = document.querySelector(".reader-header")?.getBoundingClientRect().height ?? 0;
    window.scrollBy(0, range.getBoundingClientRect().top - headerHeight - 24);
    return;
  }
  content.scrollIntoView({ block: "end" });
}
