import { SyncProvider } from "syncmesh/react";

import { authClient } from "./auth-client.js";
import { Notes } from "./notes.js";
import { Organizations } from "./organizations.js";
import { SignIn } from "./sign-in.js";
import { client } from "./sync.js";

/** Who is signed in decides what is on screen; which organization decides what is synced. */
export function App() {
  const session = authClient.useSession();
  const organization = authClient.useActiveOrganization();

  if (session.isPending) return <p>Loading…</p>;
  if (session.data === null) return <SignIn />;
  const { user } = session.data;

  return (
    <main>
      <Organizations user={user} active={organization.data ?? undefined} />
      {organization.data === null || organization.data === undefined ? (
        <p>Create or choose an organization to start.</p>
      ) : (
        <SyncProvider client={client} fallback={<p>Opening this device's copy…</p>}>
          <Notes organization={organization.data} />
        </SyncProvider>
      )}
    </main>
  );
}
