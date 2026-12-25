import { authClient } from "./auth-client.js";
import { client } from "./sync.js";

interface Props {
  readonly user: { readonly name: string };
  /** The organization this tab is working in. */
  readonly active: string | undefined;
}

/** The organizations this person belongs to. Choosing one is choosing what this tab works in. */
export function Organizations({ user, active }: Props) {
  const organizations = authClient.useListOrganizations();

  // works with no connection: the auth library is told when a request gets through
  const choose = (organizationId: string) => client.active.set({ organizationId });
  const create = async (form: FormData) => {
    const name = String(form.get("name"));
    const slug = `${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}-${crypto.randomUUID().slice(0, 6)}`;
    const created = await authClient.organization.create({ name, slug });
    if (created.data) choose(created.data.id);
  };
  return (
    <header>
      <span>{user.name}</span>
      <select
        aria-label="Organization"
        value={active ?? ""}
        onChange={(event) => choose(event.target.value)}
      >
        <option value="" disabled>
          Choose an organization
        </option>
        {(organizations.data ?? []).map((organization) => (
          <option key={organization.id} value={organization.id}>
            {organization.name}
          </option>
        ))}
      </select>
      <form action={create} aria-label="New organization">
        <input name="name" placeholder="New organization" required />
        <button type="submit">Create</button>
      </form>
      <button type="button" onClick={() => authClient.signOut()}>
        Sign out
      </button>
    </header>
  );
}
