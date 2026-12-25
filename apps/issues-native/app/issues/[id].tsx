import { useDeleted } from "@syncmesh/issues";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useLayoutEffect, useMemo, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, ScrollView } from "react-native";
import { useQuery } from "syncmesh/react";

import { useAfterTransition } from "../../src/after-transition";
import { attempt } from "../../src/attempt";
import { Absent } from "../../src/issue-absent";
import {
  Composer,
  Description,
  HeaderActions,
  Properties,
  Thread,
  TitleBlock,
} from "../../src/issue-parts";
import { useIssuePicker } from "../../src/issue-picker";
import { useIssueWrites } from "../../src/issue-writes";
import { sawCommit, sawRender } from "../../src/nav-timing";
import { PickerSheet } from "../../src/picker-sheet";
import { api } from "../../src/sync";
import { SyncNote } from "../../src/sync-note";

/**
 * One issue, and every control that writes to it.
 *
 * Every control here is a **statement**: touching it commits locally and returns, and the screen
 * redraws because the live query underneath re-runs — not because the control awaited anything.
 * That is the whole difference a local-first app is judged on, and it is most obvious with the
 * network off: the status moves the instant it is pressed, on a phone that may not see another
 * device for hours.
 *
 * **This screen used to be read-only in all but one field.** Status could be set; priority was a
 * chip that did nothing; assignee, labels, title, description, comments and delete had no control
 * at all, which made a tracker into a viewer. The procedures for all of them already existed.
 */
export default function IssueScreen() {
  // before any hook that could block: this is the instant the transition stopped waiting on JS
  sawRender();
  const { id } = useLocalSearchParams<{ id: string }>();
  return <Detail id={id} />;
}

function Detail({ id }: { readonly id: string }) {
  const router = useRouter();
  const found = useQuery(api.issues.get({ id }));
  const row = found.data[0];

  const people = useQuery(api.members.list());
  const labels = useQuery(api.labels.list({}));
  const teams = useQuery(api.teams.list());
  const attached = useQuery(api.issues.labels({ issueId: id }));
  const thread = useQuery(api.comments.forIssue({ issueId: id }));

  // a layout effect rather than an effect: this must run in the commit phase, which is the stage
  // being measured — `useEffect` fires after paint and would fold the two spans into one
  useLayoutEffect(sawCommit, []);

  /**
   * Whether the picker may mount yet — false until this screen's push animation is over.
   *
   * A bottom sheet is a full-window native overlay with its own gesture detector, and mounting one
   * is not free: with four of them here the screen cost **557ms of native mount**, measured with
   * and without — `commit→paint` 661ms against 104ms, the push transition held off until 731ms
   * against 132ms — and none of it was JavaScript, because the thread went idle 8ms after the
   * commit and then nothing drew. There is one sheet now, which is a quarter of that, and it is
   * still worth not paying on the tap: the screen arrives in ~130ms, the sheet arrives while the
   * person is still reading it, and a pill pressed before then still opens, because `PickerSheet`
   * stages its own mount for exactly that case.
   */
  const warm = useAfterTransition();
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");

  const personOf = useMemo(
    () => new Map(people.data.map((person) => [person.id, person])),
    [people.data],
  );
  const attachedIds = useMemo(
    () => new Set(attached.data.map((join) => join.labelId)),
    [attached.data],
  );
  /**
   * The labels on this issue, as labels.
   *
   * `issues.labels` returns the *join* rows — `issueId`, `labelId`, who attached it — and not the
   * label's name or colour, which live on the label table this screen already has loaded. Joining
   * here rather than adding a procedure keeps the read a plain index lookup on a catalog of ten.
   */
  const attachedLabels = useMemo(
    () => labels.data.filter((label) => attachedIds.has(label.id)),
    [attachedIds, labels.data],
  );

  const deleted = useDeleted(id, found.data);
  const picks = useIssueWrites(id, attachedIds);
  const { answered, ask, asking, sheet } = useIssuePicker({
    attachedIds,
    labels: labels.data,
    people: people.data,
    picks,
    row,
  });

  if (row === undefined) return <Absent deleted={deleted} settled={found.answered === "settled"} />;

  const teamKey = teams.data.find((team) => team.id === row.teamId)?.key ?? "???";
  const assignee = row.assigneeId === null ? undefined : personOf.get(row.assigneeId);
  const identifier = `${teamKey}-${row.number === null ? "•" : String(row.number)}`;

  const post = () => {
    const body = draft.trim();
    if (body === "") return;
    // cleared first: the write is local and synchronous enough that waiting to clear the box shows
    // a visible flash of the text you already sent
    setDraft("");
    void attempt(
      "The comment",
      api.comments.post({
        issueId: id,
        body,
      }),
    );
  };

  const saveEdits = () => {
    setEditing(false);
    void attempt(
      "The edit",
      api.issues.edit({
        id,
        title: title.trim() === "" ? undefined : title.trim(),
        description,
      }),
    );
  };

  const confirmDelete = () =>
    Alert.alert("Delete issue", `${identifier} goes from every device that has it.`, [
      { style: "cancel", text: "Cancel" },
      {
        onPress: () => {
          // the screen leaves first: this row is what it is drawing, and deleting underneath it
          // would put "that issue is not on this device" on screen as the last thing you saw
          router.back();
          void attempt("The delete", api.issues.remove({ id }));
        },
        style: "destructive",
        text: "Delete",
      },
    ]);

  const startEditing = () => {
    setTitle(row.title);
    setDescription(row.description);
    setEditing(true);
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      className="flex-1"
      // the composer is pinned to the bottom, so the keyboard must lift it rather than cover it
      keyboardVerticalOffset={Platform.OS === "ios" ? 96 : 0}
    >
      <Stack.Screen
        options={{
          headerRight: () => <HeaderActions onDelete={confirmDelete} onEdit={startEditing} />,
          title: identifier,
        }}
      />

      <ScrollView className="flex-1" contentContainerStyle={{ gap: 20, padding: 16 }}>
        <TitleBlock
          editing={editing}
          identifier={identifier}
          onTitle={setTitle}
          saved={row.title}
          title={title}
        />
        <Properties
          assignee={assignee}
          labels={attachedLabels}
          onAsk={ask}
          priority={row.priority}
          status={row.status}
        />
        <Description
          description={description}
          editing={editing}
          onCancel={() => setEditing(false)}
          onDescription={setDescription}
          onSave={saveEdits}
          saved={row.description}
        />
        <SyncNote sync={row.sync} />
        <Thread notes={thread.data} personOf={personOf} />
      </ScrollView>

      <Composer draft={draft} onDraft={setDraft} onSend={post} />

      <PickerSheet {...asking} isOpen={sheet.open} onOpenChange={answered} warm={warm} />
    </KeyboardAvoidingView>
  );
}
