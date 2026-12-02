ALTER TABLE requests
  DROP CONSTRAINT requests_status_check;

UPDATE requests
SET status = 'in_progress'
WHERE status = 'accepted';

ALTER TABLE requests
  ADD CONSTRAINT requests_status_check
  CHECK (status IN ('pending', 'in_progress', 'rejected', 'fulfilled'));

ALTER TABLE requests
  ADD COLUMN book_id BIGINT REFERENCES books (id) ON DELETE SET NULL;

CREATE INDEX requests_status_created_idx
  ON requests (status, created_at, id);
