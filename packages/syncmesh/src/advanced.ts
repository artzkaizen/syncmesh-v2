/**
 * The storage pieces a device is still handed, under the names they have today. Each goes from
 * an app's sight when its step of plan/api-redesign.md section 13 lands; a server's went with
 * `database` (step 5).
 *
 * @module
 */
export { sqliteReplica, syncedColumns } from "@syncmesh/drizzle";
export { sqlite } from "@syncmesh/procedures";
