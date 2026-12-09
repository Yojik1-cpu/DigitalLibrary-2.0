import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ReaderSection } from "../../src/contracts/book.js";
import { indexSection, measurePages, pageAt, type SectionPages } from "./pagination.js";
import { scrollToTextOffset } from "./position.js";

type Props = {
  section: ReaderSection;
  offset: number;
  content: RefObject<HTMLElement | null>;
  onTurn: (offset: number) => void;
  onBoundary?: (direction: "previous" | "next") => void;
  onLastPageMeasured?: (sectionId: string, offset: number) => void;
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

export function ReaderViewport({ section, offset, content, onTurn, onBoundary, onLastPageMeasured }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(1.15);
  const [pages, setPages] = useState<SectionPages | null>(null);
  const anchor = useRef(offset);
  const html = useMemo(() => ({ __html: section.safeHtml }), [section.safeHtml]);
  const page = pages ? pageAt(pages.starts, offset) : 0;

  useLayoutEffect(() => {
    anchor.current = offset;
    if (viewport.current && pages?.sectionId === section.id) {
      viewport.current.scrollLeft = page * viewport.current.getBoundingClientRect().width;
    }
  }, [offset, page, pages, section.id]);

  useLayoutEffect(() => {
    const box = viewport.current!;
    const article = content.current!;
    const glyphs = indexSection(article, section.plainText);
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
          scrollToTextOffset(article, section.plainText, anchor.current);
        }
      }
      continuous = !next;
      setPages(next);
      onLastPageMeasured?.(section.id, next?.starts.at(-1) ?? section.plainText.length);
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
  }, [section, content, size, onLastPageMeasured]);

  return <>
    <style>{styles}</style>
    <label>Размер шрифта <select value={size} onChange={event => setSize(Number(event.target.value))}>
      <option value={1}>Мелкий</option><option value={1.15}>Обычный</option><option value={1.5}>Крупный</option>
    </select></label>
    <div className="reader-window" ref={viewport}>
      <article className="reader-content" ref={content} style={{ fontSize: size + "rem" }}
        aria-label={section.title ?? "Текст книги"} dangerouslySetInnerHTML={html} />
    </div>
    {pages && <nav aria-label="Страницы раздела" className="reader-actions">
      <button type="button" disabled={page === 0 && !(section.previousSectionId && onBoundary)}
        onClick={() => page > 0 ? onTurn(pages.starts[page - 1]) : onBoundary?.("previous")}>Назад</button>
      <span aria-live="polite">Страница {page + 1} из {pages.starts.length}</span>
      <button type="button" disabled={page + 1 >= pages.starts.length && !(section.nextSectionId && onBoundary)}
        onClick={() => page + 1 < pages.starts.length ? onTurn(pages.starts[page + 1]) : onBoundary?.("next")}>Вперёд</button>
    </nav>}
  </>;
}
