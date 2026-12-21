import { authClient } from "./auth-client.js";

interface Props {
  readonly user: { readonly name: string };
  readonly active: { readonly id: string; readonly name: string } | undefined;
}

/** The organizations this person belongs to. Choosing one is choosing what this device syncs. */
export function Organizations({ user, active }: Props) {
  const organizations = authClient.useListOrganizations();

  const choose = (organizationId: string) => authClient.organization.setActive({ organizationId });
  const create = async (form: FormData) => {
    const name = String(form.get("name"));
    const slug = `${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}-${crypto.randomUUID().slice(0, 6)}`;
    const created = await authClient.organization.create({ name, slug });
    if (created.data) await choose(created.data.id);
  };
  return (
    <header>
      <span>{user.name}</span>
      <select
        aria-label="Organization"
        value={active?.id ?? ""}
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
