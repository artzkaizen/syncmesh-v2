import type { Write } from "syncmesh";

import { useState } from "react";
import { useCan, useQuery, useStatus, useWrite } from "syncmesh/react";

import { api, client } from "./sync.js";

interface Props {
  readonly organization: { readonly name: string };
}

/**
 * One organization's notes, read from this device's own copy. The list is live: a note written
 * on any device of any member appears here when it arrives. Nothing is fetched because this
 * rendered, and nothing is written except by a person pressing a button.
 */
export function Notes({ organization }: Props) {
  const notes = useQuery(api.notes.list());
  const status = useStatus(client);
  const [failure, setFailure] = useState<string>();
  // the last note written here, kept for what has happened to it since
  const [last, setLast] = useState<Write<{ id: string }>>();
  const sent = useWrite(last);

  const add = async (form: FormData) => {
    const written = await api.notes.add({
      id: crypto.randomUUID(),
      body: String(form.get("body")),
    });
    setFailure(written.isErr() ? written.error.message : undefined);
    if (written.isOk()) setLast(written.value);
  };
  const remove = async (id: string) => {
    const removed = await api.notes.remove({ id });
    setFailure(removed.isErr() ? removed.error.message : undefined);
  };

  return (
    <section aria-label={`${organization.name} notes`}>
      <p aria-label="Sync" title={status.message}>
        {status.state}
      </p>
      <form action={add} aria-label="New note">
        <input name="body" placeholder="Write a note" required />
        <button type="submit">Add</button>
      </form>
      {failure === undefined ? null : <p role="alert">{failure}</p>}
      {sent === undefined ? null : (
        <p aria-label="Last write" title={sent.reason?.message}>
          {sent.server}
        </p>
      )}
      {notes.isPending ? (
        <p>Loading…</p>
      ) : (
        <ul>
          {notes.data.map((note) => (
            <Note key={note.id} note={note} onRemove={remove} />
          ))}
        </ul>
      )}
    </section>
  );
}

interface NoteProps {
  readonly note: { readonly id: string; readonly body: string; readonly authorName: string };
  readonly onRemove: (id: string) => Promise<void>;
}

/** One note. The delete button is drawn only for a member whose role the schema lets delete. */
function Note({ note, onRemove }: NoteProps) {
  const mayRemove = useCan(api.notes.remove.can({ id: note.id }));
  return (
    <li>
      <span>{note.body}</span> <small>{note.authorName}</small>
      {mayRemove ? (
        <button type="button" onClick={() => onRemove(note.id)}>
          Delete
        </button>
      ) : null}
    </li>
  );
}
