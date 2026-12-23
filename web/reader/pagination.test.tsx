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
  const press = (name: string) => {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
    assert(!!button && !button.disabled, "Missing button " + name);
    button.click();
  };
  const key = (key: string, extra?: KeyboardEventInit) =>
    (document.activeElement ?? document).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...extra }));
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
  assert(!host.querySelector(".reader-popover"), "Settings should start closed");
  press("Размер шрифта");
  await settled();
  host.querySelector<HTMLButtonElement>('[aria-label="Обычный"]')!.focus();
  key("Escape");
  await settled();
  assert(!host.querySelector(".reader-popover"), "Escape should close settings");
  press("Размер шрифта");
  await settled();
  press("Крупный");
  await checkAnchor("large type");
  assert(content.current!.style.fontSize === "1.5rem" && !host.querySelector(".reader-popover"), "Font selection");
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
  press("Вперёд");
  await settled();
  assert(current > offset && turns.length > 0, "Next page must advance");
  press("Назад");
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
  const wrapped = document.createRange();
  wrapped.selectNodeContents(content.current!.querySelector("em")!);
  selection.removeAllRanges(); selection.addRange(wrapped);
  const inlineMark = bookmarkPosition(content.current!, inline.plainText, 0);
  assert(inlineMark?.offset === 4 && inlineMark.endOffset === 6, "Bookmark in a split inline word");
  selection.removeAllRanges();
  const single = host.querySelector<HTMLInputElement>('input[type="range"]');
  assert(single?.disabled === true && single.value === "1" && single.max === "1", "Single-page slider must be disabled");
  root.render(<ReaderViewport section={{ ...inline, plainText: "Несовпадение" }} offset={2} content={content}
    onTurn={() => {}} selection={mark} />);
  await settled();
  assert(!host.querySelector('input[type="range"]'), "Cannot offer page jumps without text positions");
  assert(!CSS.highlights.has("passage") && !!host.querySelector('[role="status"]') &&
    !!content.current!.querySelector("em"), "Unreliable highlight must be rejected");

  const plate = `<img style="display:block;break-before:column" src="${img.src}" alt="Карта">`;
  const illustrated = { ...section, plainText: "Начало Конец", nextSectionId: "25",
    safeHtml: `<p>Начало</p>${plate}${plate}<p style="break-before:column">Конец</p>${plate}` };
  let boundary = "";
  function showPage(offset: number, pageHint?: number) {
    root.render(<ReaderViewport section={illustrated} offset={offset} pageHint={pageHint} content={content}
      onTurn={(start, _, page) => showPage(start, page)} onBoundary={direction => { boundary = direction; }} />);
  }
  showPage(0);
  await settled();
  const disabled = (name: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)?.disabled;
  assert(disabled("В начало раздела") === true && disabled("Назад") === true, "Missing first-page stops");
  for (const n of [1, 2, 3, 4, 5]) {
    assert(label() === `Страница ${n} из 5`, "Missing plate or text on page " + n);
    assert(Math.abs(box.scrollLeft - (n - 1) * box.clientWidth) <= 1, "Wrong column " + n);
    if (n === 5) break;
    press("Вперёд");
    await settled();
  }
  press("Вперёд");
  assert(boundary === "next", "Trailing illustration must lead to next chapter");
  for (const n of [4, 3, 2, 1]) {
    press("Назад");
    await settled();
    assert(label() === `Страница ${n} из 5`, "Reverse turn stalled on page " + n);
  }
  press("В конец раздела");
  await settled();
  assert(label() === "Страница 5 из 5", "Jump to last");
  assert(disabled("В конец раздела") === true && disabled("Вперёд") === false, "Last page must allow crossing a boundary");
  press("В начало раздела");
  await settled();
  assert(label() === "Страница 1 из 5", "Jump to first");
  press("Перейти к странице");
  await settled();
  const input = host.querySelector<HTMLInputElement>('input[name="page"]')!;
  assert(document.activeElement === input, "Missing keyboard focus");
  key("ArrowRight");
  await settled();
  assert(label() === "Страница 1 из 5", "Arrow in the input turned the page");
  input.value = "0";
  assert(!input.checkValidity(), "Zero accepted");
  input.value = "6";
  assert(!input.checkValidity(), "Invalid page accepted");
  input.value = "3";
  input.form!.requestSubmit();
  await settled();
  assert(label() === "Страница 3 из 5", "Jump to second consecutive plate");
  for (const modifier of ["ctrlKey", "altKey", "metaKey", "shiftKey", "isComposing"]) {
    key("ArrowRight", { [modifier]: true });
    await settled();
    assert(label() === "Страница 3 из 5", "Shortcut turned the page: " + modifier);
  }
  key("ArrowRight");
  await settled();
  assert(label() === "Страница 4 из 5", "Keyboard turn");
  key("ArrowLeft");
  await settled();
  assert(label() === "Страница 3 из 5", "Keyboard reverse");
  const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!;
  assert(slider.min === "1" && slider.max === "5" && slider.value === "3" && !slider.disabled, "Slider range");
  assert(slider.getAttribute("aria-valuetext") === "3 из 5", "Slider value");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "2");
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
  assert(label() === "Страница 2 из 5", "Slider missed illustration");
  // Ordinary navigation provides the old page start, not an explicit search-hit anchor.
  // Choose a glyph near the end of that page. It must remain visible after reflow.
  current = 0;
  render();
  await settled();
  const candidates = Array.from(content.current!.querySelectorAll("p")).flatMap(p =>
    Array.from(p.childNodes).filter((node): node is Text => node.nodeType === Node.TEXT_NODE));
  const bounds = box.getBoundingClientRect();
  const chosen = document.createRange();
  let hit = false;
  outer: for (const n of candidates) for (let i=0; i<n.length-1; i++) {
    if (!/\p{L}/u.test(n.data[i])) continue;
    const r = document.createRange();
    r.setStart(n, i); r.setEnd(n, i+1);
    const rect = r.getBoundingClientRect();
    if (rect.left >= bounds.left && rect.right <= bounds.right+1 && rect.top > bounds.top+bounds.height*.55
        && rect.bottom < bounds.bottom) { chosen.setStart(n,i); chosen.setEnd(n,i+1); hit=true; break outer; }
  }
  assert(hit, "Need a glyph from the lower half of an ordinary page");
  selection.removeAllRanges(); selection.addRange(chosen);
  const turnsBefore = turns.length;
  host.style.width = "230px";
  await settled();
  const newBounds = box.getBoundingClientRect(), selectedRect = chosen.getBoundingClientRect();
  assert(selectedRect.left >= newBounds.left-1 && selectedRect.right <= newBounds.right+1 &&
    selectedRect.top >= newBounds.top-1 && selectedRect.bottom <= newBounds.bottom+1,
    "Selected ordinary-page word disappeared on reflow");
  assert(turns.length === turnsBefore, "Selected range reflow changed reading progress");
  selection.removeAllRanges();
  // Ordinary page navigation includes a visual hint. Its start is captured once, not
  // rounded to a different column on each leg of a series of font/viewport changes.
  host.style.width = "480px";
  let logical: { offset: number; hint?: number } = { offset: 0 };
  let canonical = -1;
  function paint() {
    root.render(<ReaderViewport section={section} offset={logical.offset} pageHint={logical.hint}
      destination={logical} content={content} onVisible={(_start, _end, address) => { canonical = address; }}
      onTurn={(offset, _direction, hint) => { logical = { offset, hint }; paint(); }} />);
  }
  async function font(name: string) { press("Размер шрифта"); await settled(); press(name); await settled(); }
  paint(); await settled(); await font("Обычный");
  press("Вперёд"); await settled(); press("Вперёд"); await settled();
  const baseline = label(), baseAddress = logical.offset;
  for (let n = 0; n < 5; n++) {
    await font("Крупный");
    assert(canonical === baseAddress, "Font change replaced the text anchor with a column boundary");
    host.style.width = "350px"; await settled();
    host.style.width = "480px"; await settled();
    await font("Обычный");
    assert(canonical === baseAddress && label() === baseline, "Round trip drifted, cycle " + n);
  }
  press("Вперёд"); await settled();
  assert(logical.offset > baseAddress && canonical === logical.offset, "Explicit next did not replace anchor");
  const next = logical.offset;
  await font("Крупный"); await font("Обычный");
  assert(canonical === next, "Reflow revived a previous destination");
  press("Назад"); await settled();
  assert(logical.offset === baseAddress && label() === baseline, "Explicit previous did not restore the page");
  root.unmount();
  return results.join("; ");
}

checkPagination().then(
  report => { document.body.textContent = "PASS " + report; },
  error => { document.body.textContent = "FAIL " + error; throw error; },
);
