import { announce, dismiss, onToasts, overruledBy, toasts } from "@syncmesh/issues";
import { useEffect, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";

import { client } from "./sync";

/**
 * The lines the app is saying over the screen, bottom of the window; each goes by itself or on a tap.
 *
 * Drawn beside the navigator rather than inside a screen, because the write a toast is about was
 * made on one screen and the sentence should survive leaving it. The store is `@syncmesh/issues`'s
 * own, shared with the web app, so the two say the same thing for the same reason.
 */
export function Toasts() {
  const shown = useSyncExternalStore(onToasts, toasts);
  useEffect(
    () =>
      client.writes.onCorrected((write) => {
        const because = write.status().reason?.message;
        if (because !== undefined) announce(write.id, overruledBy(because));
      }),
    [],
  );
  if (shown.length === 0) return null;
  return (
    <View className="absolute inset-x-4 bottom-10 gap-2" pointerEvents="box-none">
      {shown.map((toast) => (
        <Pressable
          accessibilityRole="button"
          className="rounded-xl bg-accent px-4 py-3 active:opacity-80"
          key={toast.id}
          onPress={() => dismiss(toast.id)}
        >
          <Text className="text-[14px] text-accent-foreground">{toast.text}</Text>
        </Pressable>
      ))}
    </View>
  );
}
