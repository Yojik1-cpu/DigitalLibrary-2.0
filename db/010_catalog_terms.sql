CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE FUNCTION catalog_normalize(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT trim(regexp_replace(replace(lower(normalize(value, NFKC)), 'ё', 'е'),
                             '[^[:alnum:]]+', ' ', 'g'))
$$;

CREATE FUNCTION catalog_stem(word text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT coalesce((ts_lexize('pg_catalog.russian_stem', word))[1], word)
$$;

CREATE TABLE catalog_terms (
  book_id bigint NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  field text NOT NULL,
  token text NOT NULL,
  stem text GENERATED ALWAYS AS (catalog_stem(token)) STORED,
  PRIMARY KEY (book_id, field, token)
);

CREATE FUNCTION catalog_words(book books)
RETURNS TABLE (field text, token text)
LANGUAGE sql IMMUTABLE AS $$
  SELECT DISTINCT f.name, w.word
  FROM (VALUES ('title', book.title), ('author', book.author),
               ('year', book.year::text), ('tag', array_to_string(book.tags, ' ')),
               ('description', book.description)) AS f(name, value)
  CROSS JOIN LATERAL unnest(string_to_array(catalog_normalize(f.value), ' ')) AS w(word)
  WHERE w.word <> ''
$$;

INSERT INTO catalog_terms(book_id, field, token)
SELECT b.id, w.field, w.token FROM books b CROSS JOIN LATERAL catalog_words(b) w;

CREATE INDEX catalog_terms_exact ON catalog_terms(token, book_id);
CREATE INDEX catalog_terms_stem ON catalog_terms(stem, book_id);
CREATE INDEX catalog_terms_trgm ON catalog_terms USING gin (token gin_trgm_ops);

CREATE FUNCTION update_catalog_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM catalog_terms WHERE book_id = NEW.id;
  END IF;
  INSERT INTO catalog_terms(book_id, field, token)
  SELECT NEW.id, field, token FROM catalog_words(NEW);
  RETURN NEW;
END
$$;

CREATE TRIGGER books_catalog_terms
AFTER INSERT OR UPDATE OF title, author, year, description, tags ON books
FOR EACH ROW EXECUTE FUNCTION update_catalog_terms();
