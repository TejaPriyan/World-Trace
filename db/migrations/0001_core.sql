-- WORLDTRACE core schema. Plain PostgreSQL (13 or newer): nothing here needs an extension.
--
-- One table holds the unified records the server has served. `data` is the record exactly as the API returned it
-- (minus the provider's original fields), so a stored copy and a live copy have the same shape. The searchable and
-- filterable fields are also real columns. The longitude/latitude columns are the bounds of the record's geometry:
-- for a point, min = max.
--
-- Rows are copies with the time they were fetched, never "current" values. Reading one back keeps its fetched_at, so
-- a stored record cannot pass as fresher than it is.

CREATE TABLE wt_records (
  id            text PRIMARY KEY,                 -- "<source id>:<provider's id>", the same id the API uses
  source_id     text NOT NULL,
  category      text NOT NULL,
  title         text NOT NULL,
  summary       text,
  min_lon       double precision,
  min_lat       double precision,
  max_lon       double precision,
  max_lat       double precision,
  observed_at   timestamptz,                      -- when the provider says it was observed or happened
  published_at  timestamptz,                      -- when the provider published it
  fetched_at    timestamptz NOT NULL,             -- when WORLDTRACE fetched this copy
  trust         text NOT NULL,                    -- how it was obtained (observed, provider reported, satellite detected ...)
  data          jsonb NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wt_records_lon_range CHECK (min_lon IS NULL OR (min_lon >= -180 AND max_lon <= 180 AND min_lon <= max_lon)),
  CONSTRAINT wt_records_lat_range CHECK (min_lat IS NULL OR (min_lat >= -90 AND max_lat <= 90 AND min_lat <= max_lat))
);

CREATE INDEX wt_records_category_observed ON wt_records (category, observed_at DESC NULLS LAST);
CREATE INDEX wt_records_source_fetched ON wt_records (source_id, fetched_at DESC);
CREATE INDEX wt_records_last_seen ON wt_records (last_seen_at);

COMMENT ON TABLE wt_records IS 'Unified WORLDTRACE records as served, with the time each copy was fetched. Copies, not current values.';
COMMENT ON COLUMN wt_records.data IS 'The record as the API returned it, without the provider''s original fields.';
