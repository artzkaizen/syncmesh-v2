/**
 * The wiring a browser tab still does by hand, all of it, in this one file. Nothing here is the
 * app's own and no component imports it: `sync.ts` and `auth-client.ts` do.
 *
 * What removes each part (plan/api-redesign.md, section 13):
 * - the worker and the link to it: step 4, when `createClient` from "syncmesh" starts the worker;
 * - asking which device is the server, and telling the worker that the session changed: step 3,
 *   when the client enrols by itself and `syncmeshClient(client)` is better-auth's plugin;
 * - setting the active organization from the session: step 3, when it arrives with the access.
 */
import {
  connectClient,
  fetchSyncConfig,
  laterLink,
  openMeshLink,
  type ConnectClientOptions,
  type Router,
} from "syncmesh/internal";

type Options<R extends Router> = Pick<ConnectClientOptions<R>, "schema" | "procedures"> & {
  readonly url: string;
};

const startWorker = () =>
  new Worker(new URL("./mesh-worker.ts", import.meta.url), { type: "module" });

/** What better-auth's session store holds, as far as this file reads it. */
interface SessionReading {
  readonly data: { readonly session: { readonly activeOrganizationId?: string | null } } | null;
  readonly isPending: boolean;
}

/** Whoever follows the session: set once the client exists. */
let sessionChanged = (_reading: SessionReading): void => undefined;

/** A tab's client: the procedures, answered by the worker that holds this origin's copy. */
export function openTabClient<R extends Router>(options: Options<R>) {
  // which device is the server's own: what a write's `accepted` is read from
  let server: Awaited<ReturnType<typeof fetchSyncConfig>> | undefined;
  const learnServer = async (): Promise<void> => {
    server = await fetchSyncConfig();
  };
  void learnServer();
  const client = connectClient({
    ...options,
    link: laterLink(openMeshLink({ worker: startWorker })),
    server: () => (server?.isOk() === true ? server.value.issuer : undefined),
  });
  const worker = new BroadcastChannel("notes-session");
  let working: string | null | undefined;
  sessionChanged = (reading) => {
    if (reading.isPending) return;
    const organizationId = reading.data?.session.activeOrganizationId ?? undefined;
    client.active.set(organizationId === undefined ? {} : { organizationId });
    // the worker enrols this device for whoever is signed in and the organization they chose
    if (working !== organizationId || reading.data === null) worker.postMessage("changed");
    working = organizationId;
  };
  return client;
}

/**
 * Keeps the client in step with who is signed in and which organization they are working in.
 *
 * @param atoms - better-auth's stores, `authClient.$store.atoms`; `session` is the one read.
 */
export const followSession = (
  atoms: Readonly<
    Record<
      string,
      { readonly subscribe: (listener: (reading: SessionReading) => void) => () => void }
    >
  >,
): void => void atoms["session"]?.subscribe((reading) => sessionChanged(reading));
