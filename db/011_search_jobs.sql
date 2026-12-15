ALTER TABLE book_search_index
  DROP CONSTRAINT book_search_index_pkey,
  ADD COLUMN kind text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','metadata')),
  ADD COLUMN revision bigint NOT NULL DEFAULT 1,
  ADD COLUMN profile text,
  ADD COLUMN dimensions integer CHECK (dimensions > 0),
  ADD COLUMN fingerprint text,
  ADD COLUMN embedding vector,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN lease_token uuid,
  ADD PRIMARY KEY (book_id,kind),
  ADD CHECK (embedding IS NULL OR (kind='metadata' AND fingerprint IS NOT NULL AND
    profile IS NOT NULL AND dimensions IS NOT NULL AND vector_dims(embedding)=dimensions));

-- Legacy addresses and FTS documents are valid, but vector(8) has no model identity.
ALTER TABLE search_fragments ALTER COLUMN embedding TYPE vector USING embedding::vector;
UPDATE search_fragments SET embedding=NULL WHERE embedding IS NOT NULL;
ALTER TABLE search_fragments
  ADD COLUMN fingerprint text,
  ADD COLUMN profile text,
  ADD COLUMN dimensions integer CHECK (dimensions > 0),
  ADD CHECK (embedding IS NULL OR (profile IS NOT NULL AND fingerprint IS NOT NULL AND
    dimensions IS NOT NULL AND vector_dims(embedding)=dimensions));

UPDATE book_search_index SET status='pending';
INSERT INTO book_search_index (book_id,kind)
SELECT b.id, k.kind FROM books b CROSS JOIN (VALUES ('text'),('metadata')) AS k(kind)
ON CONFLICT (book_id,kind) DO NOTHING;
CREATE INDEX search_pending_jobs ON book_search_index (next_attempt_at NULLS FIRST,book_id,kind)
  WHERE status='pending';

CREATE FUNCTION search_clean(value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT normalize(btrim(regexp_replace(coalesce(value,''),'[[:space:]]+',' ','g')), NFC)
$$;

CREATE FUNCTION search_tags(tags text[]) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY(SELECT DISTINCT search_clean(tag) COLLATE "C" FROM unnest(tags) AS tag
               WHERE search_clean(tag) <> '' ORDER BY 1)
$$;

CREATE FUNCTION invalidate_search_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (search_clean(OLD.title),search_clean(OLD.author),search_clean(OLD.description),search_tags(OLD.tags))
     IS DISTINCT FROM
     (search_clean(NEW.title),search_clean(NEW.author),search_clean(NEW.description),search_tags(NEW.tags)) THEN
    INSERT INTO book_search_index (book_id,kind) VALUES (NEW.id,'metadata')
    ON CONFLICT (book_id,kind) DO UPDATE SET revision=book_search_index.revision+1,
      status='pending', fingerprint=NULL, embedding=NULL, attempts=0,
      next_attempt_at=NULL, lease_until=NULL, lease_token=NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER search_metadata_changed AFTER UPDATE OF title,author,description,tags ON books
FOR EACH ROW EXECUTE FUNCTION invalidate_search_metadata();

CREATE FUNCTION invalidate_search_text() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.book_id,OLD.plain_text,OLD.ordinal)
     IS NOT DISTINCT FROM (NEW.book_id,NEW.plain_text,NEW.ordinal) THEN
    RETURN NULL;
  END IF;
  -- Initial section inserts precede scheduling. Never recreate jobs during a cascade.
  UPDATE book_search_index SET revision=revision+1, status='pending', attempts=0,
    next_attempt_at=NULL, lease_until=NULL, lease_token=NULL
    WHERE kind='text' AND book_id IN (OLD.book_id, NEW.book_id);
  RETURN NULL;
END $$;

CREATE TRIGGER search_text_changed AFTER INSERT OR DELETE OR UPDATE OF plain_text,book_id,ordinal ON sections
FOR EACH ROW EXECUTE FUNCTION invalidate_search_text();
