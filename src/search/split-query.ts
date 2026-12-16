const fields = ["title", "author", "tag"] as const;
type Field = typeof fields[number];

export type CatalogVocabulary = Readonly<Record<Field, readonly string[]>>;
type CatalogFilters = Partial<Record<Field, readonly string[]>>;

type CatalogQuery = {
  filters: CatalogFilters;
  meaning: string;
};

type KnownValue = {
  field: Field;
  words: string[];
  values: string[];
};

export function catalogTokens(value: string): string[] {
  return value.normalize("NFKC").toLowerCase().replaceAll("ё", "е")
    .match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

export function splitCatalogQuery(input: string, vocabulary: CatalogVocabulary): CatalogQuery {
  const tokens = catalogTokens(input);
  const filters: CatalogFilters = {};
  const remainder: string[] = [];
  if (tokens.length === 0) {
    return { filters, meaning: "" };
  }

  const known: KnownValue[] = [];
  for (const field of fields) {
    const valuesBySpelling = new Map<string, KnownValue>();
    for (const value of vocabulary[field]) {
      const valueWords = catalogTokens(value);
      if (valueWords.length === 0) {
        continue;
      }
      const spelling = valueWords.join(" ");
      const existing = valuesBySpelling.get(spelling);
      if (existing) {
        existing.values.push(value);
      } else {
        valuesBySpelling.set(spelling, { field, words: valueWords, values: [value] });
      }
    }
    known.push(...valuesBySpelling.values());
  }
  // The stable sort preserves title → author → tag for ties.
  known.sort((left, right) => right.words.length - left.words.length);

  let index = 0;
  while (index < tokens.length) {
    const match = known.find(({ field, words: candidate }) =>
      !filters[field] && candidate.every((word, offset) => tokens[index + offset] === word),
    );
    if (match) {
      filters[match.field] = match.values;
      index += match.words.length;
    } else {
      remainder.push(tokens[index]);
      index += 1;
    }
  }
  return { filters, meaning: remainder.join(" ") };
}

/** Only check the bounded trigram shortlist, never every word in the catalog. */
export function oneEdit(left: string, right: string): boolean {
  if (!/^\p{L}{5,}$/u.test(left) || !/^\p{L}{5,}$/u.test(right) || left === right) return false;
  const a = Array.from(left);
  const b = Array.from(right);
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  return a.slice(i + Number(a.length >= b.length)).join("") ===
    b.slice(i + Number(b.length >= a.length)).join("");
}
