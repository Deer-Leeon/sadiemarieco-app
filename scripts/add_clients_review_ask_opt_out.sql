-- Client reply REVIEWED stops future Google review asks.
-- Clients with no recorded star rating are asked again after every visit.

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS review_ask_opted_out BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS review_ask_opted_out_at TIMESTAMPTZ NULL;

UPDATE clients
SET review_request_pending = TRUE
WHERE google_review_stars IS NULL
  AND review_ask_opted_out IS NOT TRUE;

COMMENT ON COLUMN clients.review_request_pending IS
  'When TRUE, the post-visit text asks for a Google review after every visit until the client replies REVIEWED or a star rating is saved. Sending the text does not clear this flag.';

COMMENT ON COLUMN clients.review_ask_opted_out IS
  'TRUE after the client texts REVIEWED to the studio number. Stops automatic Google review asks.';

COMMENT ON COLUMN clients.review_ask_opted_out_at IS
  'When the client first texted REVIEWED.';
