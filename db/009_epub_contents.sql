ALTER TABLE toc
  ADD COLUMN text_offset integer NOT NULL DEFAULT 0 CHECK (text_offset >= 0),
  ADD COLUMN depth integer NOT NULL DEFAULT 0 CHECK (depth >= 0);

ALTER TABLE book_upload_draft_toc
  ADD COLUMN text_offset integer NOT NULL DEFAULT 0 CHECK (text_offset >= 0),
  ADD COLUMN depth integer NOT NULL DEFAULT 0 CHECK (depth >= 0);
