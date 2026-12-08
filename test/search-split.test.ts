import assert from "node:assert/strict";
import test from "node:test";
import { splitCatalogQuery } from "../src/search/split-query.js";

const vocabulary = {
  title: ["Зов", "Зов Ктулху", "ЗОВ КТУЛХУ"],
  author: ["Лавкрафт", "Зов"],
  tag: ["Ужасы", "Ктулху"],
};

test("the longest full-token match wins and retains alternative spellings", () => {
  assert.deepEqual(splitCatalogQuery(" Зов  Ктулху, ЛАВКРАФТ подводный город ", vocabulary), {
    filters: { title: ["Зов Ктулху", "ЗОВ КТУЛХУ"], author: ["Лавкрафт"] },
    meaning: "подводный город",
  });
  assert.deepEqual(splitCatalogQuery("Зов", vocabulary), {
    filters: { title: ["Зов"] }, meaning: "",
  });
});

test("a tag can consume the whole query and partial words remain search terms", () => {
  assert.deepEqual(splitCatalogQuery("Ужасы", vocabulary), {
    filters: { tag: ["Ужасы"] }, meaning: "",
  });
  assert.deepEqual(splitCatalogQuery("суперзов", vocabulary), {
    filters: {}, meaning: "суперзов",
  });
  assert.deepEqual(splitCatalogQuery(" \t", vocabulary), { filters: {}, meaning: "" });
});
