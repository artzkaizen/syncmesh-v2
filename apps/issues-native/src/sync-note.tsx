import type { RowWriteStatus } from "syncmesh";

import { syncNote } from "@syncmesh/issues";
import { Text, View } from "react-native";

/** What became of the last write to this issue, where there is anything to say. */
export function SyncNote({ sync }: { readonly sync: RowWriteStatus }) {
  const note = syncNote(sync);
  if (note === undefined) return null;
  return (
    <View className="rounded-lg bg-surface-secondary px-3 py-2">
      <Text
        className={
          note.severity === "critical" ? "text-xs text-danger" : "text-xs text-muted-foreground"
        }
      >
        {note.label}. {note.detail}
      </Text>
    </View>
  );
}
