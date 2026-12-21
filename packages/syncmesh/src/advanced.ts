/**
 * The storage pieces a server and a device are still handed, under the names they have today.
 * Each goes from an app's sight when its step of plan/api-redesign.md section 13 lands.
 *
 * @module
 */
export { sqliteReplica, syncedColumns } from "@syncmesh/drizzle";
export { postgres, sqlIdempotency, sqlite } from "@syncmesh/procedures";
