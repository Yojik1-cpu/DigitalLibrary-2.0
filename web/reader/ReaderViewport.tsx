/// <reference lib="dom.iterable" />
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ReaderControls } from "./ReaderControls.js";
import type { Passage } from "../../src/contracts/search.js";
import type { ReaderSection } from "../../src/contracts/book.js";
import { indexSection, indexArticle, selectedGlyphRange, measurePages, pageAt, type SectionPages } from "./pagination.js";

type Props = {
  section: ReaderSection;
  offset: number;
  pageHint?: number;
  selection?: Pick<Passage, 'position' | 'endOffset'> & { match?: 'semantic' | 'lexical' };
  initialSize?: number;
  content: RefObject<HTMLElement | null>;
  onTurn: (offset: number, direction: "previous" | "next" | "jump", page: number) => void;
  onHide?: () => void;
  onSizeChange?: (size: number) => void;
  preview?: ReactNode;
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
  .reader-window[data-columns] img {
    max-width: 100%; max-height: var(--page-height); object-fit: contain;
    break-inside: avoid; vertical-align: middle;
  }
`;

export function ReaderViewport({ section, offset, pageHint, selection, initialSize, content, onTurn, onBoundary, onVisible,
  onHide, onSizeChange, preview }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(initialSize ?? 1.15);
  const [layoutState, setLayout] = useState<{
    section: ReaderSection; pages: SectionPages | null; glyphs: ReturnType<typeof indexSection>;
    inputOffset: number; inputHint?: number; textAnchor: number;
  }>();
  const [line, setLine] = useState<{ top: number; height: number }>();
  const [unmapped, setUnmapped] = useState(false);
  const measured = layoutState?.section === section;
  const pages = measured ? layoutState.pages : null;
  const anchor = useRef(offset);
  const desired = useRef({ section, offset, pageHint });
  desired.current = { section, offset, pageHint };
  const lastPage = useRef<{ section: ReaderSection; inputOffset: number; inputHint?: number;
    start: number; end: number }>(undefined);
  const beforeFont = useRef<number | undefined>(undefined);
  const pinned = measured && layoutState.inputOffset === offset && layoutState.inputHint === pageHint
    ? layoutState.textAnchor : offset;
  function selectedOnPage(glyphs: ReturnType<typeof indexArticle>) {
    const old = lastPage.current, addr = desired.current;
    if (!old || old.section !== addr.section || old.inputOffset !== addr.offset || old.inputHint !== addr.pageHint ||
        !content.current) return undefined;
    const mark = selectedGlyphRange(content.current, glyphs);
    return mark && mark.offset >= old.start && mark.offset < old.end ? mark.offset : undefined;
  }
  const html = useMemo(() => ({ __html: section.safeHtml }), [section.safeHtml]);
  const page = !pages ? 0
    : pageHint !== undefined && pages.starts[pageHint] === pinned ? pageHint
    : pinned === 0 && !selection ? 0 : pageAt(pages.starts, pinned);

  useLayoutEffect(() => {
    anchor.current = pinned;
    if (!measured) return;
    if (viewport.current && pages) {
      viewport.current.scrollLeft = pages.columns[page] * viewport.current.getBoundingClientRect().width;
    }
    const start = pages?.starts[page] ?? pinned, end = pages?.starts[page + 1] ?? section.plainText.length + 1;
    lastPage.current = { section, inputOffset: offset, inputHint: pageHint, start, end };
    onVisible?.(start, end);
  }, [offset, pageHint, pinned, page, pages, section, measured, onVisible]);

  useLayoutEffect(() => {
    const box = viewport.current!;
    const article = content.current!;
    const glyphs = indexArticle(article, section.plainText);
    let active = true;
    let frame = 0;
    let continuous = false;
    function layout() {
      frame = 0;
      const addr = desired.current, old = lastPage.current;
      const same = old?.section === addr.section && old.inputOffset === addr.offset && old.inputHint === addr.pageHint;
      // Preserve an actual selected word, an explicit bookmark/search address, or the visible column start.
      const currentSelection = selectedOnPage(glyphs);
      const textAnchor = same ? beforeFont.current ?? currentSelection ??
        (addr.pageHint === undefined && addr.offset >= old!.start && addr.offset < old!.end
          ? addr.offset : old!.start) : addr.offset;
      beforeFont.current = undefined;
      anchor.current = textAnchor;
      box.toggleAttribute("data-columns", true);
      const next = glyphs && getComputedStyle(article).direction === "ltr"
        && getComputedStyle(article).writingMode === "horizontal-tb"
        ? measurePages(section, box, glyphs) : null;
      box.toggleAttribute("data-columns", !!next);
      if (!next) {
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
      setLayout({ section, pages: next, glyphs, inputOffset: addr.offset, inputHint: addr.pageHint, textAnchor });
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

  function step(direction: "previous" | "next") {
    const target = page + (direction === "next" ? 1 : -1);
    if (pages && target >= 0 && target < pages.starts.length) onTurn(pages.starts[target], direction, target);
    else onBoundary?.(direction);
  }

  function jump(number: number) {
    const target = number - 1;
    if (pages && target !== page && pages.starts[target] !== undefined) onTurn(pages.starts[target], "jump", target);
  }

  return <>
    <style>{styles}</style>
    {unmapped && <p role="status">Не удалось точно выделить цитату. Текст раздела доступен для чтения.</p>}
    <div className="reader-sheet" style={{ position: "relative" }}>
      {line && <span aria-hidden="true" data-passage-line style={{ ...line, position: "absolute",
        width: 3, left: -12, background: "var(--sea, #255c5b)", borderRadius: 2, pointerEvents: "none" }} />}
      <div className="reader-window" ref={viewport}>
        <article className="reader-content" ref={content} style={{ fontSize: size + "rem" }}
          aria-label={section.title ?? "Текст книги"} dangerouslySetInnerHTML={html} />
      </div>
    </div>
    {measured && <ReaderControls key={section.id} page={page + 1} count={pages?.starts.length ?? 0}
      previous={page > 0 || !!(section.previousSectionId && onBoundary)}
      next={!!(pages && page + 1 < pages.starts.length) || !!(section.nextSectionId && onBoundary)}
      onStep={step} onJump={jump} onHide={onHide} preview={preview} size={size}
      beforeSize={() => { beforeFont.current = selectedOnPage(layoutState?.glyphs ?? null); }}
      onSize={value => { beforeFont.current ??= selectedOnPage(layoutState?.glyphs ?? null);
        setSize(value); onSizeChange?.(value); }} />}
  </>;
}
