import type { ReaderBook, ReaderSection } from "../../src/contracts/book.js";

export class BookUnavailable extends Error {
  constructor() { super("Книга или контекст чтения больше недоступны."); }
}

// Each mounted reader owns one book/context. Text and illustrations have independent LRU limits.
class ResourceCache<T> {
  private items = new Map<string, { value: T; bytes: number }>();
  private pending = new Map<string, Promise<T>>();
  private used = 0;
  private controller = new AbortController();

  constructor(private budget: number, private limit: number) {}

  get(key: string, fetchValue: (signal: AbortSignal) => Promise<{ value: T; bytes: number }>): Promise<T> {
    const hit = this.items.get(key);
    if (hit) {
      this.items.delete(key);
      this.items.set(key, hit);
      return Promise.resolve(hit.value);
    }
    const loading = this.pending.get(key);
    if (loading) return loading;
    const { signal } = this.controller;
    const request = fetchValue(signal).then(item => {
      signal.throwIfAborted();
      if (item.bytes <= this.budget) {
        this.items.set(key, item);
        this.used += item.bytes;
        while (this.used > this.budget || this.items.size > this.limit) {
          const [oldest, evicted] = this.items.entries().next().value!;
          this.items.delete(oldest);
          this.used -= evicted.bytes;
        }
      }
      return item.value;
    }).finally(() => { if (!signal.aborted) this.pending.delete(key); });
    this.pending.set(key, request);
    return request;
  }

  clear() {
    this.controller.abort();
    this.controller = new AbortController();
    this.pending.clear();
    this.items.clear();
    this.used = 0;
  }
}

export class ContentCache {
  private sections = new ResourceCache<ReaderSection>(4 * 1024 * 1024, 5);
  private images = new ResourceCache<string>(8 * 1024 * 1024, 32);
  private versionRequest = new AbortController();
  private readerId?: string;
  private generation = 0;

  constructor(private api: string, private query: string) {}

  async check(signal: AbortSignal): Promise<ReaderBook> {
    const result = await fetch(this.api + "/content" + this.query, { signal, cache: "no-store" });
    if ([401, 403, 404].includes(result.status)) throw new BookUnavailable();
    if (!result.ok) throw new Error("Не удалось проверить доступность книги.");
    const book: ReaderBook = await result.json();
    signal.throwIfAborted();
    if (this.readerId && this.readerId !== book.readerId) throw new BookUnavailable();
    this.readerId = book.readerId;
    return book;
  }

  async section(id: string, version?: string): Promise<ReaderSection> {
    const generation = this.generation;
    const read = async (signal: AbortSignal) => {
      const params = new URLSearchParams(this.query);
      if (version) params.set("version", version);
      const response = await fetch(this.api + "/sections/" + encodeURIComponent(id) +
        (params.size ? "?" + params : ""), { signal });
      if (response.status === 409) throw new Error("Текст изменился. Повторите поиск.");
      if (!response.ok) throw new Error("Не удалось загрузить раздел.");
      const raw = await response.text();
      return { value: JSON.parse(raw) as ReaderSection, bytes: raw.length * 2 };
    };
    // A selected search result must be checked against the current server text, even on a cache hit.
    const source = version ? (await read(this.versionRequest.signal)).value : await this.sections.get(id, read);
    if (!source.safeHtml.includes("<img")) return source;
    // Template contents are inert: parsing the source does not initiate a second image request.
    const template = document.createElement("template");
    template.innerHTML = source.safeHtml;
    for (const img of Array.from(template.content.querySelectorAll<HTMLImageElement>("img[src]"))) {
      if (generation !== this.generation) throw new DOMException("Cache cleared", "AbortError");
      const url = img.getAttribute("src")!;
      if (!url.startsWith(this.api + "/images/")) continue;
      const data = await this.images.get(url, async signal => {
        const response = await fetch(url + this.query, { signal });
        if (response.status === 404) return { value: "", bytes: 0 };
        if (!response.ok) throw new Error("Не удалось загрузить иллюстрацию.");
        const blob = await response.blob();
        const value = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("Не удалось прочитать иллюстрацию."));
          reader.readAsDataURL(blob);
        });
        return { value, bytes: value.length * 2 };
      });
      if (data) img.src = data;
      else img.removeAttribute("src");
    }
    return { ...source, safeHtml: template.innerHTML };
  }

  clear() {
    this.generation++;
    this.versionRequest.abort();
    this.versionRequest = new AbortController();
    this.sections.clear();
    this.images.clear();
  }
}
