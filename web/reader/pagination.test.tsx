// Browser regression. From the repository root:
// web/reader/node_modules/.bin/esbuild web/reader/pagination.test.tsx --bundle --jsx=automatic --outfile=dist/dl24a/check.js
// Open an HTML page containing <body><script defer src="./check.js"></script> next to check.js.
// The final output is PASS or FAIL with the failing assertion.
// Recorded in Chrome 158 at 360 CSS px height: anchor in paragraph 17 on pages
// 10/19 (320px), 6/11 (640px), 9/17 (large type), 10/18 (image and font loaded).
import { createRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ReaderSection } from "../../src/contracts/book.js";
import { ReaderViewport } from "./ReaderViewport.js";
import { bookmarkPosition } from "./position.js";
import { pageAt } from "./pagination.js";

function assert(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

async function settled() {
  for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
}

async function checkPagination() {
  const host = document.createElement("div");
  document.body.append(host);
  host.style.width = "320px";
  const text = Array.from({ length: 32 }, (_, i) =>
    `Абзац ${i}. ` + "Cafe\u0301  у реки 📚 с картами. ".repeat(9));
  const plainText = text.join(" ").normalize("NFC").replace(/\s+/gu, " ").trim();
  const section: ReaderSection = {
    id: "24", title: null, plainText, previousSectionId: null, nextSectionId: null,
    safeHtml: text.map((p, i) => (i === 17 ? '<img alt="Карта">' : "") + "<p>" + p + "</p>").join(""),
  };
  const offset = plainText.indexOf("📚", plainText.indexOf("Абзац 17."));
  const mark = { position: { sectionId: "24", offset }, endOffset: offset + 185, version: "a".repeat(64) };
  let current = offset;
  const turns: number[] = [];
  const content = createRef<HTMLElement>();
  const root = createRoot(host);
  function render() {
    root.render(<ReaderViewport section={section} offset={current} selection={mark} content={content} onTurn={next => {
      turns.push(next);
      current = next;
      render();
    }} />);
  }
  flushSync(render);
  const box = host.querySelector<HTMLElement>(".reader-window")!;
  box.style.setProperty("--page-height", "360px");
  const label = () => host.querySelector('[aria-live="polite"]')?.textContent ?? "";
  const results: string[] = [];
  async function checkAnchor(name: string) {
    await settled();
    const node = content.current!.querySelectorAll("p")[17].firstChild as Text;
    const i = node.data.indexOf("📚");
    const range = document.createRange();
    range.setStart(node, i);
    range.setEnd(node, i + 2);
    const rect = range.getBoundingClientRect();
    const bounds = box.getBoundingClientRect();
    assert(box.scrollLeft > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
      rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1, name + ": anchor outside page");
    assert(bookmarkPosition(content.current!, plainText, current)?.offset === offset, "Bookmark anchor");
    const highlight = CSS.highlights.get("passage")?.values().next().value as Range;
    assert(!!highlight && highlight.toString().normalize("NFC").replace(/\s+/gu, " ").startsWith("📚 с картами."),
      "Incorrect highlight " + name);
    const rectangles = [...highlight.getClientRects()];
    assert(rectangles.length > 1 && Math.abs(rectangles[0].left - rect.left) < 1, "Highlight drift " + name);
    results.push(name + ": " + label());
    return range;
  }
  await checkAnchor("320px");
  host.style.width = "640px";
  await checkAnchor("640px");
  const select = host.querySelector("select")!;
  select.value = "1.5";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await checkAnchor("large type");
  const img = content.current!.querySelector("img")!;
  img.src = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180"/>');
  await img.decode();
  await checkAnchor("decoded image");
  const face = new FontFace("PaginationTest", 'local("Arial")');
  document.fonts.add(face);
  content.current!.style.fontFamily = "PaginationTest, serif";
  await face.load();
  const selected = await checkAnchor("loaded font");
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(selected);
  const bookmark = bookmarkPosition(content.current!, plainText, current);
  assert(bookmark?.offset === offset && bookmark.endOffset === offset + 2, "Selected emoji range");
  selection.removeAllRanges();
  assert(turns.length === 0, "Reflow must not save a new position");
  host.querySelectorAll("button")[1].click();
  await settled();
  assert(current > offset && turns.length > 0, "Next page must advance");
  host.querySelectorAll("button")[0].click();
  await settled();
  assert(current <= offset && current < turns[0], "Previous page must return");
  assert(pageAt([0, 4, 8], 4) === 1 && pageAt([0, 4, 8], 10) === 2, "Half-open pages");
  const semantic = { ...mark, match: "semantic" as const, endOffset: plainText.length };
  for (const [width, position] of [[640,offset], [480,turns[0]]]) {
    host.style.width = width + "px";
    root.render(<ReaderViewport section={section} offset={position} selection={semantic} content={content} onTurn={() => {}} />);
    await settled();
    const lines = host.querySelectorAll("[data-passage-line]");
    const bounds = box.getBoundingClientRect();
    const rect = lines[0]?.getBoundingClientRect();
    assert(lines.length === 1 && rect.width === 3 && rect.height > 8 && rect.left < bounds.left &&
      rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1 && !CSS.highlights.has("passage"), "Semantic line");
  }
  const inline = { ...section, plainText: "У моря маяк", safeHtml: "<p>У мо<em>ря</em> маяк</p>" };
  root.render(<ReaderViewport section={inline} offset={2} content={content} onTurn={() => {}}
    selection={{ ...mark, position: { sectionId: "24", offset: 2 }, endOffset: 6 }} />);
  await settled();
  assert(!host.querySelector("[data-passage-line]"), "Old line");
  assert(CSS.highlights.get("passage")?.values().next().value?.toString() === "моря" &&
    content.current!.querySelector("em")?.textContent === "ря", "Inline markup lost");
  root.render(<ReaderViewport section={{ ...inline, plainText: "Несовпадение" }} offset={2} content={content}
    onTurn={() => {}} selection={mark} />);
  await settled();
  assert(!CSS.highlights.has("passage") && !!host.querySelector('[role="status"]') &&
    !!content.current!.querySelector("em"), "Unreliable highlight must be rejected");
  root.unmount();
  return results.join("; ");
}

checkPagination().then(
  report => { document.body.textContent = "PASS " + report; },
  error => { document.body.textContent = "FAIL " + error; throw error; },
);
