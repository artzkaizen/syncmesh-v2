/**
 * Has a Postgres database audit the check every write of a server's data makes
 * (plan/decisions/D55.md): a trigger on each table refuses a write by a transaction that did not
 * ask first whether its run owns the database, and so is a table made by one. Run on a database
 * before anything of syncmesh's is in it, by a superuser. The sequence `unowned` counts what was
 * refused, outside the transaction, so a refusal somebody swallowed is still seen.
 *
 * @param tables The app's tables that exist already.
 *
 * @example
 * for (const statement of auditRuns(["notes"])) await sql.unsafe(statement);
 */
export const auditRuns = (tables: readonly string[] = []): readonly string[] => [
  "CREATE SEQUENCE unowned MINVALUE 0 START 0",
  `CREATE FUNCTION audit_run() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF current_setting('syncmesh.run', true) IS DISTINCT FROM (SELECT run FROM syncmesh.owner) THEN
       PERFORM nextval('public.unowned');
       RAISE EXCEPTION 'a write to % did not check its run', TG_TABLE_NAME;
     END IF;
     RETURN NULL;
   END $$`,
  `CREATE FUNCTION audit_tables() RETURNS event_trigger LANGUAGE plpgsql AS $$
   DECLARE made record;
   BEGIN
     FOR made IN SELECT c.oid::regclass AS name, c.relname, n.nspname
       FROM pg_event_trigger_ddl_commands() d
       JOIN pg_class c ON c.oid = d.objid AND c.relkind = 'r'
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE d.command_tag = 'CREATE TABLE' AND n.nspname NOT LIKE 'pg_temp%' LOOP
       CONTINUE WHEN made.nspname = 'syncmesh' AND made.relname = 'owner';
       IF current_setting('syncmesh.run', true) IS DISTINCT FROM (SELECT run FROM syncmesh.owner) THEN
         PERFORM nextval('public.unowned');
         RAISE EXCEPTION 'the table % was made without checking its run', made.name;
       END IF;
       CONTINUE WHEN EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = made.name AND t.tgname = 'audit_run');
       EXECUTE format('${attach("%s")}', made.name);
     END LOOP;
   END $$`,
  ...tables.map(attach),
  "CREATE EVENT TRIGGER audit_tables ON ddl_command_end WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION audit_tables()",
];

function attach(table: string): string {
  return `CREATE TRIGGER audit_run BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public.audit_run()`;
}

/**
 * What the audit has to say: how many writes it refused, and the tables of syncmesh's schema and
 * the app's it does not watch, beside the owner's own row.
 */
export const AUDITED = `SELECT (SELECT CASE WHEN is_called THEN last_value + 1 ELSE 0 END FROM public.unowned)::int AS refused,
  COALESCE((SELECT string_agg(c.oid::regclass::text, ', ' ORDER BY c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname IN ('syncmesh', 'public') AND c.oid::regclass::text <> 'syncmesh.owner'
      AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'audit_run')), '') AS unwatched`;
