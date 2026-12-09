// Browser regression: bundle this file with esbuild --bundle --jsx=automatic
// and load the script from a page on localhost. The final output is PASS or FAIL.
import { createRoot } from "react-dom/client";
import { Reader } from "./Reader.js";
import { ContentCache } from "./content-cache.js";

function assert(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

async function until(test: () => boolean, reason: string) {
  const deadline = performance.now() + 4000;
  while (!test()) {
    if (performance.now() > deadline) throw new Error(reason);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function checkNavigation() {
  const realFetch = window.fetch;
  const reads = new Map<string, number>();
  const saves: { sectionId: string; offset: number; sequence: number }[] = [];
  let opens = 0;
  let imageReads = 0;
  let available = true;
  let broken = true;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const api = "/api/books/7";
  window.fetch = async (input, options) => {
    const url = String(input).replace(api, "");
    if (url === "/content") return available
      ? Response.json({ role: "reader", firstSectionId: "1" }) : new Response(null, { status: 404 });
    if (url === "/open") opens++;
    else if (url === "/position" && options?.method === "PUT") saves.push(JSON.parse(String(options.body)));
    else if (url === "/position") return Response.json({ position: null, csrfToken: "test" });
    else if (url === "/images/cover.png") {
      imageReads++;
      return new Response(Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c8AAAAASUVORK5CYII="), c => c.charCodeAt(0)),
        { headers: { "content-type": "image/png" } });
    } else if (url.startsWith("/sections/")) {
      const id = url.slice("/sections/".length);
      reads.set(id, (reads.get(id) ?? 0) + 1);
      if (id === "3") await slow;
      if (id === "4" && broken) return new Response(null, { status: 503 });
      const text = id === "1" ? "Раздел 1. ".repeat(1200).trim() : "Раздел " + id;
      return Response.json({ id, title: "Раздел " + id, plainText: text,
        safeHtml: `<p>${text}</p><img src="${api}/images/cover.png">`,
        previousSectionId: +id > 1 ? String(+id - 1) : null, nextSectionId: String(+id + 1) });
    } else throw new Error("Unexpected request " + url);
    return new Response(null, { status: 204 });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = (name: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent === name);
    assert(!!button && !button.disabled, "Missing control: " + name);
    button.click();
  };
  const shown = () => host.querySelector("article")?.getAttribute("aria-label");
  const saved = (count: number, sectionId: string) => until(() =>
    saves.length === count && saves.at(-1)?.sectionId === sectionId &&
    shown() === "Раздел " + sectionId, "Expected display and save " + sectionId);
  try {
    root.render(<Reader bookId="7" title="Проверка" />);
    await saved(1, "1");
    await until(() => reads.has("2"), "Missing neighbour prefetch");
    click("Следующий раздел");
    await saved(2, "2");
    await until(() => reads.has("3"), "Missing second neighbour prefetch");
    assert(reads.get("2") === 1 && imageReads === 1, "Neighbour and image must be reused");
    click("Вперёд");
    await until(() => !!host.querySelector('[role="status"]'), "Expected pending navigation");
    click("Назад");
    await saved(3, "1");
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert(shown() === "Раздел 1" && saves.length === 3 && saves[2].offset > 0 &&
      saves[2].offset < host.querySelector("article")!.textContent!.length,
      "Late navigation replaced the return to the last page");
    click("Вперёд");
    await saved(4, "2");
    click("Вперёд");
    await saved(5, "3");
    click("Вперёд");
    await until(() => !!host.querySelector('[role="alert"]'), "Expected retryable error");
    assert(shown() === "Раздел 3" && Number(saves.length) === 5, "Failed load committed a page");
    broken = false;
    click("Повторить");
    await saved(6, "4");
    assert(opens === 1 && saves.every((place, i) => place.sequence === i + 1), "Incorrect writes");
    available = false;
    click("Назад");
    await until(() => !host.querySelector("article"), "Confirmed deletion must discard the book");
    assert(Number(saves.length) === 6, "Deletion wrote a position");
    available = true;
    const before = reads.get("1")!;
    click("Повторить");
    await saved(7, "1");
    assert(reads.get("1") === before + 1 && Number(imageReads) === 2, "Stale cache survived deletion");
    click("Вперёд");
    await saved(8, "1");
    assert(saves[7].offset > 0 && reads.get("1") === before + 1, "Local page turn reloaded the section");

    const cache = new ContentCache(api, "");
    for (let i = 1; i <= 5; i++) await cache.section(String(i));
    await cache.section("1"); // touch the oldest entry
    await cache.section("6");
    const evicted = reads.get("2")!;
    await cache.section("2");
    assert(reads.get("2") === evicted + 1, "Section LRU did not evict the oldest entry");
    cache.clear();
  } finally {
    release();
    root.unmount();
    window.fetch = realFetch;
  }
}

checkNavigation().then(
  () => { document.body.textContent = "PASS: navigation, prefetch, retry, race, deletion and eviction"; },
  error => { document.body.textContent = "FAIL: " + error; throw error; },
);
