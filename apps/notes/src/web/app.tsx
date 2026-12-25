import { useSyncExternalStore } from "react";
import { SyncProvider, useStatus } from "syncmesh/react";

import { authClient } from "./auth-client.js";
import { Notes } from "./notes.js";
import { Organizations } from "./organizations.js";
import { SignIn } from "./sign-in.js";
import { client } from "./sync.js";

const activeOrganization = () => client.active.get()["organizationId"];

/** Who is signed in decides what is on screen; which organization this tab works in decides the rest. */
export function App() {
  const session = authClient.useSession();
  // this tab's own choice: another tab of the same person may be working somewhere else
  const active = useSyncExternalStore(client.active.subscribe, activeOrganization);

  if (session.isPending) return <p>Loading…</p>;
  if (session.data === null) return <SignIn />;

  return (
    <main>
      <Organizations user={session.data.user} active={active} />
      {active === undefined ? (
        <p>Create or choose an organization to start.</p>
      ) : (
        <SyncProvider
          client={client}
          fallback={<p>Opening this device's copy…</p>}
          signedOut={<Ended />}
        >
          <Notes />
        </SyncProvider>
      )}
    </main>
  );
}

/** Drawn while the server refuses this device: why, in the client's own sentence. */
function Ended() {
  return <p role="status">{useStatus(client).message}</p>;
}
