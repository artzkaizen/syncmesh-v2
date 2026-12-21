/**
 * better-auth for the one-option server and the client that enrols by itself: `betterAuthAdapter`
 * for `createServer({ auth })`, and `syncmeshClient` for `createAuthClient({ plugins })`. Safe to
 * import from a browser bundle: nothing here loads better-auth's server.
 *
 * @module
 */
export type { BetterAuth, BetterAuthAdapterOptions, BetterAuthUser } from "./adapter.js";
export { betterAuthAdapter } from "./adapter.js";
export type { FollowingClient, SyncmeshClientOptions } from "./client-plugin.js";
export { syncmeshClient } from "./client-plugin.js";
