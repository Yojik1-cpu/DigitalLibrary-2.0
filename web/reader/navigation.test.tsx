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
  let writes = 0;
  let queries = 0;
  let stale = false;
  let delayed!: () => void;
  let lastSignal: AbortSignal | null | undefined;
  const late = new Promise<void>(resolve => { delayed = resolve; });
  localStorage.removeItem("dl.reader.ai.v1:31");
  let semanticCalls = 0;
  let sendMeaning!: () => void;
  let wait = new Promise<void>(resolve => { sendMeaning = resolve; });
  let readerId = "31";
  const key = (group: string | null = null) => "dl.reader.place.v1:" + JSON.stringify(["31","7",group]);
  const place = (group: string | null = null) => JSON.parse(localStorage.getItem(key(group)) ?? "null");
  const clear = () => { for (const id of [null,"77","78"]) localStorage.removeItem(key(id)); };
  clear();
  let opens = 0;
  let imageReads = 0;
  let available = true;
  let broken = true;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const api = "/api/books/7";
  window.fetch = async (input, options) => {
    const path = new URL(String(input), location.origin);
    const url = path.pathname.replace(api, "");
    if (url === "/content") return available
      ? Response.json({ readerId, searchAvailability: "ready", role: "reader", firstSectionId: "1" }) : new Response(null, { status: 404 });
    if (url === "/search") {
      if (path.searchParams.get("branch") === "semantic") {
        semanticCalls++;
        await wait;
        return Response.json({ total: 1, status: "found", hits: [{ bookId: "7", chapter: "Раздел 3",
          position: { sectionId: "3", offset: 0 }, endOffset: 6, version: "a".repeat(64),
          snippet: "Второй ответ", match: "semantic" }] });
      }
      queries++;
      lastSignal = options?.signal;
      assert(path.searchParams.get("branch") === "lexical", "Unexpected search branch");
      const q = path.searchParams.get("q");
      if (q === "первый") await late;
      if (q === "сбой") return new Response(null, { status: 503 });
      return Response.json({ total: 1, status: "found", hits: [{ bookId: "7", chapter: "Раздел 2",
        position: { sectionId: "2", offset: 0 }, endOffset: 6, version: "a".repeat(64),
        snippet: q === "первый" ? "Устаревший" : "Раздел 2", match: "lexical" }] });
    }
    if (url === "/open") opens++;
    else if (url === "/position" && options?.method === "PUT") writes++;
    else if (url === "/position") return Response.json({ position: null, csrfToken: "test" });
    else if (url === "/images/cover.png") {
      if (location.search.includes("groupId=")) {
        assert(path.searchParams.get("groupId") === new URLSearchParams(location.search).get("groupId"), "Missing image group");
      }
      imageReads++;
      return new Response(Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c8AAAAASUVORK5CYII="), c => c.charCodeAt(0)),
        { headers: { "content-type": "image/png" } });
    } else if (url.startsWith("/sections/")) {
      const id = url.slice("/sections/".length);
      reads.set(id, (reads.get(id) ?? 0) + 1);
      if (path.searchParams.has("version")) {
        assert(path.searchParams.get("version") === "a".repeat(64), "Version missing");
        if (stale) return new Response(null, { status: 409 });
      }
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
  let root = createRoot(host);
  const click = (name: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(b =>
      b.getAttribute("aria-label") === name || b.textContent === name);
    assert(!!button && !button.disabled, "Missing control: " + name);
    button.click();
  };
  const shown = () => host.querySelector("article")?.getAttribute("aria-label");
  const displayed = (id: string) => until(() => shown() === "Раздел " + id &&
    !host.querySelector("[data-loading]"), "Expected section " + id);
  const preview = () => !!host.querySelector("[data-preview]");
  const mount = async (search: string, id: string) => {
    root.unmount();
    history.replaceState(null, "", "/navigation" + search);
    root = createRoot(host);
    root.render(<Reader bookId="7" title="Проверка" />);
    await displayed(id);
  };
  try {
    sessionStorage.setItem("dl.reader.catalog", JSON.stringify({ readerId: "31", bookId: "7", url: "/?q=book", token: "shelf" }));
    history.replaceState(null, "", "/navigation?from=shelf");
    root.render(<Reader bookId="7" title="Проверка" />);
    await displayed("1");
    assert(host.querySelector(".reader-header a")?.getAttribute("href") === "/?q=book#return-shelf",
      "Exit from a search result must restore the catalog search");
    assert(!!host.querySelector("#reader-search-actions button") && !!host.querySelector("#reader-bookmark-actions button"),
      "Reader tools missing");
    const main = host.querySelector("main")!;
    const sheet = host.querySelector<HTMLElement>(".reader-window")!;
    const wide = sheet.clientHeight;
    host.style.width = "390px";
    await until(() => sheet.clientWidth <= 390 && sheet.clientHeight > 200, "Phone text area collapsed");
    host.style.width = "";
    main.click();
    await until(() => !host.querySelector<HTMLElement>(".reader-header")!.offsetHeight &&
      sheet.clientHeight > wide, "Hide controls");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(() => !!host.querySelector<HTMLElement>(".reader-header")!.offsetHeight, "Show controls");
    assert(place()?.sectionId === "1", "First display did not save locally");
    await until(() => reads.has("2"), "Missing neighbour prefetch");
    const number = () => host.querySelector(".reader-actions [aria-live]")?.textContent;
    click("В конец раздела");
    await until(() => preview() && !host.querySelector("[data-loading]"), "Jump should offer return");
    assert(place().offset === 0, "Jump overwrote the reading position");
    click("Вернуться к месту чтения");
    await until(() => !preview() && host.querySelector(".reader-window")!.scrollLeft === 0, "Jump back");
    while (shown() === "Раздел 1") {
      const current = number();
      click("Вперёд");
      await until(() => shown() !== "Раздел 1" || number() !== current, "Forward stalled");
    }
    await displayed("2");
    if (preview()) click("Читать отсюда");
    await until(() => !preview(), "Adopt after fast turning");
    await until(() => reads.has("3"), "Missing second neighbour prefetch");
    assert(reads.get("2") === 1 && imageReads === 1, "Neighbour and image must be reused");
    click("Вперёд");
    await until(() => !!host.querySelector("[data-loading]"), "Expected pending navigation");
    click("Назад");
    await displayed("1");
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert(shown() === "Раздел 1" && preview() && place().sectionId === "2" &&
      host.querySelector(".reader-window")!.scrollLeft > 0, "Late navigation replaced last page or origin");
    click("Вперёд");
    await displayed("2");
    assert(!preview(), "Manual return should end preview");
    click("Вперёд");
    await displayed("3");
    click("Вперёд");
    await until(() => !!host.querySelector('[role="alert"]'), "Expected retryable error");
    assert(shown() === "Раздел 3" && !preview(), "Failed load committed a page");
    broken = false;
    click("Повторить");
    await displayed("4");
    assert(opens === 1 && writes === 0, "Incorrect writes");
    click("Назад");
    await displayed("3");
    assert(place().sectionId === "4", "Lost the page before going back");
    click("Вернуться к месту чтения");
    await displayed("4");
    assert(!preview(), "Return failed");
    available = false;
    click("Назад");
    await until(() => !host.querySelector("article"), "Confirmed deletion must discard the book");
    available = true;
    const before = reads.get("1")!;
    click("Повторить");
    await displayed("1");
    assert(reads.get("1") === before + 1 && Number(imageReads) === 2, "Stale cache survived deletion");
    click("Вперёд");
    await until(() => host.querySelector(".reader-window")!.scrollLeft > 0, "Local turn");
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    assert(place().offset > 0 && reads.get("1") === before + 1, "Local turn lost on exit");
    await mount("?entry=continue&groupId=77","1");
    assert(place("77").offset === 0, "Group inherited personal offset");
    await mount("?groupId=77&sectionId=2&offset=0","2");
    assert(preview() && place("77").sectionId === "1", "Explicit target overwrote group");
    click("Читать отсюда");
    await until(() => place("77").sectionId === "2", "Adoption");
    await mount("?groupId=78&sectionId=3&offset=0","3");
    assert(preview() && !place("78") && !host.querySelector('[aria-label="Вернуться к месту чтения"]'), "Invented a return position");
    await mount("?entry=continue&groupId=77","2");
    assert(place().offset > 0 && !place("78"), "Place isolation");
    readerId = "32";
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    await until(() => !host.querySelector("article"), "User change exposed a cached page");
    readerId = "31";
    await mount("?entry=continue","1");

    const toggle = host.querySelector<HTMLButtonElement>('[aria-label="Поиск в книге"]');
    assert(!!toggle, "Missing search button");
    toggle.click();
    await until(() => !!host.querySelector('input[name="passage"]'), "Panel");
    const field = host.querySelector<HTMLInputElement>('input[name="passage"]')!;
    const type = (value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const ai = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    assert(ai?.getAttribute("aria-checked") === "false", "AI should start off");
    ai.click();
    await until(() => ai.getAttribute("aria-checked") === "true", "Enable AI");
    assert(semanticCalls === 0, "Toggle sent a request");
    type("   ");
    field.form!.requestSubmit();
    type("первый");
    assert(queries === 0 && document.activeElement === field, "Empty input or typing sent a search");
    field.form!.requestSubmit();
    await until(() => queries === 1, "Enter");
    type("Раздел");
    assert(!!lastSignal?.aborted, "Did not abort the old query");
    click("Найти");
    await until(() => queries === 2 && !!host.querySelector("[data-hit]"), "Click");
    delayed();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert(!host.textContent?.includes("Устаревший"), "Late search replaced current results");
    host.querySelector<HTMLButtonElement>("[data-hit]")!.click();
    await displayed("2");
    assert(preview() && place().sectionId === "1" && CSS.highlights.has("passage"), "Result jump");
    await until(() => semanticCalls === 1, "Semantic request");
    sendMeaning();
    await until(() => !!host.textContent?.includes("Второй ответ"), "Second branch missing");
    assert(CSS.highlights.has("passage") && !!host.querySelector('[data-hit][aria-current=true]'), "Lost selection");
    wait = new Promise<void>(resolve => { sendMeaning = resolve; });
    field.form!.requestSubmit();
    await until(() => semanticCalls === 2, "Same query");
    ai.click();
    sendMeaning();
    await until(() => ai.getAttribute("aria-checked") === "false", "Disable AI");
    assert(!host.textContent?.includes("Второй ответ"), "Late answer after disable");
    stale = true;
    host.querySelector<HTMLButtonElement>("[data-hit]")!.click();
    await until(() => !!host.querySelector('[role="alert"]'), "Expected stale selection error");
    assert(!CSS.highlights.has("passage") && shown() === "Раздел 2" && preview(), "Stale highlight");
    stale = false;
    type("сбой");
    field.form!.requestSubmit();
    await until(() => !!host.textContent?.includes("Поиск по тексту недоступен"), "Retryable search error");
    assert(shown() === "Раздел 2" && preview(), "Search failure lost the book");
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(() => !CSS.highlights.has("passage") && !field.isConnected, "Close selection");
    assert(document.activeElement === toggle && preview() && shown() === "Раздел 2", "Escape lost position or focus");
    click("Вернуться к месту чтения");
    await displayed("1");
    assert(!preview() && writes === 0, "Restoration should not use PUT");
    const cache = new ContentCache(api, "");
    for (let i = 1; i <= 5; i++) await cache.section(String(i));
    await cache.section("1"); // touch the oldest entry
    await cache.section("6");
    const evicted = reads.get("2")!;
    await cache.section("2");
    assert(reads.get("2") === evicted + 1, "Section LRU did not evict the oldest entry");
    cache.clear();
  } finally {
    sessionStorage.removeItem("dl.reader.catalog");
    release();
    root.unmount();
    clear();
    window.fetch = realFetch;
  }
}

checkNavigation().then(
  () => { document.body.textContent = "PASS: navigation, prefetch, retry, race, deletion and eviction"; },
  error => { document.body.textContent = "FAIL: " + error; throw error; },
);
