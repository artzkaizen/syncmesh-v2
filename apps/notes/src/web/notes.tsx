import { useCan, useLiveQuery } from "@syncmesh/react";
import { useState } from "react";

import { mesh } from "./mesh.js";

interface Props {
  readonly organization: { readonly id: string; readonly name: string };
}

/**
 * One organization's notes, read from this device's own copy. The list is live: a note written
 * on any device of any member appears here when it arrives. Nothing is fetched because this
 * rendered, and nothing is written except by a person pressing a button.
 */
export function Notes({ organization }: Props) {
  const { api } = mesh;
  const organizationId = organization.id;
  const notes = useLiveQuery(api.notes.list({ organizationId }));
  const status = mesh.useStatus();
  const [failure, setFailure] = useState<string>();

  const add = async (form: FormData) => {
    const written = await api.notes.add({
      organizationId,
      id: crypto.randomUUID(),
      body: String(form.get("body")),
    }).committed;
    setFailure(written.isErr() ? written.error.message : undefined);
  };

  return (
    <section aria-label={`${organization.name} notes`}>
      <p aria-label="Sync">{status.health}</p>
      <form action={add} aria-label="New note">
        <input name="body" placeholder="Write a note" required />
        <button type="submit">Add</button>
      </form>
      {failure === undefined ? null : <p role="alert">{failure}</p>}
      {notes.isPending ? (
        <p>Loading…</p>
      ) : (
        <ul>
          {notes.data.map((note) => (
            <Note key={note.id} organizationId={organizationId} note={note} />
          ))}
        </ul>
      )}
    </section>
  );
}

interface NoteProps {
  readonly organizationId: string;
  readonly note: { readonly id: string; readonly body: string; readonly authorName: string };
}

/** One note. The delete button is drawn only for a member whose role the schema lets delete. */
function Note({ organizationId, note }: NoteProps) {
  const { api } = mesh;
  const mayRemove = useCan(api.notes.remove.can({ organizationId, id: note.id }));
  return (
    <li>
      <span>{note.body}</span> <small>{note.authorName}</small>
      {mayRemove ? (
        <button
          type="button"
          onClick={() => void api.notes.remove({ organizationId, id: note.id })}
        >
          Delete
        </button>
      ) : null}
    </li>
  );
}
