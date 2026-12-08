CREATE TABLE reading_opens (
  reader_id BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  open_id TEXT NOT NULL CHECK (char_length(open_id) BETWEEN 1 AND 128),
  last_sequence BIGINT CHECK (last_sequence >= 0),
  PRIMARY KEY (reader_id, book_id, open_id)
);

CREATE TABLE reading_places (
  reader_id BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  book_id BIGINT NOT NULL,
  section_id BIGINT NOT NULL,
  text_offset INTEGER NOT NULL CHECK (text_offset >= 0),
  PRIMARY KEY (reader_id, book_id),
  FOREIGN KEY (book_id, section_id) REFERENCES sections (book_id, id) ON DELETE CASCADE
);
