-- Ordinary catalog text search is independent of the embedding worker and
-- works as soon as the book sections are imported.
CREATE INDEX sections_catalog_document_idx ON sections USING GIN (
  to_tsvector('russian'::regconfig, catalog_normalize(plain_text))
);
