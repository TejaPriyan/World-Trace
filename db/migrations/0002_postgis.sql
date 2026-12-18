-- requires-extension: postgis
--
-- Optional spatial index. The migration runner applies this file only when the PostGIS extension is available on the
-- server, and says so when it skips it. The application works without it: it never queries by geometry itself. The
-- column exists so the stored records can be queried spatially, for example
--   SELECT id, title FROM wt_records WHERE geom && ST_MakeEnvelope(68, 6, 98, 37, 4326);
--
-- `geom` is kept in step with the bounds columns by a trigger, so the application's writes do not change.

CREATE EXTENSION IF NOT EXISTS postgis;

ALTER TABLE wt_records ADD COLUMN geom geometry(Geometry, 4326);

CREATE FUNCTION wt_records_set_geom() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.min_lon IS NULL OR NEW.min_lat IS NULL OR NEW.max_lon IS NULL OR NEW.max_lat IS NULL THEN
    NEW.geom := NULL;
  ELSIF NEW.min_lon = NEW.max_lon AND NEW.min_lat = NEW.max_lat THEN
    NEW.geom := ST_SetSRID(ST_MakePoint(NEW.min_lon, NEW.min_lat), 4326);
  ELSE
    NEW.geom := ST_MakeEnvelope(NEW.min_lon, NEW.min_lat, NEW.max_lon, NEW.max_lat, 4326);
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER wt_records_geom_trg
  BEFORE INSERT OR UPDATE OF min_lon, min_lat, max_lon, max_lat ON wt_records
  FOR EACH ROW EXECUTE FUNCTION wt_records_set_geom();

-- Rows written before this migration: touch the bounds so the trigger fills `geom`.
UPDATE wt_records SET min_lon = min_lon;

CREATE INDEX wt_records_geom_gist ON wt_records USING gist (geom);
