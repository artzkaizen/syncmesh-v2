import { healthWord } from "@syncmesh/issues";
import { Text, View } from "react-native";
import { useStatus } from "syncmesh/react";

import { client } from "./sync";

/** One word about this phone and its server, drawn only when there is one to say. */
export function HealthPill() {
  const status = useStatus(client);
  const word = healthWord(status);
  if (word === undefined) return null;
  return (
    <View
      accessibilityLabel={status.message}
      accessibilityRole="text"
      className="rounded-full border border-border bg-surface-secondary px-2.5 py-1"
    >
      <Text className="text-[12px] text-muted-foreground">{word}</Text>
    </View>
  );
}
