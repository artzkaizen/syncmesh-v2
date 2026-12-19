import { authClient } from "./auth-client.js";
import { mesh } from "./mesh.js";
import { Notes } from "./notes.js";
import { Organizations } from "./organizations.js";
import { SignIn } from "./sign-in.js";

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
        <mesh.Provider
          whileOpening={<p>Opening this device's copy…</p>}
          whenUnavailable={(error) => <p role="alert">{error.message}</p>}
        >
          <Notes organization={organization.data} />
        </mesh.Provider>
      )}
    </main>
  );
}
