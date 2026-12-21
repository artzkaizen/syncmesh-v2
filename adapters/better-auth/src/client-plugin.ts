import type { ActivePartitions } from "@syncmesh/procedures";
import type { BetterAuthClientPlugin } from "better-auth/client";

/** The syncmesh client as better-auth's plugin steers it: any client `createClient` returns. */
export interface FollowingClient {
  readonly auth: { readonly refresh: () => Promise<void> };
  readonly active: {
    readonly get: () => ActivePartitions;
    readonly subscribe: (listener: () => void) => () => void;
  };
}

export interface SyncmeshClientOptions {
  /** The partition a better-auth organization is, by its name. Default `"organization"`. */
  readonly organization?: { readonly name: string };
}

const SET_ACTIVE = "/organization/set-active";

/**
 * better-auth's client plugin for a syncmesh client. Whenever the auth client changes something
 * on the server (a sign-in, a sign-out, an organization made or left), the client asks the server
 * again who it is. And when `client.active.set(…)` moves to another organization, the plugin
 * tells better-auth, at once or as soon as a request gets through.
 *
 * @example
 * export const authClient = createAuthClient({
 *   plugins: [organizationClient(), syncmeshClient(client)],
 * });
 */
export const syncmeshClient = (client: FollowingClient, options: SyncmeshClientOptions = {}) => {
  const field = `${options.organization?.name ?? "organization"}Id`;
  /** The organization better-auth was last told is active, and one it has yet to be told. */
  let told: string | undefined;
  let owed: string | undefined;
  let tell = (): void => undefined;
  const refresh = (): void => void client.auth.refresh().catch(() => undefined);
  return {
    id: "syncmesh",
    fetchPlugins: [
      {
        id: "syncmesh",
        name: "syncmesh",
        hooks: {
          onSuccess: (context) => {
            // a request that read something changed nothing on the server
            if ((context.request.method ?? "GET").toUpperCase() === "GET") return;
            // what the device asks for next already follows this tab's choice
            if (!String(context.request.url).includes(SET_ACTIVE)) refresh();
            tell();
          },
        },
      },
    ],
    getActions: ($fetch) => {
      tell = () => {
        const organizationId = owed;
        if (organizationId === undefined || organizationId === told) return;
        owed = undefined;
        $fetch(SET_ACTIVE, { method: "POST", body: { organizationId } }).then(
          (answered) => {
            if (answered.error === null) told = organizationId;
            // not through yet: told again when the next request is
            else owed ??= organizationId;
          },
          () => (owed ??= organizationId),
        );
      };
      client.active.subscribe(() => {
        owed = client.active.get()[field];
        tell();
      });
      return {};
    },
  } satisfies BetterAuthClientPlugin;
};
