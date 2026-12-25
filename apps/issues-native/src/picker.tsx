import type { Role } from "@syncmesh/issues";

import { LegendList } from "@legendapp/list/react-native";
import { ROLES, ROLE_EXPLAINS, memberRows } from "@syncmesh/issues";
import { Button } from "heroui-native";
import { useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";

import type { PersonRow } from "./people";

import { Avatar, PERSON_HEIGHT } from "./people";
import { enterAs, useMe } from "./session";

/** Who works at Acme. The screen is drawn before anybody is signed in, so it reads no synced row. */
const PEOPLE = memberRows();

/** Who you are and in what role: the first screen, and the sheet Settings opens to change it. */
export function Picker({ onEntered }: { readonly onEntered?: () => void }) {
  const me = useMe();
  // held here and sent when the button is pressed: looking at who there is changes nobody
  const [account, setAccount] = useState(me.account === "" ? "acct_ada" : me.account);
  const [role, setRole] = useState<Role>("member");
  const [entering, setEntering] = useState(false);
  const [failed, setFailed] = useState<string>();

  const enter = async () => {
    setEntering(true);
    const refused = await enterAs({ account, role });
    setEntering(false);
    setFailed(refused);
    if (refused === undefined) onEntered?.();
  };

  const renderItem = useCallback(
    ({ item }: { readonly item: PersonRow }) => {
      const picked = item.id === account;
      return (
        <Pressable
          accessibilityLabel={`${item.name}, @${item.handle}`}
          accessibilityRole="button"
          accessibilityState={{ selected: picked }}
          className="h-14 flex-row items-center gap-3 active:opacity-60"
          onPress={() => setAccount(item.id)}
        >
          <Avatar person={item} size={32} />
          <View className="flex-1">
            <Text className="text-[15px] text-foreground" numberOfLines={1}>
              {item.name}
            </Text>
            <Text className="text-[13px] text-muted-foreground" numberOfLines={1}>
              @{item.handle}
            </Text>
          </View>
          {/* a filled disc with a tick, not a tinted background: two adjacent greys are not a
              signal on a phone in daylight */}
          <View
            className={
              picked
                ? "h-[22px] w-[22px] items-center justify-center rounded-full bg-accent"
                : "h-[22px] w-[22px] rounded-full border border-border"
            }
          >
            {picked ? (
              <Text className="text-[12px] font-bold text-accent-foreground">✓</Text>
            ) : null}
          </View>
        </Pressable>
      );
    },
    [account],
  );

  return (
    <View className="flex-1">
      <LegendList
        contentContainerStyle={{ paddingBottom: 16, paddingHorizontal: 16 }}
        contentInsetAdjustmentBehavior="automatic"
        data={PEOPLE}
        /**
         * The selection is not in `data`, so the list has to be told it changed.
         *
         * `recycleItems` reuses a row's views for whatever item scrolls into its place, and the
         * list re-renders a row when its *item* changes — which the tick moving from Ada to Bo is
         * not. Without this the tap set the state and nothing on screen moved, which reads exactly
         * like a tap that was never received.
         */
        extraData={account}
        getFixedItemSize={() => PERSON_HEIGHT}
        keyExtractor={(person) => person.id}
        ListHeaderComponent={
          <Text className="py-3 text-[13px] leading-[18px] text-muted-foreground">
            Everything you file, comment on and react to is attributed to this person, and the role
            decides what the workspace lets you do.
          </Text>
        }
        recycleItems
        renderItem={renderItem}
        /**
         * **A scroll view in a flex column does not flex by default**, so this sized itself to
         * twelve rows of content and pushed the bar below it — the role chips and the button that
         * actually signs in — off the bottom of the screen.
         */
        style={{ flex: 1 }}
      />

      <View className="gap-3 border-t border-border px-4 pb-8 pt-4">
        <Text className="text-[13px] font-medium text-muted-foreground">Role</Text>
        {/* a segmented control, sized to the row: four chips of different widths read as tags
            rather than as one choice among four */}
        <View className="flex-row rounded-xl bg-surface-secondary p-1">
          {ROLES.map((rung) => (
            <Pressable
              accessibilityLabel={rung}
              accessibilityRole="button"
              accessibilityState={{ selected: rung === role }}
              className={
                rung === role
                  ? "h-9 flex-1 items-center justify-center rounded-lg bg-accent"
                  : "h-9 flex-1 items-center justify-center rounded-lg"
              }
              key={rung}
              onPress={() => setRole(rung)}
            >
              <Text
                className={
                  rung === role
                    ? "text-[13px] font-medium text-accent-foreground"
                    : "text-[13px] text-muted-foreground"
                }
              >
                {rung}
              </Text>
            </Pressable>
          ))}
        </View>
        <Text className="text-[12px] leading-[17px] text-muted-foreground">
          {ROLE_EXPLAINS[role]}
        </Text>
        {failed === undefined ? null : <Text className="text-[12px] text-danger">{failed}</Text>}
        <Button isDisabled={entering} onPress={enter} size="lg">
          {entering ? "Entering…" : "Enter workspace"}
        </Button>
      </View>
    </View>
  );
}
