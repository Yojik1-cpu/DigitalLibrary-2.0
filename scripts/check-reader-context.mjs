// Opt-in: build the app and reader first. Requires TEST_DATABASE_URL (a test cluster),
// Playwright Core on the module path and a local Chromium/Edge via BROWSER_EXE.
// Run: node --import tsx scripts/check-reader-context.mjs
// Uses a fresh browser profile, ephemeral loopback port and disposable database.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { createTestDatabase } from "../test/database.ts";
import { migrate } from "../db/migrate.ts";
import { buildApp } from "../src/app.ts";
import { hashPassword } from "../src/auth.ts";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const db = await createTestDatabase();
let browser, app;
try {
  await migrate(db.pool);
  const password = randomUUID();
  const { rows: [user, other] } = await db.pool.query(
    "INSERT INTO users (login,password_hash,role) VALUES ('alicia',$1,'reader'),('boris',$1,'reader') RETURNING id",
    [await hashPassword(password)]);
  const {rows:[book]} = await db.pool.query("INSERT INTO books(title) VALUES ('Three Chapters') RETURNING id");
  const {rows:[alpha,zeta,foreign]} = await db.pool.query(
    "INSERT INTO groups(owner_id,name) VALUES ($1,'Alpha'),($1,'Zeta'),($2,'Private') RETURNING id",[user.id,other.id]);
  for (const group of [alpha,zeta,foreign]) await db.pool.query(
    "INSERT INTO group_books(group_id,book_id) VALUES ($1,$2)",[group.id,book.id]);
  const text = "A page which stays readable without a connection. ".repeat(1000).trim();
  const {rows: [first, second]} = await db.pool.query(
    `INSERT INTO sections(book_id,ordinal,title,plain_text,safe_html) VALUES ($1,1,'I',$2,$3),($1,2,'II','Next text.','<p>Next text.</p>') RETURNING id`,
    [book.id,text,'<p>'+text+'</p><img src="images/test.png" alt="Tiny illustration">']);
  await db.pool.query("INSERT INTO images(book_id,section_id,source_path,media_type,content) VALUES ($1,$2,'test.png','image/png',$3)",
    [book.id,first.id,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0c8AAAAASUVORK5CYII=","base64")]);
  await db.pool.query("INSERT INTO toc (book_id,section_id,ordinal,title,anchor,text_offset,depth) VALUES ($1,$2,1,'First chapter','one',0,0)",
    [book.id,first.id]);
  app = buildApp({ database:db.pool, sessionSecret:randomUUID() });
  const loopback = await app.listen({host:"127.0.0.1",port:0});
  const base = loopback.replace("127.0.0.1","reader-demo.test"); // real private HTTP origin semantics
  browser = await chromium.launch({executablePath:process.env.BROWSER_EXE,args:[
    "--host-resolver-rules=MAP reader-demo.test 127.0.0.1","--no-proxy-server","--disable-background-networking"]});
  const context = await browser.newContext({viewport:{width:1080,height:800}});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const reads = [];
  page.on("request", r => {
    const {pathname} = new URL(r.url());
    if (pathname.startsWith("/api/books/")) reads.push({path:pathname,method:r.method()});
  });
  const button = name => page.getByRole("button",{name,exact:true});
  async function waitPage(n) {
    await page.waitForFunction(value=>Number(document.querySelector("input.reader-track")?.value)===value,n);
  }
  async function login(name, pageToUse=page, origin=base) {
    await pageToUse.goto(origin+"/login");
    await pageToUse.locator("form input:not([type=hidden]):not([type=password])").first().fill(name);
    await pageToUse.locator("input[type=password]").fill(password);
    await Promise.all([pageToUse.waitForURL(u=>u.pathname!=="/login"),pageToUse.locator("form button[type=submit]").first().click()]);
  }
  await login("alicia");
  await page.goto(base+"/my-groups/"+zeta.id);
  await page.locator(".book-title").first().click();
  assert.equal(new URL(page.url()).searchParams.get("groupId"),zeta.id);
  assert.equal(await page.locator(".contents a").first().getAttribute("href"),
    "/reader/"+book.id+"?sectionId="+first.id+"&offset=0&groupId="+zeta.id);
  await page.locator('a[href^="/reader/"]').first().click();
  assert.equal(new URL(page.url()).searchParams.get("groupId"),zeta.id);
  const caps=await page.evaluate(()=>({secure:isSecureContext,uuid:typeof crypto.randomUUID}));
  assert.equal(caps.secure,false);
  try { await page.locator(".reader-content").waitFor({timeout:8000}); await waitPage(1); }
  catch(e) { throw new Error("Reader failed on ordinary HTTP: "+JSON.stringify({caps,errors})+" "+e.message); }
  assert.ok(await page.locator("img[alt='Tiny illustration']").evaluate(img=>img.complete && img.naturalWidth===1));
  assert.equal(await page.locator(".reader-header a").getAttribute("href"),"/books/"+book.id+"?groupId="+zeta.id);
  const trigger=page.locator(".reader-bookmark-trigger"), dialog=page.locator(".reader-bookmark-dialog");
  async function placements(ids,checked) {
    await trigger.click();
    await dialog.locator("fieldset input").first().waitFor();
    assert.deepEqual(await dialog.locator("fieldset input").evaluateAll(xs=>xs.map(x=>x.value)),ids);
    assert.deepEqual(await dialog.locator("fieldset input:checked").evaluateAll(xs=>xs.map(x=>x.value)),checked);
    assert.ok(await dialog.getByLabel("Мои закладки",{exact:true}).isVisible());
  }
  await placements([zeta.id,"local",alpha.id],[zeta.id]);
  await dialog.getByLabel("Zeta",{exact:true}).uncheck();
  await dialog.getByLabel("Alpha",{exact:true}).check();
  await dialog.getByLabel("Мои закладки",{exact:true}).check();
  await dialog.locator('button[type=submit]').click();
  await dialog.getByText("Закладка сохранена.",{exact:true}).waitFor();
  const result=await db.pool.query("SELECT group_id FROM bookmark_placements ORDER BY group_id NULLS FIRST");
  assert.deepEqual(result.rows.map(r=>r.group_id),[null,alpha.id]);
  await dialog.locator('button').first().click();
  // Wait for current illustration/open and neighbour prefetch before making the tab offline.
  await page.waitForLoadState("networkidle");
  const initialCount=Number(await page.locator("input.reader-track").getAttribute("max"));
  assert.ok(initialCount>=4);
  const networkCount=reads.length;
  await context.setOffline(true);
  await button("Вперёд").click(); await waitPage(2);
  // Only the confirmed address persists, scoped to this reader/book/group; never the chapter text.
  await page.waitForFunction(([who,book,group]) => {
    const key = "dl.reader.place.v1:" + JSON.stringify([who,book,group]);
    return JSON.parse(localStorage.getItem(key) ?? "null")?.offset > 0;
  }, [user.id,book.id,zeta.id]);
  assert.equal(await page.evaluate(()=>Object.values(localStorage).some(x=>x.includes("A page which stays readable"))),false);
  await button("Вперёд").click(); await waitPage(3);
  await button("Назад").click(); await waitPage(2);
  assert.equal(await page.locator("img[alt='Tiny illustration']").evaluate(img=>img.naturalWidth),1);
  await button("В конец раздела").click(); await waitPage(initialCount);
  assert.deepEqual(reads.slice(networkCount),[],"Loaded chapter must turn without any API request");
  await button("Вперёд").click(); await page.getByRole("alert").waitFor();
  assert.equal(await page.locator(".reader-content").getAttribute("aria-label"),"I");
  await context.setOffline(false);
  await button("Повторить").click();
  await page.locator('article[aria-label="II"]').waitFor();
  // Reader/card loaded without group must not inherit the previous group's default.
  await page.goto(base+"/reader/"+book.id);
  await placements(["local",alpha.id,zeta.id],["local"]);
  await dialog.locator("button").first().click();
  await page.goto(base+"/reader/"+book.id+"?groupId="+alpha.id);
  await placements([alpha.id,"local",zeta.id],[alpha.id]);
  await dialog.locator("button").first().click();
  // Membership may disappear after opening the chapter: never silently save a private bookmark.
  await db.pool.query("DELETE FROM group_books WHERE group_id=$1 AND book_id=$2",[alpha.id,book.id]);
  await placements(["local",zeta.id],[]);
  assert.equal(await dialog.locator("button[type=submit]").isDisabled(),true);
  await dialog.locator("button").first().click();
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.getByRole("alert").waitFor();
  assert.equal(await page.locator(".reader-content").count(),0);
  const status = path => page.evaluate(async p => (await fetch(p)).status,path);
  for (const id of [alpha.id,foreign.id,"invalid",""]) {
    assert.equal(await status("/books/"+book.id+"?groupId="+id),404);
    assert.equal(await status("/api/books/"+book.id+"/content?groupId="+id),404);
  }
  assert.equal(await status("/books/"+book.id),200);
  await page.goto(base+"/reader/"+book.id+"?groupId=");
  await page.getByRole("alert").waitFor();
  assert.equal(await page.locator(".reader-content").count(),0);
  // Both navigation IDs must also work from the catalog dialog on ordinary HTTP.
  await page.goto(base+"/");
  await page.locator(".book-title").first().click();
  await page.locator('dialog[open] a[href^="/reader/"]').first().click();
  await page.locator(".reader-content").waitFor();
  assert.ok(new URL(page.url()).searchParams.get("from"));
  const catalogReturn=page.locator(".reader-header a");
  assert.ok((await catalogReturn.getAttribute("href")).includes("#return-"));
  await catalogReturn.click();
  await page.locator("a.reading-return-link").waitFor();
  await page.locator("a.reading-return-link").click();
  await page.locator(".reader-content").waitFor();
  // A second tab changing identity must not grant access to text cached by the first reader.
  const secondTab=await context.newPage();
  await page.goto(base+"/reader/"+book.id+"?groupId="+zeta.id);
  await page.locator(".reader-content").waitFor();
  await context.clearCookies();
  await login("boris",secondTab);
  await page.bringToFront();
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await page.getByRole("alert").waitFor();
  assert.equal(await page.locator(".reader-content").count(),0);
  await secondTab.close();
  // Loopback is a browser secure context; exercise the native randomUUID branch too.
  await login("alicia",page,loopback);
  await page.goto(loopback+"/reader/"+book.id);
  await page.locator(".reader-content").waitFor();
  assert.ok(await page.evaluate(()=>isSecureContext && typeof crypto.randomUUID==="function"));
  assert.deepEqual(errors,[]);
  console.log("PASS: group/card/TOC/reader context; personal + two group defaults; override saved; stale/foreign scopes; local page turns + illustration offline (0 API calls); boundary retry; HTTP reader.");
} finally {
  if (browser) await browser.close();
  if (app) await app.close();
  await db.close();
}
