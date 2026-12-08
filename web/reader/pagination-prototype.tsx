// Standalone browser experiment. Compile and open as described in docs/pagination-spike.md.
type Grapheme = { node: Text; start: number; end: number; offset: number };
type Measure = (index: number) => number;

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function fixture() {
  const section = document.createElement("article");
  const image = new Image(240, 128);
  image.alt = "Иллюстрация к разделу";
  image.src = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="128"><rect width="240" height="128" fill="tan"/><circle cx="120" cy="64" r="44" fill="teal"/></svg>',
  );
  image.style.cssText = "display:block; break-inside:avoid";
  const paragraphs: string[] = [];
  for (let i = 1; i <= 24; i++) {
    if (i === 12) section.append(image);
    const paragraph = document.createElement("p");
    const raw = `Абзац ${i}.  На полях старого атласа осталась запись: Cafe\u0301\u00a0📚. `.repeat(3)
      + "За окном темнело, но читатель продолжал сверять названия рек на карте.";
    paragraph.textContent = raw;
    paragraph.style.margin = "0 0 0.6em";
    paragraphs.push(raw);
    section.append(paragraph);
  }
  // Independent expected plainText using the importer's NFC and whitespace contract.
  const plainText = paragraphs.join(" ").normalize("NFC").replace(/\s+/gu, " ").trim();
  return { section, image, plainText };
}

function indexGraphemes(section: HTMLElement, plainText: string) {
  const segments = new Intl.Segmenter("ru", { granularity: "grapheme" });
  const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
  const glyphs: Grapheme[] = [];
  let normalized = "";
  let space = false;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    space = normalized.length > 0;
    for (const { index, segment } of segments.segment(node.data)) {
      if (/^\s+$/u.test(segment)) {
        space = true;
        continue;
      }
      if (space && normalized.length > 0) normalized += " ";
      space = false;
      glyphs.push({ node, start: index, end: index + segment.length, offset: normalized.length });
      normalized += segment.normalize("NFC");
    }
  }
  check(normalized === plainText, "DOM and canonical section text differ");
  return glyphs;
}

// A: independently identify transitions by measuring every visible text grapheme.
function scanPages(glyphs: Grapheme[], pageOf: Measure) {
  const starts: number[] = [];
  for (let i = 0; i < glyphs.length; i++) {
    const page = pageOf(i);
    if (page === starts.length) starts.push(glyphs[i].offset);
    else check(page === starts.length - 1, "Non-monotone flow or column without text");
  }
  return starts;
}

// B: locate the first grapheme in each physical column with a lower-bound search.
function searchPages(glyphs: Grapheme[], count: number, pageOf: Measure) {
  const starts: number[] = [];
  let first = 0;
  for (let page = 0; page < count; page++) {
    let low = first;
    let high = glyphs.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (pageOf(mid) < page) low = mid + 1;
      else high = mid;
    }
    check(low < glyphs.length && pageOf(low) === page, "Column has no text anchor");
    starts.push(glyphs[low].offset);
    first = low + 1;
  }
  return starts;
}

async function runPaginationSpike() {
  const { section, image, plainText } = fixture();
  const height = 360;
  const viewport = document.createElement("div");
  viewport.style.cssText = "overflow:hidden; direction:ltr; writing-mode:horizontal-tb";
  section.style.cssText = `height:${height}px; column-count:1; column-fill:auto; column-gap:0; font:16px/1.5 Georgia,serif`;
  viewport.append(section);
  document.body.append(viewport);
  await image.decode();
  await document.fonts.ready;

  const glyphs = indexGraphemes(section, plainText);
  const offset = plainText.indexOf("📚", plainText.indexOf("Абзац 12."));
  const anchor = glyphs.find(g => g.offset === offset);
  check(!!anchor && anchor.node.substringData(anchor.start, anchor.end - anchor.start) === "📚",
    "Expected a two-code-unit anchor after the image");
  const range = document.createRange();
  function rect(g: Grapheme) {
    range.setStart(g.node, g.start);
    range.setEnd(g.node, g.end);
    return range.getBoundingClientRect();
  }
  const results = [];
  for (const width of [320, 640]) {
    for (const fontSize of [16, 22]) {
      viewport.scrollLeft = 0;
      viewport.style.width = width + "px";
      section.style.fontSize = fontSize + "px";
      const left = viewport.getBoundingClientRect().left;
      let probes = 0;
      const pageOf: Measure = i => {
        probes++;
        return Math.floor((rect(glyphs[i]).left - left) / width);
      };
      const count = () => Math.ceil(viewport.scrollWidth / width);
      const pages = count();
      const scanned = scanPages(glyphs, pageOf);
      const scanProbes = probes;
      probes = 0;
      const starts = searchPages(glyphs, pages, pageOf);
      const searchProbes = probes;
      check(starts.length > 1 && starts[0] === 0 && starts.join() === scanned.join(),
        "Two algorithms disagree on page boundaries");
      const illustration = image.getBoundingClientRect();
      const imagePage = Math.floor((illustration.left - left) / width);
      check(illustration.height === 128 && image.getClientRects().length === 1,
        "Illustration did not occupy its expected space");

      image.style.display = "none";
      const withoutImage = searchPages(glyphs, count(), pageOf);
      check(starts.join() !== withoutImage.join(), "Image did not affect layout");
      image.style.display = "block";
      const anchorPage = starts.findLastIndex(start => start <= offset);
      viewport.scrollLeft = anchorPage * width;
      const visible = viewport.getBoundingClientRect();
      const target = rect(anchor);
      check(target.left >= visible.left - 1 && target.right <= visible.right + 1 &&
        target.top >= visible.top - 1 && target.bottom <= visible.bottom + 1,
        "Restored anchor outside the displayed page");
      results.push({ width, fontSize, pages, scanProbes, searchProbes, imagePage: imagePage + 1,
        anchorPage: anchorPage + 1, firstBreak: starts[1], pagesWithoutImage: withoutImage.length });
    }
  }
  return { sectionId: "24", offset, textLength: plainText.length, height, results };
}

runPaginationSpike().then(result => {
  const report = document.createElement("pre");
  report.id = "pagination-result";
  report.textContent = JSON.stringify(result, null, 2);
  document.body.append(report);
}).catch(error => {
  document.body.append("Pagination check failed: " + error);
  throw error;
});
