CREATE TABLE book_upload_drafts (
  id UUID PRIMARY KEY,
  session_hash BYTEA NOT NULL CHECK (octet_length(session_hash) = 32),
  title TEXT NOT NULL,
  author TEXT,
  year INTEGER,
  description TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX book_upload_drafts_expires_idx
  ON book_upload_drafts (expires_at);

CREATE TABLE book_upload_draft_sections (
  draft_id UUID NOT NULL REFERENCES book_upload_drafts (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  title TEXT,
  plain_text TEXT NOT NULL,
  safe_html TEXT NOT NULL,
  PRIMARY KEY (draft_id, ordinal)
);

CREATE TABLE book_upload_draft_images (
  draft_id UUID NOT NULL REFERENCES book_upload_drafts (id) ON DELETE CASCADE,
  section_ordinal INTEGER,
  source_path TEXT NOT NULL CHECK (btrim(source_path) <> ''),
  media_type TEXT NOT NULL CHECK (btrim(media_type) <> ''),
  content BYTEA NOT NULL,
  PRIMARY KEY (draft_id, source_path),
  FOREIGN KEY (draft_id, section_ordinal)
    REFERENCES book_upload_draft_sections (draft_id, ordinal) ON DELETE CASCADE
);

CREATE TABLE book_upload_draft_toc (
  draft_id UUID NOT NULL REFERENCES book_upload_drafts (id) ON DELETE CASCADE,
  section_ordinal INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  title TEXT NOT NULL CHECK (btrim(title) <> ''),
  anchor TEXT,
  PRIMARY KEY (draft_id, ordinal),
  FOREIGN KEY (draft_id, section_ordinal)
    REFERENCES book_upload_draft_sections (draft_id, ordinal) ON DELETE CASCADE
);
