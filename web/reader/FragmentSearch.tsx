import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Availability, PassageHit, PassagePage, ResultMeta } from "../../src/contracts/search.js";
import "./search.css";

export type Panel = {
  open: boolean;
  value: string;
  page?: PassagePage;
  start: number;
  active?: number;
  meaning?: PassagePage;
  meaningStart?: number;
  meaningActive?: number;
};

type Props = {
  api: string;
  groupId: string | null;
  panel: Panel;
  availability: Availability;
  readerId: string;
  incoming?: { query: string; hit: PassageHit };
  update: (next: Panel) => void;
  choose: (hit: PassageHit) => void;
  check: (signal: AbortSignal) => Promise<void>;
};

const size = 30;
const semanticSize = 10;

const preferences = new Map<string, boolean>();

export function selectedHit(panel: Panel) {
  if (panel.meaningActive !== undefined) return panel.meaning?.hits[panel.meaningActive - (panel.meaningStart ?? 0)];
  return panel.active === undefined ? undefined : panel.page?.hits[panel.active - panel.start];
}

export function FragmentSearch({ api, groupId, panel, update, choose, check, readerId, availability, incoming }: Props) {
  const key = "dl.reader.ai.v1:" + readerId;
  const [ai, setAI] = useState(() => {
    if (preferences.has(key)) return preferences.get(key)!;
    try { return localStorage.getItem(key) === "true"; }
    catch { return preferences.get(key) ?? false; }
  });
  const ready = availability === "ready";
  const hint = availability === "pending" ? "Книга добавлена недавно. Поиск с ИИ станет доступен после обработки."
    : availability === "no_text" ? "В книге нет текста для поиска." : "Поиск с ИИ временно недоступен.";
  const { meaning, meaningStart = 0, meaningActive } = panel;
  const current = useRef(panel);
  current.current = panel;
  function patch(changes: Partial<Panel>) {
    current.current = { ...current.current, ...changes };
    update(current.current);
  }
  const semantic = useRef<AbortController | null>(null);
  const [note, setNote] = useState("");
  const enabled = useRef(ai);
  function toggleAI() {
    if (!ready) return;
    enabled.current = !ai;
    setAI(!ai);
    preferences.set(key, !ai);
    try { localStorage.setItem(key, String(!ai)); } catch {}
    if (ai) {
      semantic.current?.abort();
      setNote("");
      patch({ meaning: undefined, meaningActive: undefined, meaningStart: 0 });
    }
  }
  const { open, value, page, start, active } = panel;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const request = useRef<AbortController | null>(null);
  const latest = useRef(0);

  function cancel() {
    latest.current++;
    request.current?.abort();
    semantic.current?.abort();
    setNote("");
  }

  useEffect(() => cancel, [api, groupId]);
  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        toggle.current?.click();
      }
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);
  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active, page]);

  function change(text: string) {
    cancel();
    setError("");
    setLoading(false);
    update({ open, value: text, start: 0 });
  }

  async function byMeaning(exact: PassagePage, start = 0, resultId?: string, expanded = false) {
    semantic.current?.abort();
    semantic.current = new AbortController();
    const { signal } = semantic.current;
    const params = new URLSearchParams({ q: value.trim(), branch: "semantic", page: String(start / semanticSize + 1), size: String(semanticSize) });
    if (groupId) params.set("groupId", groupId);
    if (resultId) params.set("resultId", resultId);
    if (expanded) params.set("expanded", "1");
    if (exact.revision) params.set("revision", exact.revision);
    setNote("Ищем по смыслу…");
    try {
      const response = await fetch(api + "/search?" + params, { signal });
      if (signal.aborted) return;
      if (response.status === 409) return setNote("Книга обновилась. Повторите поиск.");
      if (!response.ok) throw new Error();
      const result: PassagePage & ResultMeta = await response.json();
      if (signal.aborted) return;
      if (result.status === "indexing") return setNote("Книга ещё обрабатывается. Попробуйте позже.");
      if (result.status === "unavailable") {
        const cause = { timeout: "Время ожидания истекло.", overloaded: "Сервис занят.",
          offline: "Сервис недоступен.", failed: "Не удалось получить ответ." };
        return setNote(cause[result.reason ?? "failed"] + " Повторите поиск.");
      }
      patch({ meaning: result, meaningStart: start, meaningActive: undefined });
      setNote(result.total ? "" : "Фрагментов по смыслу не найдено.");
    } catch {
      if (!signal.aborted) setNote("Поиск с ИИ недоступен. Повторите поиск.");
    }
  }

  async function search(index?: number) {
    const includeAI = ai && ready;
    if (index === undefined) cancel();
    else request.current?.abort();
    if (!value.trim()) {
      input.current?.focus();
      return;
    }
    const serial = ++latest.current;
    request.current = new AbortController();
    const { signal } = request.current;
    const number = Math.floor((index ?? 0) / size);
    const params = new URLSearchParams({ q: value.trim(), branch: "lexical", page: String(number + 1), size: String(size) });
    if (groupId) params.set("groupId", groupId);
    setError("");
    setLoading(true);
    if (index === undefined) update({ open, value, start: 0 });
    try {
      await check(signal);
      if (signal.aborted) return;
      const response = await fetch(api + "/search?" + params, { signal });
      if (!response.ok) throw new Error();
      const result: PassagePage = await response.json();
      if (signal.aborted || serial !== latest.current) return;
      const start = number * size;
      const hit = index === undefined ? undefined : result.hits[index - start];
      patch({ start, page: result, active: hit ? index : undefined, meaningActive: undefined });
      if (index === undefined && includeAI && enabled.current) void byMeaning(result);
      if (hit) choose(hit);
    } catch {
      if (!signal.aborted && serial === latest.current) setError("Поиск по тексту недоступен. Попробуйте ещё раз.");
    } finally {
      if (!signal.aborted && serial === latest.current) setLoading(false);
    }
  }

  function go(index: number) {
    const hit = page?.hits[index - start];
    if (!hit) return void search(index);
    patch({ active: index, meaningActive: undefined });
    choose(hit);
  }

  function togglePanel() {
    cancel();
    setLoading(false);
    update({ ...panel, open: !open });
    if (open) toggle.current?.focus();
  }

  const slot = document.getElementById("reader-search-actions");
  const button = <button ref={toggle} type="button" className="fragment-toggle"
    aria-label="Поиск в книге" title="Поиск в книге" aria-expanded={open}
    aria-controls={open ? "fragment-panel" : undefined} onClick={togglePanel}>
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 6C8 4 5 4 2 4v14q5 0 9 2V6q4-2 9-2v5M11 20l2-1"/>
      <circle cx="17" cy="14" r="3.8"/><path d="m20 17 3 3"/>
    </svg>
  </button>;

  return <>
    {slot ? createPortal(button, slot) : button}
    {open && <aside id="fragment-panel" className="fragment-panel" aria-labelledby="fragment-title">
      <div className="fragment-heading">
        <h2 id="fragment-title">Поиск в книге</h2>
        <button type="button" aria-label="Закрыть поиск" onClick={togglePanel}>×</button>
      </div>
      {incoming && <button className="incoming-hit" type="button" onClick={() => choose(incoming.hit)}>
        Найдено в каталоге · {incoming.hit.chapter}
      </button>}
      <form role="search" aria-label="Поиск цитаты" onSubmit={event => {
        event.preventDefault();
        void search();
      }}>
        <input ref={input} name="passage" type="text" autoComplete="off" placeholder="Слово или фраза…"
          aria-label="Слово или фраза" value={value} onChange={event => change(event.target.value)} />
        <button type="submit">Найти</button>
      </form>
      <div className="ai-control">
        <button type="button" role="switch" aria-checked={ai && ready} aria-disabled={!ready}
          aria-describedby={ready ? undefined : "ai-hint"} onClick={toggleAI}>
          <span aria-hidden="true" /> Поиск с ИИ
        </button>
        {!ready && <span id="ai-hint" role="tooltip">{hint}</span>}
      </div>
      <div className="fragment-tools">
        <span role="status">{loading ? "Ищем в тексте…" : error || (page ? !page.total ? "Совпадений нет" :
          active === undefined ? "Совпадений — " + page.total : (active + 1) + " из " + page.total : "Введите цитату и нажмите Enter")}</span>
        {!!page?.total && <>
          <button type="button" aria-label="Предыдущее совпадение" disabled={loading || !active}
            onClick={() => go((active ?? 0) - 1)}>↑</button>
          <button type="button" aria-label="Следующее совпадение" disabled={loading || (active ?? -1) + 1 >= page.total}
            onClick={() => go((active ?? -1) + 1)}>↓</button>
        </>}
      </div>
      {!!page?.total && <ol ref={list} start={start + 1}>
        {page.hits.map((hit, i) => <li key={start + i}>
          <button type="button" data-hit aria-current={active === start + i} disabled={loading}
            onClick={() => go(start + i)}>
            <span>{start + i + 1}. {hit.chapter}</span>{hit.snippet}
          </button>
        </li>)}
      </ol>}
      {page && (page.total > size || start > 0) && <nav aria-label="Страницы совпадений">
        <button type="button" disabled={!start || loading} onClick={() => go(start - 1)}>Назад</button>
        <span>{start / size + 1} из {Math.ceil(page.total / size)}</span>
        <button type="button" disabled={start + size >= page.total || loading} onClick={() => go(start + size)}>Далее</button>
      </nav>}
      {page && ready && !ai && <p className="ai-note">Не нашли нужное место? Включите поиск с ИИ и нажмите «Найти».</p>}
      <div role="status" className="ai-note">{note}</div>
      {ai && ready && !!meaning?.total && <>
        <h3>{meaning.expanded ? "Расширенный список по смыслу" : "Ближайшие по смыслу"} · {meaning.total}</h3>
        {meaning.expanded && <p className="ai-note">От ближайших к менее похожим. Это фрагменты текста, не точные совпадения.</p>}
        <ol start={meaningStart + 1}>
          {meaning.hits.map((hit, i) => <li key={meaningStart + i}>
            <button type="button" data-hit="semantic" aria-current={meaningActive === meaningStart + i}
              onClick={() => { patch({ active: undefined, meaningActive: meaningStart + i }); choose(hit); }}>
              <span>{meaningStart + i + 1}. {hit.chapter}</span>{hit.snippet}
            </button>
          </li>)}
        </ol>
        {page && !meaning.expanded && (meaning.available ?? 0) > meaning.total &&
          <button type="button" onClick={() => void byMeaning(page, meaning.total >= semanticSize ? semanticSize : 0, meaning.resultId, true)}>
            Показать больше фрагментов
          </button>}
        {page && meaning.total > semanticSize && <nav aria-label="Страницы по смыслу">
          <button type="button" disabled={!meaningStart} onClick={() => void byMeaning(page, meaningStart-semanticSize, meaning.resultId, true)}>Назад</button>
          <span>{meaningStart / semanticSize + 1} из {Math.ceil(meaning.total / semanticSize)}</span>
          <button type="button" disabled={meaningStart + semanticSize >= meaning.total}
            onClick={() => void byMeaning(page, meaningStart+semanticSize, meaning.resultId, true)}>Далее</button>
        </nav>}
      </>}
    </aside>}
  </>;
}
