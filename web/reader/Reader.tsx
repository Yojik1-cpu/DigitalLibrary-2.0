import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ContentPosition, ReaderSection } from "../../src/contracts/book.js";
import { BookUnavailable, ContentCache } from "./content-cache.js";
import { BookmarkControls } from "./BookmarkControls.js";
import { ReaderViewport } from "./ReaderViewport.js";

type ReadingState = { position: ContentPosition | null; csrfToken: string };
type Displayed = { section: ReaderSection; offset: number; enteringLastPage?: boolean; warning?: string };
type Destination = { sectionId: string; offset: number | "end" };

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(response.status === 404 ? "Книга или раздел недоступны." : "Не удалось загрузить книгу.");
  }
  return response.json();
}

export function Reader({ bookId, title }: { bookId: string; title: string }) {
  const [entry] = useState(() => new URLSearchParams(location.search));
  const groupId = entry.get("groupId");
  const query = groupId ? `?groupId=${encodeURIComponent(groupId)}` : "";
  const api = `/api/books/${encodeURIComponent(bookId)}`;
  const [initialAttempt, retryInitial] = useState(0);
  const cache = useMemo(() => new ContentCache(api, query), [api, query]);
  const [target, setTarget] = useState<Destination | null>(null);
  const [displayed, setDisplayed] = useState<Displayed | null>(null);
  const [reading, setReading] = useState<ReadingState | null>(null);
  const [canBookmark, setCanBookmark] = useState(false);
  const [warning, setWarning] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const body = useRef<HTMLElement>(null);
  const openId = useRef("");
  const opening = useRef<Promise<void> | null>(null);
  const sequence = useRef(0);
  const failedTarget = useRef<Destination | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const visible = useRef<ReaderSection | null>(null);
  const unavailable = useCallback(() => {
    activeRequest.current?.abort();
    cache.clear();
    visible.current = null;
    failedTarget.current = null;
    setDisplayed(null);
    setTarget(null);
    setReading(null);
    setLoading(false);
    setWarning("");
    setError("Книга или контекст чтения больше недоступны.");
  }, [cache]);

  useEffect(() => {
    const controller = new AbortController();
    const check = () => {
      const request = activeRequest.current;
      if (!visible.current) return;
      void cache.check(controller.signal).catch(cause => {
        if (!controller.signal.aborted && request === activeRequest.current && cause instanceof BookUnavailable) unavailable();
      });
    };
    window.addEventListener("focus", check);
    return () => {
      window.removeEventListener("focus", check);
      controller.abort();
      visible.current = null;
      cache.clear();
    };
  }, [cache, unavailable]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    async function initialize() {
      const book = await cache.check(signal);
      if (!book.firstSectionId) throw new Error("В этой книге пока нет текста.");
      let state: ReadingState | null = null;
      if (book.role === "reader") {
        try {
          state = await getJson<ReadingState>(`${api}/position`, signal);
        } catch {
          if (signal.aborted) return;
          setWarning("Не удалось загрузить место чтения.");
        }
      }
      if (signal.aborted) return;
      setCanBookmark(book.role === "reader");
      setReading(state);
      const sectionId = entry.get("sectionId");
      const offset = Number(entry.get("offset") ?? 0);
      if (sectionId && (!Number.isSafeInteger(offset) || offset < 0)) {
        throw new Error("Некорректная позиция в книге.");
      }
      const saved = !groupId && entry.get("entry") === "continue" ? state?.position : null;
      setTarget(sectionId ? { sectionId, offset } : saved ?? { sectionId: book.firstSectionId, offset: 0 });
    }
    void initialize().catch((cause: Error) => {
      if (!signal.aborted) {
        if (cause instanceof BookUnavailable) return unavailable();
        failedTarget.current = null;
        setError(cause.message);
        setLoading(false);
      }
    });
    return () => controller.abort();
  }, [api, cache, entry, groupId, initialAttempt, unavailable]);

  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    const { signal } = controller;
    activeRequest.current = controller;
    setLoading(true);
    setError("");
    async function prepare(destination: Destination) {
      if (visible.current) await cache.check(signal);
      signal.throwIfAborted();
      const current = visible.current;
      if (current?.id === destination.sectionId) return current;
      try {
        return await cache.section(destination.sectionId);
      } catch (cause) {
        signal.throwIfAborted();
        // Distinguish an unavailable book from a retryable section failure.
        await cache.check(signal);
        throw cause;
      }
    }
    void prepare(target)
      .then(section => {
        if (signal.aborted) return;
        const offset = target.offset === "end" ? section.plainText.length : target.offset;
        const valid = offset <= section.plainText.length;
        visible.current = section;
        setDisplayed({
          section,
          enteringLastPage: target.offset === "end",
          offset: valid ? offset : 0,
          warning: valid ? undefined : "Сохранённое место недоступно. Раздел открыт с начала.",
        });
        failedTarget.current = null;
        setLoading(false);
      })
      .catch((cause: Error) => {
        if (!signal.aborted) {
          if (cause instanceof BookUnavailable) return unavailable();
          failedTarget.current = target;
          setError(cause.message);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [cache, target, unavailable]);

  const section = displayed?.section;
  useEffect(() => {
    if (!section) return;
    for (const id of [section.previousSectionId, section.nextSectionId]) {
      // Speculative reads never commit a display or a reading position.
      if (id) void cache.section(id).catch(() => {});
    }
  }, [cache, section]);

  useEffect(() => {
    if (!displayed || displayed.enteringLastPage || !reading) return;
    const { section, offset } = displayed;
    const currentSequence = ++sequence.current;
    openId.current ||= crypto.randomUUID();
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": reading.csrfToken };
    opening.current ??= fetch(`${api}/open`, {
      method: "POST", headers, body: JSON.stringify({ openId: openId.current }),
    }).then(response => {
      if (!response.ok) throw new Error("Could not record opening");
    }).catch(error => {
      opening.current = null;
      throw error;
    });
    let active = true;
    void opening.current.then(async () => {
      // The persisted progress currently has one slot per reader and book.
      if (!visible.current || groupId) return;
      const response = await fetch(`${api}/position`, {
        method: "PUT", headers,
        body: JSON.stringify({ sectionId: section.id, offset, openId: openId.current, sequence: currentSequence }),
      });
      if (!response.ok) throw new Error("Could not save reading place");
    }).catch(() => {
      if (active) setWarning("Не удалось сохранить место чтения.");
    });
    return () => { active = false; };
  }, [api, displayed, groupId, reading]);

  const recordLastPage = useCallback((sectionId: string, offset: number) => {
    setDisplayed(current => current?.section.id === sectionId && current.enteringLastPage
      ? { ...current, offset, enteringLastPage: false } : current);
  }, []);

  function navigate(sectionId: string | null, offset: Destination["offset"] = 0) {
    if (!sectionId) return;
    activeRequest.current?.abort();
    setTarget({ sectionId, offset });
  }

  function retry() {
    if (failedTarget.current) navigate(failedTarget.current.sectionId, failedTarget.current.offset);
    else retryInitial(attempt => attempt + 1);
  }

  return (
    <main className="reader-main">
      <nav className="reader-back" aria-label="Навигация по книге">
        <a href={`/books/${bookId}`}>← К карточке книги</a>
      </nav>
      <h1 className="reader-title">{title}</h1>
      {error && <div role="alert"><p>{error}</p><button type="button" onClick={retry}>Повторить</button></div>}
      {loading && <p role="status">Загружаем раздел…</p>}
      {(displayed?.warning || warning) && <p role="status">{displayed?.warning || warning}</p>}
      {displayed && <>
        <ReaderViewport section={displayed.section} offset={displayed.offset} content={body}
          onLastPageMeasured={displayed.enteringLastPage ? recordLastPage : undefined}
          onTurn={offset => navigate(displayed.section.id, offset)}
          onBoundary={direction => direction === "previous"
            ? navigate(displayed.section.previousSectionId, "end") : navigate(displayed.section.nextSectionId)} />
        {canBookmark && !loading && <BookmarkControls key={displayed.section.id} api={api}
          section={displayed.section} offset={displayed.offset} groupId={groupId} content={body} />}
        <nav className="reader-actions" aria-label="Соседние разделы">
          <button type="button" disabled={!displayed.section.previousSectionId}
            onClick={() => navigate(displayed.section.previousSectionId)}>Предыдущий раздел</button>
          <button type="button" disabled={!displayed.section.nextSectionId}
            onClick={() => navigate(displayed.section.nextSectionId)}>Следующий раздел</button>
        </nav>
      </>}
    </main>
  );
}
