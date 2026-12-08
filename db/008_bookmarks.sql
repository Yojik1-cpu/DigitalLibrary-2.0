CREATE TABLE bookmarks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reader_id BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  book_id BIGINT NOT NULL,
  section_id BIGINT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER CHECK (end_offset > start_offset),
  title TEXT CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
  description TEXT CHECK (char_length(description) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (title IS NOT NULL OR (description IS NULL AND end_offset IS NULL)),
  UNIQUE (id, book_id),
  FOREIGN KEY (book_id, section_id) REFERENCES sections (book_id, id) ON DELETE CASCADE
);

CREATE INDEX bookmarks_reader_book_idx ON bookmarks (reader_id, book_id);
CREATE INDEX bookmarks_section_idx ON bookmarks (book_id, section_id);

CREATE TABLE bookmark_placements (
  bookmark_id BIGINT NOT NULL,
  book_id BIGINT NOT NULL,
  group_id BIGINT,
  FOREIGN KEY (bookmark_id, book_id) REFERENCES bookmarks (id, book_id) ON DELETE CASCADE,
  FOREIGN KEY (group_id, book_id) REFERENCES group_books (group_id, book_id) ON DELETE CASCADE,
  UNIQUE NULLS NOT DISTINCT (bookmark_id, group_id)
);

CREATE INDEX bookmark_placements_membership_idx ON bookmark_placements (group_id, book_id);

CREATE FUNCTION remove_unplaced_bookmark() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM bookmarks
  WHERE id = OLD.bookmark_id
    AND NOT EXISTS (SELECT 1 FROM bookmark_placements WHERE bookmark_id = OLD.bookmark_id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER bookmark_placement_removed
AFTER DELETE ON bookmark_placements
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION remove_unplaced_bookmark();
