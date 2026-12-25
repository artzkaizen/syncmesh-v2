-- Run once as a superuser. Three roles, so no single credential can do everything.
CREATE ROLE clinic_owner LOGIN PASSWORD 'change-me';  -- runs migrations, owns the app tables
CREATE ROLE clinic_auth  LOGIN PASSWORD 'change-me';  -- Better Auth only; owns its tables
CREATE ROLE clinic_app   LOGIN PASSWORD 'change-me';  -- the server and the actors; RLS applies
GRANT CREATE ON SCHEMA public TO clinic_owner, clinic_auth;
CREATE EXTENSION IF NOT EXISTS btree_gist;             -- lets one EXCLUDE mix text "=" with range "&&"
