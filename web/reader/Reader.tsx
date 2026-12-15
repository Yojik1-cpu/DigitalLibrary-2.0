import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ContentPosition, ReaderSection } from "../../src/contracts/book.js";
import { BookUnavailable, ContentCache } from "./content-cache.js";
import { BookmarkControls } from "./BookmarkControls.js";
import { ReaderViewport } from "./ReaderViewport.js";

import { acceptTurn, burstWindow, settle, type Session, type Turn } from "./reading-session.js";
import { ReadingPlaceStore, validPosition } from "./reading-place.js";
import type { Availability, PassageHit } from "../../src/contracts/search.js";
import { FragmentSearch, selectedHit, type Panel } from "./FragmentSearch.js";
import { indexSection } from "./pagination.js";

type ReadingState = { position: ContentPosition | null; csrfToken: string };
type Displayed = { section: ReaderSection; offset: number; target: Destination; warning?: string };
type Destination = { sectionId: string; offset: number | "end"; reason: Turn | "open" | "resume"; time: number; hit?: PassageHit };

type Catalog = { token: string; url: string; y: number; bookId: string; readerId?: string };
type Incoming = { query: string; hit: PassageHit; resultId: string };
type Resume = {
  incoming?: Incoming;
  token: string; readerId: string; bookId: string; groupId: string | null;
  position: ContentPosition; panel: Panel; preview: boolean; catalog?: Catalog; font: number;
};

function tabState<T>(key: string): T | undefined {
  try { return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? undefined; }
  catch { return undefined; }
}

const emptyPanel: Panel = { open: false, value: "", start: 0 };

function describe(section: ReaderSection, offset: number) {
  const template = document.createElement("template");
  template.innerHTML = section.safeHtml;
  const article = document.createElement("article");
  article.append(template.content);
  const glyphs = indexSection(article, section.plainText);
  const first = glyphs?.findIndex(g => g.offset >= offset) ?? -1;
  let end = section.plainText.length;
  if (glyphs && first >= 0) {
    const paragraph = glyphs[first].node.parentElement?.closest("p,li,blockquote,h1,h2,h3,h4");
    if (paragraph) {
      for (let i = first + 1; i < glyphs.length && glyphs[i].offset <= offset + 201; i++) {
        if (!paragraph.contains(glyphs[i].node)) { end = glyphs[i].offset; break; }
      }
    }
  }
  const text = section.plainText.slice(offset, end).trim();
  return { title: section.title ?? "Место чтения",
    excerpt: text.length <= 200 ? text : text.slice(0, 199).replace(/\s+\S*$/u, "") + "…" };
}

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
  const [incoming, setIncoming] = useState<Incoming>();
  const [availability, setAvailability] = useState<Availability>("unavailable");
  const [verified, setVerified] = useState<PassageHit>();
  const [panel, setPanel] = useState<Panel>(emptyPanel);
  const [catalog, setCatalog] = useState<Catalog>();
  const [initialSize, setInitialSize] = useState(1.15);
  const readerId = useRef("");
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
  const place = useRef<ReadingPlaceStore | null>(null);
  const session = useRef<Session | null>(null);
  const [progress, setProgress] = useState<Session | null>(null);
  const [hint, setHint] = useState<ReturnType<typeof describe> | null>(null);
  const [checking, setChecking] = useState(false);
  const lastDisplay = useRef<Displayed | null>(null);
  const commit = useCallback((next: Session) => {
    const before = session.current?.confirmed;
    session.current = next;
    setProgress(next);
    if (next.confirmed && (before?.sectionId !== next.confirmed.sectionId || before.offset !== next.confirmed.offset)) {
      place.current?.save(next.confirmed);
    }
  }, []);
  const failedTarget = useRef<Destination | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const visible = useRef<ReaderSection | null>(null);
  const unavailable = useCallback(() => {
    activeRequest.current?.abort();
    cache.clear();
    visible.current = null;
    session.current = null;
    setProgress(null);
    place.current = null;
    setIncoming(undefined);
    setPanel(emptyPanel);
    setVerified(undefined);
    setCatalog(undefined);
    lastDisplay.current = null;
    setChecking(false);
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
      void cache.check(controller.signal).then(book => {
        if (!controller.signal.aborted) setAvailability(book.searchAvailability);
      }).catch(cause => {
        if (!controller.signal.aborted && request === activeRequest.current && cause instanceof BookUnavailable) unavailable();
      });
    };
    const hide = (event: PageTransitionEvent) => {
      if (session.current?.recent.length) commit(settle(session.current, Infinity));
      if (event.persisted) setChecking(true);
    };
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted || !visible.current) return;
      setChecking(true);
      void cache.check(controller.signal).then(book => {
        setAvailability(book.searchAvailability);
        setChecking(false);
      }).catch(() => {
        if (!controller.signal.aborted) unavailable();
      });
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", check);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", check);
      controller.abort();
      visible.current = null;
      cache.clear();
    };
  }, [cache, commit, unavailable]);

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
      if (sectionId && !validPosition({ sectionId, offset })) {
        throw new Error("Некорректная позиция в книге.");
      }
      const store = book.role === "reader" ? new ReadingPlaceStore(book.readerId, bookId, groupId,
        () => setWarning("Браузер запретил сохранение места чтения.")) : null;
      place.current = store;
      const saved = store?.find() ?? (!groupId && validPosition(state?.position) ? state.position : null);
      const start = { sectionId: book.firstSectionId, offset: 0 };
      readerId.current = book.readerId;
      setAvailability(book.searchAvailability);
      async function fromCatalog(resultId: string): Promise<Incoming> {
        const params = new URLSearchParams({ resultId, source: "catalog", branch: "semantic" });
        if (groupId) params.set("groupId", groupId);
        const response = await fetch(api + "/search?" + params, { signal });
        if (!response.ok) throw new Error(response.status === 409
          ? "Фрагмент устарел. Повторите поиск в каталоге." : "Фрагмент больше недоступен.");
        const { hit, query } = await response.json();
        if (hit.bookId !== bookId) throw new Error("Фрагмент относится к другой книге.");
        return { hit, query, resultId };
      }
      const resume = tabState<Resume>("dl.reader.resume");
      const historyReturn = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)?.type === "back_forward";
      const token = entry.get("resume") ?? (historyReturn && history.state?.readerResume);
      const from = tabState<Catalog>("dl.reader.catalog");
      if (from?.readerId === book.readerId && from?.bookId === bookId && from?.token === entry.get("from")) {
        setCatalog(from);
      }
      if (resume && token === resume.token && resume.readerId === book.readerId && resume.bookId === bookId &&
          resume.groupId === groupId && validPosition(resume.position)) {
        const { position, panel } = resume;
        let hit = selectedHit(panel);
        if (resume.incoming) {
          const restored = await fromCatalog(resume.incoming.resultId);
          if (signal.aborted) return;
          setIncoming(restored);
          hit ??= restored.hit;
        }
        setCatalog(resume.catalog);
        setInitialSize(resume.font);
        session.current = { visible: position, confirmed: saved, recent: [], preview: resume.preview };
        setTarget({ ...position, reason: "resume", time: performance.now(),
          hit: hit?.position.sectionId === position.sectionId ? hit : undefined });
        setPanel(panel);
        return;
      }
      if (entry.get("source") === "catalog") {
        const result = await fromCatalog(entry.get("resultId") ?? "");
        if (signal.aborted) return;
        const { hit } = result;
        if (hit.position.sectionId !== sectionId || hit.position.offset !== offset) {
          throw new Error("Адрес фрагмента изменился. Повторите поиск в каталоге.");
        }
        setIncoming(result);
        setPanel({ ...emptyPanel, value: result.query });
        commit({ visible: saved ?? hit.position, confirmed: saved, recent: [], preview: true });
        setTarget({ ...hit.position, reason: "jump", time: performance.now(), hit });
        return;
      }
      const address = sectionId ? { sectionId, offset } : entry.get("entry") === "continue" && saved ? saved : start;
      if (sectionId) {
        commit({ visible: saved ?? address, confirmed: saved, recent: [], preview: true });
      }
      setTarget({ ...address, reason: sectionId ? "jump" : "open", time: performance.now() });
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
  }, [api, bookId, cache, commit, entry, groupId, initialAttempt, unavailable]);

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
      if (!destination.hit && current?.id === destination.sectionId) return current;
      try {
        return await cache.section(destination.sectionId, destination.hit?.version);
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
        if (target.hit || visible.current !== section) setVerified(target.hit);
        visible.current = section;
        setDisplayed({
          section,
          target,
          offset: valid ? offset : 0,
          warning: valid ? undefined : "Сохранённое место недоступно. Раздел открыт с начала.",
        });
        failedTarget.current = null;
        setLoading(false);
      })
      .catch((cause: Error) => {
        if (!signal.aborted) {
          if (cause instanceof BookUnavailable) return unavailable();
          if (target.hit) {
            setVerified(undefined);
            setPanel(current => ({ ...current, active: undefined, meaningActive: undefined }));
          }
          // If the previous result is stale the user can still reopen the book.
          failedTarget.current = target.reason === "resume" && target.hit ? { ...target, hit: undefined } : target;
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
    if (!displayed || !reading || opening.current) return;
    openId.current ||= crypto.randomUUID();
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": reading.csrfToken };
    opening.current = fetch(`${api}/open`, {
      method: "POST", headers, body: JSON.stringify({ openId: openId.current }),
    }).then(response => {
      if (!response.ok) throw new Error("Could not record opening");
    }).catch(() => {
      opening.current = null;
      setWarning("Не удалось учесть открытие книги.");
    });
  }, [api, displayed, reading]);

  const recordPage = useCallback((start: number, end: number) => {
    if (!displayed) return;
    const position = { sectionId: displayed.section.id, offset: start };
    const previous = session.current;
    if (lastDisplay.current === displayed) {
      // Reflow changes the page boundary, never the saved address or the burst counter.
      if (previous && previous.visible.offset !== start) {
        session.current = { ...previous, visible: position };
        setProgress(session.current);
      }
      return;
    }
    lastDisplay.current = displayed;
    const { reason, time } = displayed.target;
    if (reason === "open" || !previous) {
      commit({ visible: position, confirmed: { ...position, offset: displayed.offset }, recent: [], preview: false });
    } else if (reason === "resume") {
      commit({ ...previous, visible: position });
    } else {
      commit(acceptTurn(previous, position, reason, time, end));
    }
  }, [commit, displayed]);

  useEffect(() => {
    const first = progress?.recent[0];
    if (!first || loading) return;
    const timer = setTimeout(() => {
      if (session.current === progress) commit(settle(progress, performance.now()));
    }, first.time + burstWindow + 1 - performance.now());
    return () => clearTimeout(timer);
  }, [progress, loading, commit]);

  const origin = progress?.preview ? progress.confirmed : null;
  useEffect(() => {
    setHint(null);
    if (!origin) return;
    let active = true;
    void cache.section(origin.sectionId).then(source => {
      if (active) setHint(describe(source, origin.offset));
    }).catch(() => {});
    return () => { active = false; };
  }, [cache, origin]);

  useEffect(() => {
    const form = document.getElementById("reader-catalog") as HTMLFormElement | null;
    if (!form) return;
    const field = form.elements.namedItem("q") as HTMLInputElement;
    field.value = catalog ? new URL(catalog.url, location.origin).searchParams.get("q") ?? "" : "";
  }, [catalog]);

  // A return from a new catalog search is distinct from a normal "continue" link.
  useEffect(() => {
    const form = document.getElementById("reader-catalog");
    if (!form || !displayed) return;
    function remember() {
      const current = session.current;
      if (!current || !displayed) return;
      const token = crypto.randomUUID();
      const selected = selectedHit(panel);
      const position = selected && displayed.target.hit === selected ? selected.position : current.visible;
      const snapshot: Resume = {
        token, readerId: readerId.current, bookId, groupId, position, panel, incoming, preview: current.preview, catalog,
        font: Number(document.querySelector<HTMLSelectElement>("#reader-font select")?.value ?? 1.15),
      };
      try {
        sessionStorage.setItem("dl.reader.resume", JSON.stringify(snapshot));
        history.replaceState({ ...history.state, readerResume: token }, "");
      } catch {
        setWarning("Браузер не смог сохранить поиск в этой вкладке.");
      }
    }
    form.addEventListener("submit", remember);
    return () => form.removeEventListener("submit", remember);
  }, [bookId, groupId, displayed, panel, catalog, incoming]);

  async function checkSearch(signal: AbortSignal) {
    try { setAvailability((await cache.check(signal)).searchAvailability); }
    catch (cause) {
      if (!signal.aborted && cause instanceof BookUnavailable) unavailable();
      throw cause;
    }
  }

  function updatePanel(next: Panel) {
    if (!next.open || !next.page) {
      // Changing the query also invalidates a pending jump to a previous result.
      if (target?.hit && loading) {
        activeRequest.current?.abort();
        setTarget(null);
        setLoading(false);
      }
      if (failedTarget.current?.hit) {
        failedTarget.current = null;
        setError("");
      }
    }
    setPanel(next);
  }

  function navigate(sectionId: string | null, reason: Turn, offset: Destination["offset"] = 0, hit?: PassageHit) {
    if (!sectionId) return;
    activeRequest.current?.abort();
    setLoading(true);
    if (hit) setVerified(undefined);
    setTarget({ sectionId, offset, reason, time: performance.now(), hit });
  }

  function retry() {
    const failed = failedTarget.current;
    if (!failed) return retryInitial(attempt => attempt + 1);
    if (failed.hit) {
      const semantic = failed.hit.match === "semantic";
      const index = (semantic ? panel.meaning : panel.page)?.hits.indexOf(failed.hit) ?? -1;
      if (index >= 0) setPanel(semantic
        ? { ...panel, meaningActive: (panel.meaningStart ?? 0) + index }
        : { ...panel, active: panel.start + index });
    }
    setTarget({ ...failed, time: performance.now() });
  }

  const selected = selectedHit(panel);
  const back = catalog && new URL(catalog.url, location.origin);
  if (back && catalog) back.hash = "return-" + catalog.token;

  return (
    <div className="reader-layout" hidden={checking}>
      <main className="reader-main">
        <nav className="reader-back" aria-label="Навигация по книге">
          {back?.origin === location.origin && back.pathname === "/"
            ? <a href={back.href}>← К результатам</a> : <a href={`/books/${bookId}`}>← К карточке книги</a>}
        </nav>
        <h1 className="reader-title">{title}</h1>
        {error && <div role="alert"><p>{error}</p><button type="button" onClick={retry}>Повторить</button></div>}
        {loading && <p data-loading role="status">Загружаем раздел…</p>}
        {(displayed?.warning || warning) && <p role="status">{displayed?.warning || warning}</p>}
        {displayed && <>
          {incoming && <div className="catalog-passage">
            <button type="button" onClick={() => navigate(incoming.hit.position.sectionId, "jump",
              incoming.hit.position.offset, incoming.hit)}>Фрагмент по запросу «{incoming.query}»</button>
            <button type="button" aria-label="Снять выделение" onClick={() => setIncoming(undefined)}>×</button>
          </div>}
          <ReaderViewport section={displayed.section} offset={displayed.offset} content={body}
            initialSize={initialSize} selection={(panel.open && selected === verified) || verified === incoming?.hit ? verified : undefined}
            onVisible={recordPage}
            onTurn={(offset, direction) => navigate(displayed.section.id, direction, offset)}
            onBoundary={direction => direction === "previous"
              ? navigate(displayed.section.previousSectionId, "previous", "end") : navigate(displayed.section.nextSectionId, "next")} />
          {progress?.preview && <nav data-preview aria-label="Место чтения">
            {origin && <span className="place-return">
              <button type="button" aria-describedby="place-hint" disabled={loading}
                onClick={() => navigate(origin.sectionId, "return", origin.offset)}>Вернуться к месту чтения</button>
              <span id="place-hint" role="tooltip">
                <strong>{hint?.title ?? "Место чтения"}</strong>{hint?.excerpt}
              </span>
            </span>}
            <button type="button" disabled={loading} onClick={() =>
              commit(acceptTurn(progress, progress.visible, "adopt", performance.now()))}>Читать отсюда</button>
          </nav>}
          {canBookmark && !loading && <BookmarkControls key={displayed.section.id} api={api}
            section={displayed.section} offset={progress?.visible.offset ?? displayed.offset} groupId={groupId} content={body} />}
          <nav className="reader-actions" aria-label="Соседние разделы">
            <button type="button" disabled={!displayed.section.previousSectionId}
              onClick={() => navigate(displayed.section.previousSectionId, "previous")}>Предыдущий раздел</button>
            <button type="button" disabled={!displayed.section.nextSectionId}
              onClick={() => navigate(displayed.section.nextSectionId, "next")}>Следующий раздел</button>
          </nav>
        </>}
      </main>
      {displayed && !checking && <FragmentSearch key={readerId.current} readerId={readerId.current}
        availability={availability} incoming={incoming} api={api} groupId={groupId} panel={panel} update={updatePanel}
        check={checkSearch} choose={hit => navigate(hit.position.sectionId, "jump", hit.position.offset, hit)} />}
    </div>
  );
}
