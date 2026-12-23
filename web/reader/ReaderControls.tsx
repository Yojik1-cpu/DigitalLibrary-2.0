import { useEffect, useRef, useState, type ReactNode } from "react";

type Direction = "previous" | "next";
type Props = {
  page: number;
  count: number;
  previous: boolean;
  next: boolean;
  onStep: (direction: Direction) => void;
  onJump: (page: number) => void;
  size: number;
  onSize: (size: number) => void;
  beforeSize?: () => void;
  onHide?: () => void;
  preview?: ReactNode;
};

const arrows = {
  "В начало раздела": "m12 6-6 6 6 6m6-12-6 6 6 6",
  "Назад": "m15 5-7 7 7 7",
  "Вперёд": "m9 5 7 7-7 7",
  "В конец раздела": "m6 6 6 6-6 6m6-12 6 6-6 6",
};

function Arrow({ label, disabled, turn }: { label: keyof typeof arrows; disabled: boolean; turn: () => void }) {
  return <button type="button" aria-label={label} title={label} disabled={disabled} onClick={turn}>
    <svg aria-hidden="true" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={arrows[label]} /></svg>
  </button>;
}

function PageNumber({ page, count, onJump }: Pick<Props, "page" | "count" | "onJump">) {
  const [editing, setEditing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) {
      field.current?.focus();
      field.current?.select();
    }
  }, [editing]);
  function close() {
    setEditing(false);
    trigger.current?.focus();
  }
  return <div className="reader-number" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setEditing(false);
  }}>
    <button ref={trigger} type="button" aria-label="Перейти к странице" title="Перейти к странице"
      aria-expanded={editing} aria-describedby="reader-page-number" onClick={() => setEditing(!editing)}>
      <span id="reader-page-number" aria-live="polite" aria-atomic="true">
        <span className="reader-sr">Страница </span><b>{page}</b> из {count}
      </span>
    </button>
    {editing && <form className="reader-popover" onSubmit={event => {
      event.preventDefault();
      onJump(field.current!.valueAsNumber);
      close();
    }} onKeyDown={event => { if (event.key === "Escape") close(); }}>
      <label htmlFor="reader-page-input">Страница от 1 до {count}</label>
      <input id="reader-page-input" name="page" type="number" inputMode="numeric" autoComplete="off"
        required min={1} max={count} defaultValue={page} ref={field} />
      <button type="submit">Перейти</button>
    </form>}
  </div>;
}

const sizes = [["Мелкий", 1], ["Обычный", 1.15], ["Крупный", 1.5]] as const;

function FontSize({ size, onSize, beforeSize }: Pick<Props, "size" | "onSize" | "beforeSize">) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    button.current?.focus();
  }
  return <div className="reader-font" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => { if (event.key === "Escape") close(); }}>
    <button type="button" ref={button} onPointerDown={beforeSize} aria-label="Размер шрифта" title="Размер шрифта"
      aria-expanded={open} onClick={() => setOpen(!open)}>Aa</button>
    {open && <div className="reader-popover" role="group" aria-label="Размер шрифта">
      {sizes.map(([label, value]) => <button key={label} type="button" aria-label={label} aria-pressed={value === size}
        onClick={() => { onSize(value); close(); }}>
        <span aria-hidden="true" style={{ fontSize: value + "rem" }}>А</span>{label}
      </button>)}
    </div>}
  </div>;
}

function isPageKey(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.isComposing && !event.altKey && !event.ctrlKey &&
    !event.metaKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight");
}

function usePageKeys(onStep: Props["onStep"]) {
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (!isPageKey(event)) return;
      if (event.target instanceof Element && event.target.closest(
        "input, textarea, select, [contenteditable], dialog, .fragment-panel, .reader-popover")) return;
      if (!window.getSelection()?.isCollapsed) return;
      event.preventDefault();
      onStep(event.key === "ArrowLeft" ? "previous" : "next");
    }
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [onStep]);
}

export function ReaderControls({ page, count, previous, next, onStep, onJump, size, onSize, beforeSize, onHide, preview }: Props) {
  const [draft, setDraft] = useState<number>();
  const shown = Math.min(draft ?? page, count);
  usePageKeys(onStep);
  return <nav aria-label="Страницы раздела" className="reader-actions">
    {preview}
    {count > 0 && <input className="reader-track" type="range" min={1} max={count} value={shown}
      disabled={count === 1} aria-label="Страница раздела" aria-valuetext={shown + " из " + count}
      style={{ backgroundSize: (count > 1 ? 100 * (shown - 1) / (count - 1) : 100) + "% 3px" }}
      onPointerDown={event => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDraft(page);
      }}
      onChange={event => {
        if (draft === undefined) onJump(event.currentTarget.valueAsNumber);
        else setDraft(event.currentTarget.valueAsNumber);
      }}
      onPointerCancel={() => setDraft(undefined)}
      onPointerUp={event => {
        setDraft(undefined);
        onJump(event.currentTarget.valueAsNumber);
      }} />}
    <div className="reader-turns">
      {!!count && <Arrow label="В начало раздела" disabled={page === 1} turn={() => onJump(1)} />}
      <Arrow label="Назад" disabled={!previous} turn={() => onStep("previous")} />
      {!!count && <PageNumber page={shown} count={count} onJump={onJump} />}
      <Arrow label="Вперёд" disabled={!next} turn={() => onStep("next")} />
      {!!count && <Arrow label="В конец раздела" disabled={page === count} turn={() => onJump(count)} />}
    </div>
    <FontSize size={size} onSize={onSize} beforeSize={beforeSize} />
    {onHide && <button className="reader-hide" type="button" aria-label="Скрыть панели" title="Скрыть панели · Esc для возврата" onClick={onHide}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5" />
      </svg>
    </button>}
  </nav>;
}
