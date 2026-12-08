CREATE TABLE groups (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL
    CHECK (btrim(name) <> '' AND char_length(name) <= 100),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX groups_owner_created_idx
  ON groups (owner_id, created_at DESC, id DESC);

CREATE TABLE group_books (
  group_id BIGINT NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, book_id)
);

CREATE INDEX group_books_book_idx ON group_books (book_id, group_id);
