import type { ContentPosition as Position } from "../../src/contracts/book.js";

export type Turn = "next" | "previous" | "jump" | "return" | "adopt";
export type Session = {
  visible: Position;
  confirmed: Position | null;
  recent: { before: Position; after: Position; time: number }[];
  preview: boolean;
};

export const burstWindow = 1500;

export function settle(session: Session, time: number): Session {
  if (!session.recent.length) return session;
  const recent = session.recent.filter(turn => time - turn.time <= burstWindow);
  return { ...session, recent, confirmed: recent[0]?.before ?? session.recent.at(-1)!.after };
}

export function acceptTurn(
  session: Session, visible: Position, reason: Turn, time: number, end = visible.offset + 1,
): Session {
  if (reason === "adopt") return { visible, confirmed: visible, preview: false, recent: [] };
  // A reflow can move the page boundary without moving the reader's anchor.
  const confirmed = session.recent.at(-1)?.after ?? session.confirmed;
  if (reason === "next" && !session.preview) {
    const { recent } = settle(session, time);
    const turns = [...recent, { before: confirmed ?? session.visible, after: visible, time }];
    const preview = turns.length >= 3;
    return { visible, confirmed: turns[0].before, preview, recent: preview ? [] : turns };
  }
  const returned = confirmed && confirmed.sectionId === visible.sectionId &&
    visible.offset <= confirmed.offset && confirmed.offset < end;
  return { visible, confirmed, preview: reason !== "return" && !returned, recent: [] };
}
