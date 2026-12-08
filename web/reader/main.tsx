import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ContentPosition, ReaderBook, ReaderSection } from "../../src/contracts/book.js";
import { BookmarkControls } from "./BookmarkControls.js";
import { scrollToTextOffset } from "./position.js";

type ReadingState = { position: ContentPosition | null; csrfToken: string };
type Displayed = { section: ReaderSection; offset: number; warning?: string };

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(response.status === 404 ? "Книга или раздел недоступны." : "Не удалось загрузить книгу.");
  }
  return response.json();
}

function ReaderShell({ bookId, title }: { bookId: string; title: string }) {
  const [entry] = useState(() => new URLSearchParams(location.search));
  const groupId = entry.get("groupId");
  const query = groupId ? `?groupId=${encodeURIComponent(groupId)}` : "";
  const api = `/api/books/${encodeURIComponent(bookId)}`;
  const [initialAttempt, retryInitial] = useState(0);
  const [target, setTarget] = useState<ContentPosition | null>(null);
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
  const failedTarget = useRef<ContentPosition | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    async function initialize() {
      const book = await getJson<ReaderBook>(`${api}/content${query}`, signal);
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
        failedTarget.current = null;
        setError(cause.message);
        setLoading(false);
      }
    });
    return () => controller.abort();
  }, [api, entry, groupId, initialAttempt, query]);

  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    void getJson<ReaderSection>(`${api}/sections/${encodeURIComponent(target.sectionId)}${query}`, signal)
      .then(section => {
        if (signal.aborted) return;
        const valid = target.offset <= section.plainText.length;
        setDisplayed({
          section,
          offset: valid ? target.offset : 0,
          warning: valid ? undefined : "Сохранённое место недоступно. Раздел открыт с начала.",
        });
        failedTarget.current = null;
        setLoading(false);
      })
      .catch((cause: Error) => {
        if (!signal.aborted) {
          failedTarget.current = target;
          setError(cause.message);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [api, query, target]);

  useLayoutEffect(() => {
    if (displayed && body.current) {
      scrollToTextOffset(body.current, displayed.section.plainText, displayed.offset);
    }
  }, [displayed]);

  useEffect(() => {
    if (!displayed || !reading) return;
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
      if (!active || groupId) return;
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

  function navigate(sectionId: string | null | undefined) {
    if (!sectionId) return;
    setTarget({ sectionId, offset: 0 });
  }

  function retry() {
    if (failedTarget.current) setTarget({ ...failedTarget.current });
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
        <article className="reader-content" ref={body} aria-label={displayed.section.title ?? "Текст книги"}
          dangerouslySetInnerHTML={{ __html: displayed.section.safeHtml }} />
        {canBookmark && !loading && <BookmarkControls key={displayed.section.id} api={api}
          section={displayed.section} offset={displayed.offset} groupId={groupId} content={body} />}
        <nav className="reader-actions" aria-label="Соседние разделы">
          <button type="button" disabled={loading || !displayed.section.previousSectionId}
            onClick={() => navigate(displayed.section.previousSectionId)}>Предыдущий раздел</button>
          <button type="button" disabled={loading || !displayed.section.nextSectionId}
            onClick={() => navigate(displayed.section.nextSectionId)}>Следующий раздел</button>
        </nav>
      </>}
    </main>
  );
}

const root = document.getElementById("reader");
if (!root?.dataset.bookId || root.dataset.bookTitle === undefined) {
  throw new Error("Missing reader book metadata");
}
createRoot(root).render(<ReaderShell bookId={root.dataset.bookId} title={root.dataset.bookTitle} />);
