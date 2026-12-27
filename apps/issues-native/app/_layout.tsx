import { Stack, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { HeroUINativeProvider, Spinner } from "heroui-native";
import { Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SyncProvider, useStatus } from "syncmesh/react";

import { HealthPill } from "../src/health-pill";
import { sawTap } from "../src/nav-timing";
import { Picker } from "../src/picker";
import { client } from "../src/sync";
import { Toasts } from "../src/toasts";
import "../global.css";

/**
 * The shell every screen draws inside. `GestureHandlerRootView` is outermost because the sheets are
 * dragged. One gate stands above the navigator: this phone's copy is open and somebody is working
 * in it. The toasts are beside the navigator, since a write overruled on one screen is news on all.
 */
export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <HeroUINativeProvider>
        <StatusBar style="auto" />
        {/**
         * **Large titles are off by default, and that is a measured decision rather than taste.**
         *
         * A large title is not a font size — it is the collapsing-header machinery, an extra
         * layout pass, and on iOS 26 a blurred bar underneath it. Pushing the *same* screen with
         * and without one:
         *
         * ```
         * with:    render→commit 26ms · commit→paint 175ms · visible at 215ms
         * without: render→commit  8ms · commit→paint  99ms · visible at 116ms
         * ```
         *
         * Roughly 100ms per push, on a simulator, for every screen in the app. The root list keeps
         * one because that is where it is actually read as a title; nothing you navigate *to*
         * pays for it, because a pushed screen already has its name in the bar you came from.
         */}
        <SyncProvider client={client} fallback={<Opening />} signedOut={<Picker />}>
          <Stack screenOptions={{ headerLargeTitle: false }}>
            <Stack.Screen
              name="index"
              options={{
                headerLargeTitle: true,
                title: "Issues",
                /**
                 * The two places the app goes that are not an issue.
                 *
                 * In the header rather than a tab bar because there are two of them and they are
                 * both *leaving* the list rather than peers of it — a tab bar would say the roster
                 * and the settings are as important as the work, which they are not.
                 */
                headerRight: () => (
                  <View className="flex-row items-center gap-4">
                    <HealthPill />
                    <HeaderLink href="/people">People</HeaderLink>
                    <HeaderLink href="/settings">Settings</HeaderLink>
                  </View>
                ),
              }}
            />
            <Stack.Screen name="issues/[id]" options={{ headerLargeTitle: false, title: "" }} />
            {/* a static route beside the dynamic one, which Expo Router resolves first */}
            <Stack.Screen
              name="issues/new"
              options={{ headerLargeTitle: false, presentation: "modal", title: "New issue" }}
            />
            <Stack.Screen name="people" options={{ title: "People" }} />
            <Stack.Screen name="settings" options={{ title: "Settings" }} />
            <Stack.Screen name="workspace" options={{ title: "Workspace" }} />
            <Stack.Screen name="nearby" options={{ title: "Nearby" }} />
            {/* a sheet, because choosing who you are is a decision over the app rather than a place
                in it — and because it is reachable both from a cold start and from settings */}
            <Stack.Screen
              name="identity"
              options={{ headerLargeTitle: false, presentation: "modal", title: "Go in as" }}
            />
          </Stack>
          <Toasts />
        </SyncProvider>
      </HeroUINativeProvider>
    </GestureHandlerRootView>
  );
}

/**
 * A header destination, as a control the platform can actually see.
 *
 * **`Link` wrapping a bare `Text` is not a button.** It renders as text with a press handler, so
 * the accessibility tree reports it as `other` — VoiceOver does not announce it as tappable, and
 * neither a UI test nor a screen reader can reliably activate it. It was found exactly that way:
 * the driver could not press "People" at all. A `Pressable` with a role, a label and a real touch
 * target is the honest version, and the 44pt height is Apple's minimum rather than a guess.
 */
const HeaderLink = ({
  children,
  href,
}: {
  readonly children: React.ReactNode;
  readonly href: "/people" | "/settings";
}) => {
  const router = useRouter();
  return (
    <Pressable
      accessibilityRole="button"
      className="h-11 justify-center px-1 active:opacity-50"
      onPress={() => {
        sawTap(href);
        router.push(href);
      }}
    >
      <Text className="text-[16px] text-accent">{children}</Text>
    </Pressable>
  );
};

/** What this phone is waiting on before there is anything to draw, in the client's own words. */
const Opening = () => (
  <View className="flex-1 items-center justify-center gap-3 p-8">
    <Spinner />
    <Text className="text-center text-[15px] text-muted">{useStatus(client).message}</Text>
  </View>
);
