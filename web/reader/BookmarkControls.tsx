import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ReaderBookmark, ReaderBookmarks } from "../../src/contracts/bookmark.js";
import type { ReaderSection } from "../../src/contracts/book.js";
import { bookmarkPosition } from "./position.js";

const personal = { id: "local", name: "Мои закладки" };

function placementOptions(groups: ReaderBookmarks["groups"], groupId: string | null) {
  const current = groups.find(group => group.id === groupId);
  return current ? [current, personal, ...groups.filter(group => group.id !== current.id)] : [personal, ...groups];
}

type Position = NonNullable<ReturnType<typeof bookmarkPosition>>;
type Props = {
  api: string;
  section: ReaderSection;
  offset: number;
  groupId: string | null;
  content: RefObject<HTMLElement | null>;
};

function BookmarkDialog({ api, sectionId, groupId, position, onClose }: {
  api: string;
  sectionId: string;
  groupId: string | null;
  position: Position | null;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<ReaderBookmarks | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [placements, setPlacements] = useState<string[]>([]);
  const range = position?.endOffset !== undefined;
  // The existing schema requires a name for a stored range. Show the default before saving.
  const [title, setTitle] = useState(range ? "Фрагмент" : "");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [saved, setSaved] = useState(false);
  const endpoint = `${api}/bookmarks`;

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`${endpoint}?sectionId=${encodeURIComponent(sectionId)}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const result: ReaderBookmarks = await response.json();
        if (controller.signal.aborted) return;
        setData(result);
        // Never silently redirect a bookmark to personal if its group was removed.
        setPlacements(!groupId ? [personal.id] : result.groups.some(group => group.id === groupId) ? [groupId] : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Не удалось загрузить закладки раздела.");
      });
    return () => controller.abort();
  }, [attempt, endpoint, groupId, sectionId]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || !position || !placements.length || busy || saved) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": data.csrfToken },
        body: JSON.stringify({
          sectionId, offset: position.offset, placements,
          ...(title.trim() || range ? { title: title.trim() || "Фрагмент", description, endOffset: position.endOffset } : {}),
        }),
      });
      if (!response.ok) throw new Error();
      const bookmark: Pick<ReaderBookmark, "id" | "title"> = await response.json();
      setData({ ...data, bookmarks: [...data.bookmarks, { ...bookmark, offset: position.offset }] });
      setSaved(true);
      setStatus("Закладка сохранена.");
    } catch {
      setError("Не удалось сохранить закладку. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!data || busy) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const response = await fetch(`/api/bookmarks/${encodeURIComponent(id)}`, {
        method: "DELETE", headers: { "X-CSRF-Token": data.csrfToken },
      });
      if (!response.ok) throw new Error();
      setData({ ...data, bookmarks: data.bookmarks.filter(bookmark => bookmark.id !== id) });
      setStatus("Закладка удалена.");
    } catch {
      setError("Не удалось удалить закладку. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog className="reader-bookmark-dialog" ref={dialog} aria-labelledby="reader-bookmark-title"
      onClose={onClose} onCancel={event => { if (busy) event.preventDefault(); }}>
      <div className="reader-bookmark-heading">
        <h2 id="reader-bookmark-title">Закладки</h2>
        <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>Закрыть</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      {!data && (error ? <button type="button" onClick={() => { setError(""); setAttempt(attempt + 1); }}>
        Повторить
      </button> : <p role="status">Загружаем закладки…</p>)}
      {data && <>
        {!position && <p>Не удалось найти выделение в тексте. Выделите фрагмент ещё раз.</p>}
        {position && !saved && <form onSubmit={save}>
          <label>Название <input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} /></label>
          {range && !title.trim() && <p>Выделение сохранится с названием «Фрагмент».</p>}
          <label>Описание
            <textarea value={description} maxLength={2000} disabled={!title.trim()}
              onChange={event => setDescription(event.target.value)} />
          </label>
          <fieldset disabled={busy}>
            <legend>Куда сохранить</legend>
            {groupId && !data.groups.some(group => group.id === groupId) &&
              <p role="status">Исходная группа больше недоступна. Выберите, куда сохранить закладку.</p>}
            {placementOptions(data.groups, groupId).map(({ id, name }) => (
              <label key={id}><input type="checkbox" value={id} checked={placements.includes(id)}
                onChange={event => {
                  const checked = event.target.checked;
                  setPlacements(current => checked ? [...current, id] : current.filter(value => value !== id));
                }} /> {name}</label>
            ))}
          </fieldset>
          <button type="submit" disabled={busy || !placements.length}>Сохранить закладку</button>
        </form>}
        <h3>В этом разделе</h3>
        {data.bookmarks.length === 0 ? <p>В этом разделе пока нет закладок.</p> : <ul>
          {data.bookmarks.map(bookmark => {
            const name = bookmark.title ?? "Закладка без названия";
            return <li key={bookmark.id}><span>{name}</span>
              <button type="button" disabled={busy} aria-label={`Удалить: ${name}`}
                onClick={() => void remove(bookmark.id)}>Удалить</button>
            </li>;
          })}
        </ul>}
      </>}
    </dialog>
  );
}

export function BookmarkControls({ api, section, offset, groupId, content }: Props) {
  const [opened, setOpened] = useState<{ position: Position | null } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const slot = document.getElementById("reader-bookmark-actions");
  if (!slot) return null;

  return createPortal(<>
    <button ref={opener} type="button" className="reader-bookmark-trigger"
      aria-label="Добавить закладку" title="Добавить закладку" aria-haspopup="dialog" onMouseDown={event => {
      const anchor = document.getSelection()?.anchorNode;
      if (anchor && content.current?.contains(anchor)) event.preventDefault();
    }} onClick={() => {
      if (content.current) setOpened({ position: bookmarkPosition(content.current, section.plainText, offset) });
    }} />
    {opened && <BookmarkDialog api={api} sectionId={section.id} groupId={groupId}
      position={opened.position} onClose={() => {
        setOpened(null);
        opener.current?.focus();
      }} />}
  </>, slot);
}
