import test from "node:test";
import assert from "node:assert/strict";
import { acceptTurn, settle, type Session } from "../web/reader/reading-session.js";

const at = (offset: number, sectionId = "7") => ({ sectionId, offset });
const start: Session = { visible: at(0), confirmed: at(0), recent: [], preview: false };

test("three turns in 1500 ms retain the original page across twenty turns and sections", () => {
  const first = acceptTurn(start, at(10), "next", 100);
  const second = acceptTurn(first, at(20), "next", 800);
  let third = acceptTurn(second, at(30), "next", 1600);
  assert.equal(third.preview, true);
  assert.equal(acceptTurn(second, at(30), "next", 1601).preview, false);
  assert.deepEqual(settle(first, Infinity).confirmed, at(10));
  assert.deepEqual(settle(second, 1601).confirmed, at(10));
  assert.deepEqual(settle(second, 2301).confirmed, at(20));
  for (let n = 4; n <= 20; n++) third = acceptTurn(third, at(n * 10, "8"), "next", 1600 + n * 100);
  assert.deepEqual(third.confirmed, at(0));
  assert.deepEqual(settle(third, Infinity).confirmed, at(0));
  assert.deepEqual(acceptTurn(third, at(200, "8"), "adopt", 5000).confirmed, at(200, "8"));
});

test("jumps and backward navigation preserve the last shown page until return or adoption", () => {
  let s = acceptTurn(start, at(100), "next", 50);
  s = acceptTurn(s, at(90), "previous", 60);
  for (let n = 8; n >= 0; n--) s = acceptTurn(s, at(n * 10), "previous", 80 + n);
  assert.deepEqual(s.confirmed, at(100));
  const across = acceptTurn(s, at(30,"9"), "jump", 500);
  assert.deepEqual(across.confirmed, at(100));
  assert.equal(acceptTurn(across, at(70), "next", 800, 100).preview, true);
  assert.equal(acceptTurn(across, at(80), "next", 800, 101).preview, false);
  assert.equal(acceptTurn(across, at(100), "return", 900).preview, false);
  assert.equal(acceptTurn(start, at(0), "jump", 0, 100).preview, false);
  const direct = acceptTurn({ ...start, confirmed: null, preview: true }, at(30), "jump", 0);
  assert.equal(direct.confirmed, null);
  assert.equal(direct.preview, true);
  assert.deepEqual(acceptTurn(direct, at(30), "adopt", 50).confirmed, at(30));
});

test("reflow keeps the confirmed offset inside the page, including a manual return", () => {
  const reflowed = { ...start, visible: at(14943), confirmed: at(15272) };
  const away = acceptTurn(reflowed, at(13000), "previous", 0, 14943);
  assert.deepEqual(away.confirmed, at(15272));
  const home = acceptTurn(away, at(14943), "next", 250, 16000);
  assert.equal(home.preview, false);
  assert.deepEqual(home.confirmed, at(15272));
  assert.deepEqual(acceptTurn(home, at(14943), "jump", 500, 16000).confirmed, at(15272));
  const first = acceptTurn(home, at(16000), "next", 600);
  assert.deepEqual(first.confirmed, at(15272));
  const changedFont = { ...first, visible: at(15900) };
  assert.deepEqual(settle(changedFont, Infinity).confirmed, at(16000));
  assert.deepEqual(acceptTurn(changedFont, at(18000), "jump", 700).confirmed, at(16000));
});
