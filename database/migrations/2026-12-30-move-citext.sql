-- Moves the citext extension out of the public schema (Supabase security
-- advisor: "Extension in Public"). Run once on the live database, by hand or
-- with the Supabase migration tool. Not run by server/migrate.js.
--
-- The app's database login (popnic_app) must find citext's case-insensitive
-- operators on its search_path, or email matching would turn case-sensitive.
-- So the role gets USAGE on the extensions schema and a search_path that
-- includes it, in the same transaction.
BEGIN;
CREATE SCHEMA IF NOT EXISTS extensions;
ALTER EXTENSION citext SET SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO popnic_app;
ALTER ROLE popnic_app SET search_path = public, extensions;
COMMIT;

-- Check afterwards, connected as popnic_app: an admin's email typed in capitals
-- must still match (count 1), e.g.
--   SELECT count(*) FROM app_user WHERE email = 'ADMIN@EXAMPLE.COM';
