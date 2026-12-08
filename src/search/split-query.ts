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

function words(value: string): string[] {
  return value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

export function splitCatalogQuery(input: string, vocabulary: CatalogVocabulary): CatalogQuery {
  const tokens = words(input);
  const filters: CatalogFilters = {};
  const remainder: string[] = [];
  if (tokens.length === 0) {
    return { filters, meaning: "" };
  }

  const known: KnownValue[] = [];
  for (const field of fields) {
    const valuesBySpelling = new Map<string, KnownValue>();
    for (const value of vocabulary[field]) {
      const valueWords = words(value);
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
