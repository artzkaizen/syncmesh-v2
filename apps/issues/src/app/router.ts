import { createRouter } from "@tanstack/react-router";

import { routeTree } from "../routeTree.gen.js";

/**
 * The router. It reads the address bar and nothing else, and sits inside `<Workspace>`.
 *
 * Nothing is preloaded: every screen reads this browser's own copy, so there is nothing to fetch
 * ahead of a click.
 */
export const router = createRouter({ routeTree, defaultPreload: false });

/**
 * What makes `to`, `params` and `search` typed at every call site rather than strings that are
 * checked by running the app. Without this declaration `navigate({ to: "/issues/$issueId" })` is
 * as good as `navigate({ to: "/isues/$issueId" })`.
 */
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
