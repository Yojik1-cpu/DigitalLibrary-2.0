CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE book_search_index (
  book_id BIGINT PRIMARY KEY REFERENCES books (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'ready', 'failed', 'unavailable'))
);

CREATE TABLE search_fragments (
  book_id BIGINT NOT NULL,
  section_id BIGINT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  excerpt TEXT NOT NULL CHECK (btrim(excerpt) <> ''),
  document TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, excerpt)) STORED,
  embedding vector(8),
  PRIMARY KEY (book_id, section_id, start_offset),
  FOREIGN KEY (book_id, section_id) REFERENCES sections (book_id, id) ON DELETE CASCADE
);

CREATE INDEX search_fragments_document_idx ON search_fragments USING GIN (document);
