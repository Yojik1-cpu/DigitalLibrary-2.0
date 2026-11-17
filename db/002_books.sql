CREATE TABLE books (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL CHECK (btrim(title) <> ''),
  author TEXT,
  year INTEGER,
  description TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  open_count BIGINT NOT NULL DEFAULT 0 CHECK (open_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE sections (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  title TEXT,
  plain_text TEXT NOT NULL,
  safe_html TEXT NOT NULL,
  UNIQUE (book_id, id),
  UNIQUE (book_id, ordinal)
);

CREATE TABLE images (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  section_id BIGINT,
  source_path TEXT NOT NULL CHECK (btrim(source_path) <> ''),
  media_type TEXT NOT NULL CHECK (btrim(media_type) <> ''),
  content BYTEA NOT NULL,
  UNIQUE (book_id, source_path),
  FOREIGN KEY (book_id, section_id) REFERENCES sections (book_id, id) ON DELETE CASCADE
);

CREATE TABLE toc (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  section_id BIGINT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  title TEXT NOT NULL CHECK (btrim(title) <> ''),
  anchor TEXT,
  UNIQUE (book_id, ordinal),
  FOREIGN KEY (book_id, section_id) REFERENCES sections (book_id, id) ON DELETE CASCADE
);
