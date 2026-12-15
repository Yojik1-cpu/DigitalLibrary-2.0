/// <reference lib="dom.iterable" />
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Passage } from "../../src/contracts/search.js";
import type { ReaderSection } from "../../src/contracts/book.js";
import { indexSection, measurePages, pageAt, type SectionPages } from "./pagination.js";

type Props = {
  section: ReaderSection;
  offset: number;
  selection?: Passage & { match?: 'semantic' | 'lexical' };
  initialSize?: number;
  content: RefObject<HTMLElement | null>;
  onTurn: (offset: number, direction: "previous" | "next") => void;
  onBoundary?: (direction: "previous" | "next") => void;
  onVisible?: (start: number, end: number) => void;
};

const styles = `
  .reader-window { --page-height: clamp(8rem, calc(100dvh - 16rem), 52rem); }
  .reader-window[data-columns] { overflow: hidden; }
  .reader-window[data-columns] article {
    height: var(--page-height); column-count: 1; column-fill: auto; column-gap: 0;
    margin: 0; overflow-wrap: anywhere;
  }
  .reader-window[data-columns] img { max-width: 100%; max-height: var(--page-height); object-fit: contain; break-inside: avoid; }
`;

// Some books have inline markup inside a word. Only remove synthetic gaps if
// the resulting glyph sequence agrees exactly with the imported text.
function indexArticle(article: HTMLElement, text: string) {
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

export function ReaderViewport({ section, offset, selection, initialSize, content, onTurn, onBoundary, onVisible }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(initialSize ?? 1.15);
  const [layoutState, setLayout] = useState<{
    section: ReaderSection; pages: SectionPages | null; glyphs: ReturnType<typeof indexSection>;
  }>();
  const [line, setLine] = useState<{ top: number; height: number }>();
  const [unmapped, setUnmapped] = useState(false);
  const measured = layoutState?.section === section;
  const pages = measured ? layoutState.pages : null;
  const anchor = useRef(offset);
  const html = useMemo(() => ({ __html: section.safeHtml }), [section.safeHtml]);
  const page = pages ? pageAt(pages.starts, offset) : 0;

  useLayoutEffect(() => {
    anchor.current = offset;
    if (!measured) return;
    if (viewport.current && pages) {
      viewport.current.scrollLeft = page * viewport.current.getBoundingClientRect().width;
    }
    onVisible?.(pages?.starts[page] ?? offset, pages?.starts[page + 1] ?? section.plainText.length + 1);
  }, [offset, page, pages, section, measured, onVisible]);

  useLayoutEffect(() => {
    const box = viewport.current!;
    const article = content.current!;
    const glyphs = indexArticle(article, section.plainText);
    let active = true;
    let frame = 0;
    let continuous = false;
    function layout() {
      frame = 0;
      box.toggleAttribute("data-columns", true);
      const next = glyphs && getComputedStyle(article).direction === "ltr"
        && getComputedStyle(article).writingMode === "horizontal-tb"
        ? measurePages(section, box, glyphs) : null;
      box.toggleAttribute("data-columns", !!next);
      if (next) {
        box.scrollLeft = pageAt(next.starts, anchor.current) * box.getBoundingClientRect().width;
      } else {
        box.scrollLeft = 0;
        if (!continuous && glyphs && anchor.current > 0) {
          const target = glyphs.find(g => g.offset >= anchor.current) ?? glyphs.at(-1)!;
          const range = document.createRange();
          range.setStart(target.node, target.start);
          range.setEnd(target.node, target.end);
          window.scrollBy(0, range.getBoundingClientRect().top -
            (document.querySelector(".reader-header")?.getBoundingClientRect().bottom ?? 0) - 24);
        }
      }
      continuous = !next;
      setLayout({ section, pages: next, glyphs });
    }
    function schedule() {
      if (active && !frame) frame = requestAnimationFrame(layout);
    }
    layout();
    const observer = new ResizeObserver(schedule);
    observer.observe(box);
    article.querySelectorAll("img").forEach(image => observer.observe(image));
    article.addEventListener("load", schedule, true);
    article.addEventListener("error", schedule, true);
    window.addEventListener("resize", schedule);
    document.fonts.addEventListener("loadingdone", schedule);
    document.fonts.addEventListener("loadingerror", schedule);
    void document.fonts.ready.then(schedule);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      article.removeEventListener("load", schedule, true);
      article.removeEventListener("error", schedule, true);
      window.removeEventListener("resize", schedule);
      document.fonts.removeEventListener("loadingdone", schedule);
      document.fonts.removeEventListener("loadingerror", schedule);
    };
  }, [section, content, size]);

  useLayoutEffect(() => {
    setUnmapped(false);
    setLine(undefined);
    if (!selection || selection.position.sectionId !== section.id || !measured) return;
    const { glyphs } = layoutState;
    const first = glyphs?.find(g => g.offset === selection.position.offset);
    const end = glyphs?.findIndex(g => g.offset >= selection.endOffset) ?? -1;
    const last = glyphs?.at(end < 0 ? -1 : end - 1);
    if (!first || !last || last.offset < first.offset || selection.endOffset > section.plainText.length ||
      (selection.match !== "semantic" && (!CSS.highlights || typeof Highlight === "undefined"))) {
      setUnmapped(true);
      return;
    }
    const range = document.createRange();
    range.setStart(first.node, first.start);
    range.setEnd(last.node, last.end);
    if (selection.match === "semantic") {
      const bounds = viewport.current!.getBoundingClientRect();
      let top = bounds.bottom, bottom = bounds.top;
      for (const rect of range.getClientRects()) {
        if (rect.right <= bounds.left + .5 || rect.left >= bounds.right - .5 || !rect.width) continue;
        top = Math.min(top, Math.max(rect.top, bounds.top));
        bottom = Math.max(bottom, Math.min(rect.bottom, bounds.bottom));
      }
      if (bottom > top) setLine({ top: top - bounds.top, height: bottom - top });
      return;
    }
    // The browser paints the visible range rectangles inside the clipped column.
    CSS.highlights.set("passage", new Highlight(range));
    return () => { CSS.highlights.delete("passage"); };
  }, [selection, section, layoutState, measured, page]);

  const slot = document.getElementById("reader-font");
  const control = <label>Размер шрифта <select value={size} onChange={event => setSize(Number(event.target.value))}>
      <option value={1}>Мелкий</option><option value={1.15}>Обычный</option><option value={1.5}>Крупный</option>
    </select></label>;
  return <>
    <style>{styles}</style>
    {slot ? createPortal(control, slot) : control}
    {unmapped && <p role="status">Не удалось точно выделить цитату. Текст раздела доступен для чтения.</p>}
    <div className="reader-sheet" style={{ position: "relative" }}>
      {line && <span aria-hidden="true" data-passage-line style={{ ...line, position: "absolute",
        width: 3, left: -12, background: "var(--sea, #255c5b)", borderRadius: 2, pointerEvents: "none" }} />}
      <div className="reader-window" ref={viewport}>
        <article className="reader-content" ref={content} style={{ fontSize: size + "rem" }}
          aria-label={section.title ?? "Текст книги"} dangerouslySetInnerHTML={html} />
      </div>
    </div>
    {pages && <nav aria-label="Страницы раздела" className="reader-actions">
      <button type="button" disabled={page === 0 && !(section.previousSectionId && onBoundary)}
        onClick={() => page > 0 ? onTurn(pages.starts[page - 1], "previous") : onBoundary?.("previous")}>Назад</button>
      <span aria-live="polite">Страница {page + 1} из {pages.starts.length}</span>
      <button type="button" disabled={page + 1 >= pages.starts.length && !(section.nextSectionId && onBoundary)}
        onClick={() => page + 1 < pages.starts.length ? onTurn(pages.starts[page + 1], "next") : onBoundary?.("next")}>Вперёд</button>
    </nav>}
  </>;
}
