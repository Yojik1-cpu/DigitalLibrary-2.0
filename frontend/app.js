const books = [
  {
    id: "the-left-hand-of-darkness",
    title: "The Left Hand of Darkness",
    author: "Ursula K. Le Guin",
    year: 1969,
    description: "A thoughtful journey through a world that asks what it means to belong.",
  },
  {
    id: "the-dispossessed",
    title: "The Dispossessed",
    author: "Ursula K. Le Guin",
    year: 1974,
    description: "Two societies, one envoy, and a search for a better way to live together.",
  },
  {
    id: "a-wrinkle-in-time",
    title: "A Wrinkle in Time",
    author: "Madeleine L'Engle",
    year: 1962,
    description: "A bright, strange adventure across time, space, and the strength of love.",
  },
];

const app = document.querySelector("#app");

function route() {
  const [page, id] = window.location.hash.replace(/^#\//, "").split("/");
  return { page: page || "catalog", id };
}

function renderCatalog() {
  app.innerHTML = `
    <div class="section-head">
      <div>
        <p class="eyebrow">Explore the collection</p>
        <h1>Find your next good book.</h1>
      </div>
      <input class="search" type="search" placeholder="Search by title or author" aria-label="Search books" data-search />
    </div>
    <div class="book-grid" data-book-grid></div>
  `;
  const grid = app.querySelector("[data-book-grid]");
  const search = app.querySelector("[data-search]");
  const draw = (value = "") => {
    const query = value.trim().toLowerCase();
    const matches = books.filter((book) => `${book.title} ${book.author}`.toLowerCase().includes(query));
    grid.innerHTML = matches.length
      ? matches.map((book) => `
        <a class="book-card" href="#/reader/${book.id}">
          <span class="book-cover" aria-hidden="true">${book.title.slice(0, 2).toUpperCase()}</span>
          <h2>${book.title}</h2>
          <p>${book.description}</p>
          <span class="book-meta"><span>${book.author}</span><span>${book.year}</span></span>
        </a>
      `).join("")
      : `<div class="empty">No books match that search yet.</div>`;
  };
  search.addEventListener("input", (event) => draw(event.target.value));
  draw();
}

function renderReader(id) {
  const book = books.find((item) => item.id === id) || books[0];
  app.innerHTML = `
    <div class="reader">
      <div class="reader-toolbar">
        <a class="button secondary" href="#/catalog">← Back to catalog</a>
        <span class="eyebrow">Preview reader</span>
      </div>
      <article class="reader-paper">
        <p class="chapter">Chapter one · Reading preview</p>
        <h1>${book.title}</h1>
        <p><strong>${book.author}</strong></p>
        <p>This reader surface is ready for a document payload from the backend. The first UI stage keeps the content local so no API contract is assumed before the library and document endpoints are agreed.</p>
        <p>When the reader service is connected, this page will own navigation, progress, and accessible reading controls without changing the surrounding application shell.</p>
      </article>
    </div>
  `;
}

function renderLogin() {
  app.innerHTML = `
    <section class="auth-card">
      <p class="eyebrow">Your library</p>
      <h1>Welcome back.</h1>
      <p class="lede">Sign in to keep your reading list close. This first shell only validates the form locally.</p>
      <form data-login-form>
        <label class="field">Login<input name="login" autocomplete="username" required /></label>
        <label class="field">Password<input name="password" type="password" autocomplete="current-password" required /></label>
        <button class="button" type="submit">Sign in</button>
      </form>
      <div class="notice" hidden data-login-notice>Form accepted locally. Backend authentication will plug in through the LibraryApi contract.</div>
    </section>
  `;
  app.querySelector("[data-login-form]").addEventListener("submit", (event) => {
    event.preventDefault();
    app.querySelector("[data-login-notice]").hidden = false;
  });
}

function renderHome() {
  app.innerHTML = `
    <section class="hero">
      <div>
        <p class="eyebrow">A quieter way to read</p>
        <h1>Stories, gathered thoughtfully.</h1>
        <p class="lede">A simple digital library shell for discovering books and returning to the page that matters.</p>
        <a class="button" href="#/catalog">Browse catalog</a>
      </div>
      <aside class="hero-card">
        <strong>Start with a small shelf.</strong>
        <p>The catalog and reader are ready to connect to the backend once the resource contracts are finalized.</p>
        <a href="#/login" class="button secondary">Sign in</a>
      </aside>
    </section>
  `;
}

function render() {
  const current = route();
  document.querySelectorAll("[data-route]").forEach((link) => link.classList.toggle("active", link.dataset.route === current.page));
  if (current.page === "catalog") renderCatalog();
  else if (current.page === "reader") renderReader(current.id);
  else if (current.page === "login") renderLogin();
  else renderHome();
}

window.addEventListener("hashchange", render);
render();
