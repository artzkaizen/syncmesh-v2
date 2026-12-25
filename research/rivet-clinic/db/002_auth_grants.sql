-- Run as clinic_auth after Better Auth's migration. The app reads membership and names; it never writes them.
GRANT SELECT ON "member", "organization" TO clinic_app;
GRANT SELECT (id, name, email) ON "user" TO clinic_app;
GRANT REFERENCES ON "organization", "user" TO clinic_owner;
