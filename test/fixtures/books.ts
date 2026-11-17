import type { BookDraft } from "../../src/books/store.js";

export const twoSectionBook: BookDraft = {
  title: "Kolobok",
  author: null,
  year: null,
  description: "A bun rolls away.",
  tags: ["tale"],
  sections: [
    {
      ordinal: 1,
      title: "Start",
      plainText: "Once there was a bun.",
      safeHtml: "<p>Once there was a bun.</p>",
    },
    {
      ordinal: 2,
      title: "End",
      plainText: "And that was that.",
      safeHtml: "<p>And that was that.</p>",
    },
  ],
  images: [
    {
      sectionOrdinal: 1,
      sourcePath: "images/bun.png",
      mediaType: "image/png",
      content: Buffer.from("png-bytes"),
    },
  ],
  toc: [
    { sectionOrdinal: 1, title: "Start", anchor: "start" },
    { sectionOrdinal: 2, title: "End", anchor: "end" },
  ],
};
