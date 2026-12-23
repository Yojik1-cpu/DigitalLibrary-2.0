let groupPickerInvoker = null;

document.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const closeButton = target.closest("[data-group-picker-close]");
  if (closeButton) {
    document.getElementById("group-picker-dialog")?.close();
    return;
  }

  const membershipButton = target.closest("[data-group-membership-action]");
  if (membershipButton instanceof HTMLButtonElement) {
    const dialog = membershipButton.closest("dialog");
    const feedback = dialog?.querySelector("[data-group-picker-feedback]");
    const csrf = dialog?.querySelector('input[name="_csrf"]');
    const isMember = membershipButton.getAttribute("aria-pressed") === "true";
    const url = isMember
      ? membershipButton.dataset.removeUrl
      : membershipButton.dataset.addUrl;
    if (!dialog || !(csrf instanceof HTMLInputElement) || !url) return;

    membershipButton.disabled = true;
    if (feedback) {
      feedback.removeAttribute("role");
      feedback.textContent = "";
    }
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-CSRF-Token": csrf.value,
        },
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new Error(
          response.status === 403
            ? "Нет доступа к этой группе."
            : "Не удалось изменить состав группы.",
        );
      }
      const result = await response.json();
      if (typeof result.member !== "boolean") {
        throw new Error("Сервер не подтвердил состав группы.");
      }
      const row = membershipButton.closest("[data-group-picker-item]");
      const status = row?.querySelector("[data-group-membership-status]");
      membershipButton.setAttribute("aria-pressed", String(result.member));
      membershipButton.classList.toggle("is-member", result.member);
      membershipButton.textContent = result.member ? "Убрать" : "Добавить";
      if (status) {
        status.textContent = result.member
          ? "✓ Книга в группе"
          : "Книги пока нет";
      }
      if (feedback) {
        feedback.setAttribute("role", "status");
        feedback.textContent = result.member
          ? "Книга добавлена в группу."
          : "Книга убрана из группы.";
      }
    } catch (error) {
      if (feedback) {
        feedback.setAttribute("role", "alert");
        feedback.textContent =
          error instanceof Error
            ? error.message
            : "Не удалось изменить состав группы.";
      }
    } finally {
      membershipButton.disabled = false;
    }
    return;
  }

  const pickerTrigger = target.closest("[data-group-picker-book]");
  if (!(pickerTrigger instanceof HTMLButtonElement)) return;

  const dialog = document.getElementById("group-picker-dialog");
  const content = dialog?.querySelector("[data-group-picker-content]");
  if (!(dialog instanceof HTMLDialogElement) || !content) return;
  const bookId = pickerTrigger.dataset.groupPickerBook;
  if (!bookId || !/^\d+$/.test(bookId)) return;

  groupPickerInvoker = pickerTrigger;
  content.textContent = "Загружаем ваши группы…";
  dialog.showModal();
  try {
    const response = await fetch(
      `/my-groups/picker/${encodeURIComponent(bookId)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      throw new Error(
        response.status === 403
          ? "Управление группами доступно читателям."
          : "Не удалось загрузить список групп.",
      );
    }
    content.innerHTML = await response.text();
    dialog.querySelector("#group-picker-title")?.focus();
  } catch (error) {
    const message = document.createElement("p");
    message.setAttribute("role", "alert");
    message.textContent =
      error instanceof Error
        ? error.message
        : "Не удалось загрузить список групп.";
    const close = document.createElement("button");
    close.type = "button";
    close.dataset.groupPickerClose = "";
    close.textContent = "Закрыть";
    content.replaceChildren(message, close);
    close.focus();
  }
});

document.addEventListener("close", (event) => {
  if (event.target !== document.getElementById("group-picker-dialog")) return;
  if (groupPickerInvoker instanceof HTMLButtonElement && groupPickerInvoker.isConnected) {
    groupPickerInvoker.focus();
  }
  groupPickerInvoker = null;
}, true);

document.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;

  if (form.matches("[data-confirm]") && !window.confirm(form.dataset.confirm ?? "")) {
    event.preventDefault();
    return;
  }

  if (form.matches("[data-login-form]")) {
    event.preventDefault();
    const errorMessage = form.querySelector("[data-login-error]");
    const submitButton = form.querySelector('button[type="submit"]');
    if (!(submitButton instanceof HTMLButtonElement)) return;
    submitButton.disabled = true;
    if (errorMessage) {
      errorMessage.hidden = true;
      errorMessage.textContent = "";
    }

    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
        credentials: "same-origin",
      });
      const result = await response.json();
      if (!response.ok || !result.user) {
        throw new Error(
          response.status === 401
            ? "Неверный логин или пароль."
            : result.error || "Не удалось войти в библиотеку.",
        );
      }
      window.location.assign(result.user.role === "librarian" ? "/requests" : "/");
    } catch (error) {
      if (errorMessage) {
        errorMessage.textContent =
          error instanceof Error ? error.message : "Не удалось войти в библиотеку.";
        errorMessage.hidden = false;
      }
      submitButton.disabled = false;
    }
  }

  if (form.matches("[data-logout-form]")) {
    event.preventDefault();
    try {
      const response = await fetch(form.action, {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("Unable to sign out.");
      try {
        sessionStorage.removeItem("dl.reader.resume");
        sessionStorage.removeItem("dl.reader.catalog");
      } catch {}
      window.location.assign("/login");
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Не удалось выйти.");
    }
  }
});

for (const picker of document.querySelectorAll("[data-book-picker]")) {
  const searchForm = picker.querySelector('form[method="get"]');
  const fulfillmentForm = picker.querySelector('form[method="post"]');
  const input = searchForm.elements.bookQuery;
  const selection = fulfillmentForm.elements.book_id;
  const send = fulfillmentForm.querySelector('button[type="submit"]');
  const list = picker.querySelector('[role="listbox"]');
  const status = picker.querySelector('[role="status"]');
  let matches = [];
  let activeIndex = -1;
  let timer;
  let searchController;

  function highlight(index) {
    list.children[activeIndex]?.setAttribute("aria-selected", "false");
    activeIndex = index;
    const option = list.children[index];
    if (option) {
      option.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  function setOpen(open) {
    list.hidden = !open;
    input.setAttribute("aria-expanded", String(open));
    if (!open) highlight(-1);
  }

  function choose(index) {
    const book = matches[index];
    if (!book) return;
    const label = list.children[index].textContent;
    input.value = label;
    selection.replaceChildren(new Option(label, book.id, true, true));
    selection.disabled = false;
    send.disabled = false;
    setOpen(false);
    matches = [];
    list.replaceChildren();
  }

  function scheduleSearch() {
    clearTimeout(timer);
    searchController?.abort();
    setOpen(false);
    matches = [];
    list.replaceChildren();
    selection.selectedIndex = -1;
    selection.disabled = true;
    send.disabled = true;
    status.textContent = "";

    const query = input.value.trim();
    if (!query) return;
    const controller = new AbortController();
    searchController = controller;
    timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query });
        const response = await fetch(`/requests/books?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error("Book search failed");
        const books = await response.json();
        if (controller.signal.aborted) return;

        matches = books;
        list.replaceChildren(...books.map(({ id, title }, index) => {
          const option = document.createElement("div");
          option.id = `${list.id}-${index}`;
          option.setAttribute("role", "option");
          option.setAttribute("aria-selected", "false");
          option.dataset.index = String(index);
          option.textContent = `${title} · ID ${id}`;
          return option;
        }));
        if (books.length === 0) {
          status.textContent = "Книги не найдены.";
        } else if (document.activeElement === input) {
          setOpen(true);
        }
      } catch {
        if (!controller.signal.aborted) {
          status.textContent = "Не удалось найти книги. Попробуйте ещё раз.";
        }
      }
    }, 150);
  }

  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-expanded", "false");
  searchForm.querySelector('button[type="submit"]').hidden = true;
  fulfillmentForm.hidden = false;
  selection.hidden = true;
  scheduleSearch();

  searchForm.addEventListener("submit", (event) => event.preventDefault());
  input.addEventListener("input", scheduleSearch);
  input.addEventListener("focus", () => {
    if (matches.length > 0) setOpen(true);
  });
  input.addEventListener("blur", () => setOpen(false));
  input.addEventListener("keydown", (event) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && matches.length > 0) {
      event.preventDefault();
      setOpen(true);
      if (event.key === "ArrowDown") {
        highlight(Math.min(activeIndex + 1, matches.length - 1));
      } else {
        highlight(activeIndex === -1 ? matches.length - 1 : Math.max(activeIndex - 1, 0));
      }
    } else if (event.key === "Enter" && !list.hidden && activeIndex >= 0) {
      event.preventDefault();
      choose(activeIndex);
    } else if (event.key === "Escape") {
      event.preventDefault();
      clearTimeout(timer);
      searchController?.abort();
      setOpen(false);
      input.focus();
    }
  });
  list.addEventListener("mousedown", (event) => event.preventDefault());
  list.addEventListener("click", (event) => {
    const option = event.target.closest('[role="option"]');
    if (option) choose(Number(option.dataset.index));
  });
}

const catalog = document.querySelector("[data-catalog-shelf]");
if (catalog) {
  const form = document.querySelector(".catalog-advanced");
  const queryField = form.querySelector('[name="content"]');
  const contentMode = form.querySelector('[name="contentMode"]');
  const meaning = form.querySelector('[name="semantic"]');
  function syncContentOptions() {
    const blank = !queryField.value.trim();
    meaning.disabled = blank;
    contentMode.disabled = blank;
    form.querySelector(".semantic-toggle small").textContent = blank
      ? "Введите запрос в поле «Содержимое книги»."
      : "Покажем похожие фрагменты отдельным списком.";
  }
  queryField.addEventListener("input", syncContentOptions);
  form.addEventListener("reset", event => {
    event.preventDefault();
    for (const field of form.querySelectorAll('input[type="search"], input[type="number"]')) {
      field.value = "";
    }
    contentMode.value = "words";
    meaning.checked = false;
    syncContentOptions();
  });
  window.addEventListener("pageshow", syncContentOptions);
  syncContentOptions();
  const modal = document.querySelector("[data-book-modal]");
  const content = modal.querySelector("[data-modal-content]");
  const status = document.querySelector("[data-catalog-status]");
  const main = document.querySelector("#catalog");
  const semantic = main.querySelector("[data-semantic-shelf]");
  const notice = main.querySelector("[data-search-notice]");
  const jump = catalog.querySelector(".shelf-jump");
  const readerId = main.dataset.reader;
  const columns = () => Number(getComputedStyle(catalog).getPropertyValue("--columns"));
  let width = columns();
  const search = new URLSearchParams(location.search);
  const filters = new URLSearchParams();
  for (const key of ["title", "author", "content", "tag", "description", "year"]) {
    if (search.get(key)?.trim()) filters.set(key, search.get(key).trim());
  }
  if (filters.size === 0 && search.has("q")) filters.set("q", search.get("q").trim());
  if (filters.has("content")) filters.set("contentMode", search.get("contentMode") === "phrase" ? "phrase" : "words");
  const semanticEnabled = filters.has("content") && search.get("semantic") === "1";
  if (semanticEnabled) filters.set("semantic", "1");
  const query = [...filters.entries()].some(([key, value]) => key !== "contentMode" && key !== "semantic" && value);
  const withFilters = params => {
    for (const [key, value] of filters) params.set(key, value);
    return params;
  };
  let sort = main.dataset.sort;
  let revision = main.dataset.revision;
  let resultId;
  const controller = new AbortController();
  let retried = false;
  const pendingPage = { lexical: 0, semantic: 0 };
  const branch = shelf => shelf === catalog ? "lexical" : "semantic";
  const selector = shelf => shelf.querySelector("select");
  const pageSize = shelf => columns() * Number(selector(shelf).value);
  const sortLinks = main.querySelectorAll(".sort-options a");
  function heading() {
    document.body.dataset.mode = query ? "results" : "home";
    for (const link of sortLinks) {
      const by = link.dataset.order;
      link.setAttribute("aria-current", by === sort ? "page" : "false");
      link.href = "/?" + withFilters(new URLSearchParams({ sort: by, size: String(pageSize(catalog)) }));
    }
  }
  function address() {
    const params = new URLSearchParams({ page: catalog.dataset.page, size: catalog.dataset.size });
    if (filters.size) params.set("sort", sort);
    return "/?" + withFilters(params);
  }
  function draw(shelf, data) {
    const { total, page, size, markup } = data;
    Object.assign(shelf.dataset, { total, page, size });
    if (markup !== undefined) {
      const list = shelf.querySelector("[data-books]");
      const navigating = list.contains(document.activeElement);
      list.innerHTML = markup;
      if (navigating && !modal.open) shelf.querySelector("h2").focus();
    }
    selector(shelf).parentElement.hidden = !total;
    if (shelf === catalog) {
      const title = catalog.querySelector("h2");
      title.firstChild.textContent = query ? "Совпадения " : "Все книги ";
      title.querySelector("span").textContent = total;
      if (markup !== undefined) history.replaceState(history.state, "", address());
    } else {
      shelf.hidden = jump.hidden = !total;
      jump.querySelector("span").textContent = total;
      shelf.querySelector("[data-count]").textContent = "Найдено книг — " + total;
      const partial = "Поиск по смыслу охватил только часть книг. Обычный поиск работает по всему каталогу.";
      const offline = "Поиск по смыслу временно недоступен. Результаты обычного поиска сохранены.";
      const empty = !total && !Number(catalog.dataset.total) ? "Ничего не найдено. Попробуйте изменить или убрать один из фильтров." : "";
      notice.textContent = data.status === "unavailable" ? offline :
        data.status === "indexing" ? "Книги ещё индексируются. Повторите поиск позже." :
        data.partial ? partial : empty;
    }
    status.textContent = (shelf === catalog ? "Каталог" : "По смыслу") + ". Страница " + page + ". Найдено книг — " + total;
  }

  async function load(shelf, page, fresh = false) {
    if (shelf === semantic && !semanticEnabled) return false;
    const name = branch(shelf);
    const serial = ++pendingPage[name];
    const { signal } = controller;
    const size = pageSize(shelf);
    const params = new URLSearchParams({ view: "shelf", branch: name, sort, page: String(page), size: String(size) });
    withFilters(params);
    if (revision && !fresh) params.set("revision", revision);
    if (shelf === semantic && resultId) params.set("resultId", resultId);
    const outdated = () => signal.aborted || pendingPage[name] !== serial;
    try {
      const response = await fetch("/api/search/catalog?" + params, { signal });
      const data = await response.json();
      if (outdated()) return false;
      if (response.status === 409 && !retried) {
        retried = true;
        location.reload();
        return false;
      }
      if (!response.ok || !Array.isArray(data.items) || typeof data.markup !== "string" ||
          !Number.isInteger(data.total) || data.total < 0) throw new Error();
      if (data.readerId !== readerId) { location.reload(); return false; }
      if (shelf === semantic) {
        resultId = data.resultId;
        if (resultId && (sort !== params.get("sort") || size !== pageSize(shelf))) return load(shelf, 1);
      } else {
        revision = data.revision;
      }
      if (page > 1 && !data.items.length) return load(shelf, 1);
      draw(shelf, data);
      return true;
    } catch {
      if (!outdated()) notice.textContent = "Не удалось обновить результаты. Повторите поиск.";
      return false;
    }
  }

  function fitPage() {
    if (modal.open) return;
    for (const shelf of [catalog, semantic]) {
      const size = pageSize(shelf);
      const old = Number(shelf.dataset.size);
      if (shelf.hidden || !Number(shelf.dataset.total) || size === old) continue;
      const top = document.querySelector(".site-header").getBoundingClientRect().bottom;
      const visible = [...shelf.querySelectorAll(".catalog-grid > li")].findIndex(book => book.getBoundingClientRect().bottom > top);
      const first = (Number(shelf.dataset.page) - 1) * old + Math.max(0, visible);
      void load(shelf, Math.floor(first / size) + 1);
    }
  }
  const observer = new ResizeObserver(() => {
    if (!modal.open && width !== columns()) { width = columns(); fitPage(); }
  });
  observer.observe(catalog);
  for (const shelf of [catalog, semantic]) {
    const select = selector(shelf);
    const rows = Number(shelf.dataset.size) / width;
    select.value = [1, 2, 4, 8].includes(rows) ? String(rows) : "1";
    select.addEventListener("change", fitPage);
    shelf.addEventListener("submit", event => {
      if (!event.target.matches(".page-jump")) return;
      event.preventDefault();
      void load(shelf, Number(event.target.elements.namedItem("page").value));
    });
  }
  main.addEventListener("click", event => {
    const link = event.target.closest(".catalog-pages a, .sort-options a, .shelf-jump");
    if (!link || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (link.hash) {
      const title = document.querySelector(link.hash);
      title.focus({ preventScroll: true });
      title.scrollIntoView();
      return;
    }
    const params = new URL(link.href).searchParams;
    if (link.closest(".sort-options")) {
      sort = params.get("sort");
      heading();
      void load(catalog, 1);
      if (resultId) void load(semantic, 1);
    } else {
      void load(semantic.contains(link) ? semantic : catalog, Number(params.get("page") || 1));
    }
  });

  async function initialize() {
    heading();
    draw(catalog, positionFromServer());
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem("dl.reader.catalog")); } catch {}
    const restore = saved && saved.readerId === readerId && saved.url === location.pathname + location.search &&
      location.hash === "#return-" + saved.token;
    if (restore) {
      history.replaceState(history.state, "", saved.url);
      resultId = saved.resultId;
      selector(semantic).value = saved.rows || "1";
    }
    if (Number(catalog.dataset.size) !== pageSize(catalog)) fitPage();
    if (semanticEnabled) {
      notice.textContent = "Ищем дополнительные совпадения по содержимому…";
      await load(semantic, restore ? saved.page : 1);
    }
    if (restore) scrollTo(0, saved.y);
  }
  function positionFromServer() {
    return { page: Number(catalog.dataset.page), size: Number(catalog.dataset.size), total: Number(catalog.dataset.total) };
  }
  void initialize();
  function remember(destination, bookId) {
    // This tab-local navigation ID must also work on private HTTP origins.
    const token = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
    try {
      sessionStorage.setItem("dl.reader.catalog", JSON.stringify({
        token, readerId, bookId, url: address(), y: scrollY, resultId,
        page: Number(semantic.dataset.page || 1), rows: selector(semantic).value,
      }));
      destination.searchParams.set("from", token);
    } catch { /* The unmodified link still opens the book. */ }
  }
  // Keep the address of this shelf in this tab, including its responsive page size.
  modal.addEventListener("click", event => {
    const link = event.target.closest('a[href^="/reader/"]');
    if (!link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey) return;
    const destination = new URL(link.href);
    const bookId = destination.pathname.match(/^\/reader\/(\d+)$/)?.[1];
    if (!bookId) return;
    remember(destination, bookId);
    link.href = destination.href;
  });

  const readingReturn = document.querySelector("[data-reading-return]");
  let readingCheck;
  async function restoreReader() {
    readingCheck?.abort();
    readingReturn.replaceChildren();
    const { signal } = readingCheck = new AbortController();
    try {
      const resume = JSON.parse(sessionStorage.getItem("dl.reader.resume") || "null");
      if (!resume?.offerReturn || resume.readerId !== readerId || !/^[1-9]\d*$/.test(resume.bookId)) return;
      const params = new URLSearchParams();
      if (resume.groupId) params.set("groupId", resume.groupId);
      const response = await fetch("/api/books/" + resume.bookId + "/content?" + params, { cache: "no-store", signal });
      if (!response.ok || (await response.json()).readerId !== readerId || signal.aborted) return;
      params.set("resume", resume.token);
      const link = document.createElement("a");
      link.className = "reading-return-link";
      link.href = "/reader/" + resume.bookId + "?" + params;
      link.textContent = "К чтению";
      if (resume.title) link.title = resume.title;
      readingReturn.append(link);
    } catch { /* No tab state or no access to the previous book. */ }
  }
  window.addEventListener("pageshow", event => {
    if (event.persisted && modal.open) modal.close();
    void restoreReader();
  });
  window.addEventListener("pagehide", () => readingCheck?.abort());

  let opener;
  let request;
  modal.querySelector(".close-book").addEventListener("click", () => modal.close());
  modal.addEventListener("close", () => {
    if (modal.open) return;
    request?.abort();
    content.replaceChildren();
    modal.removeAttribute("aria-labelledby");
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    opener = null;
    if (width !== columns()) {
      width = columns();
      fitPage();
    }
  });
  function passageAction(detail, bookId, key, signal) {
    const link = detail.querySelector('a[href^="/reader/"]');
    if (!link) return;
    const action = document.createElement("button");
    action.className = "text-button passage-action";
    action.type = "button";
    action.textContent = "Перейти к фрагменту";
    const note = document.createElement("span");
    note.setAttribute("role", "status");
    link.before(action, note);
    action.addEventListener("click", async () => {
      action.disabled = true;
      try {
        const params = new URLSearchParams({ branch: "semantic", source: "catalog", resultId: key });
        const response = await fetch("/api/books/" + bookId + "/search?" + params, { signal });
        if (!response.ok) {
          note.textContent = response.status === 409 ? "Фрагмент устарел. Повторите поиск." : "Фрагмент недоступен.";
          return;
        }
        const { hit } = await response.json();
        if (signal.aborted || !modal.open) return;
        const destination = new URL(link.href);
        destination.search = new URLSearchParams({ source: "catalog", resultId: key,
          sectionId: hit.position.sectionId, offset: String(hit.position.offset) });
        remember(destination, bookId);
        location.assign(destination);
      } catch {
        if (!signal.aborted) note.textContent = "Не удалось открыть фрагмент. Попробуйте ещё раз.";
      } finally { action.disabled = false; }
    });
  }

  main.addEventListener("click", async event => {
    const link = event.target.closest("a.book-cover, a.book-title");
    if (!link || !modal.showModal || event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const key = semantic.contains(link) && link.closest("li[data-passage]") ? resultId : null;
    opener = link;
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const url = new URL(link.href);
    url.searchParams.set("view", "dialog");
    content.innerHTML = '<p class="card-message" role="status">Открываем книгу…</p>';
    modal.style.setProperty("--header-height", document.querySelector(".site-header").offsetHeight + "px");
    modal.showModal();
    try {
      const response = await fetch(url, { signal });
      if (!response.ok || response.redirected) throw new Error();
      const fragment = new DOMParser().parseFromString(await response.text(), "text/html");
      const detail = fragment.querySelector("article[data-book-detail]");
      if (!detail) throw new Error();
      if (signal.aborted || !modal.open) return;
      if (key) passageAction(detail, url.pathname.split("/").pop(), key, signal);
      content.replaceChildren(detail);
      const groups = fragment.querySelector("dialog#group-picker-dialog");
      if (groups) content.append(groups);
      modal.setAttribute("aria-labelledby", "modal-title");
    } catch {
      if (signal.aborted || !modal.open) return;
      const fallback = document.createElement("a");
      fallback.href = link.href;
      fallback.textContent = "Открыть на отдельной странице";
      const message = content.querySelector(".card-message");
      message.replaceChildren("Не удалось загрузить карточку. ", fallback);
    }
  });
}
