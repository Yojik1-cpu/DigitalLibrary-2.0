import type { ContentPosition } from "../../src/contracts/book.js";

export function validPosition(value: unknown): value is ContentPosition {
  const pos = value as ContentPosition | null;
  return !!pos && typeof pos.sectionId === "string" && /^[1-9]\d{0,18}$/.test(pos.sectionId) &&
    BigInt(pos.sectionId) <= 9223372036854775807n && Number.isSafeInteger(pos.offset) && pos.offset >= 0;
}

export class ReadingPlaceStore {
  private key: string;

  constructor(readerId: string, bookId: string, groupId: string | null, private onError: () => void) {
    this.key = "dl.reader.place.v1:" + JSON.stringify([readerId, bookId, groupId]);
  }

  find(): ContentPosition | null {
    try {
      const raw = localStorage.getItem(this.key);
      if (!raw) return null;
      const place = JSON.parse(raw);
      if (validPosition(place)) return place;
      this.remove();
    } catch (error) {
      if (error instanceof SyntaxError) this.remove();
      else this.onError();
    }
    return null;
  }

  save(place: ContentPosition) {
    try { localStorage.setItem(this.key, JSON.stringify(place)); }
    catch { this.onError(); }
  }

  remove() {
    try { localStorage.removeItem(this.key); }
    catch { this.onError(); }
  }
}
