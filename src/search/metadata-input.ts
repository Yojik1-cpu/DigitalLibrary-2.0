import type { ChunkBudget } from "./chunks.js";

type Metadata = { title: string; author: string | null; tags: readonly string[]; description: string | null };

function clean(text: string | null): string {
  return (text ?? "").normalize("NFC").trim().replace(/\s+/gu, " ");
}

export function metadataInput(book: Metadata, { count, max }: ChunkBudget): string {
  const tags = [...new Set(book.tags.map(clean).filter(Boolean))].sort();
  const header = [clean(book.title), clean(book.author), tags.join(", ")].filter(Boolean).join("\n");
  if (count(header) > max) throw new Error("Book title, author and tags exceed the embedding budget");
  const description = clean(book.description);
  if (!description) return header;
  const full = header + "\n" + description;
  if (count(full) <= max) return full;
  let input = header;
  for (const match of description.matchAll(/[.!?…]+[»”"]?(?=\s|$)/gu)) {
    const candidate = header + "\n" + description.slice(0, match.index + match[0].length);
    if (count(candidate) > max) break;
    input = candidate;
  }
  return input;
}
