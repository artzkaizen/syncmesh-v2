import type { RecordedWrite } from "syncmesh";

import { Button, ListGroup } from "heroui-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ScrollView } from "react-native";
import { useDevices, useStatus } from "syncmesh/react";

import { Caption, Section } from "../src/section";
import { client } from "../src/sync";

/** How many waiting writes are listed; the count beside them carries the rest. */
const SHOWN = 8;

/** The writes only this phone holds, read again as its status or the phones it reaches change. */
const useUnsent = (moved: string): readonly RecordedWrite[] => {
  const [unsent, setUnsent] = useState<readonly RecordedWrite[]>([]);
  useEffect(() => {
    let live = true;
    void client.writes.unsent().then((read) => {
      if (live && read.isOk()) setUnsent(read.value);
    });
    return () => {
      live = false;
    };
  }, [moved]);
  return unsent;
};

/** Whom this phone reaches without a network, and what it is still carrying. */
export default function NearbyScreen() {
  const radios = useSyncExternalStore(
    client.transports.status.subscribe,
    client.transports.status.get,
  );
  const devices = useDevices(client);
  const { state } = useStatus(client);
  const unsent = useUnsent(`${state} ${String(devices.length)}`);
  return (
    <ScrollView
      contentContainerStyle={{ gap: 24, paddingBottom: 48, paddingHorizontal: 16, paddingTop: 8 }}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Section title="Radios">
        <Caption>{radios.message}</Caption>
        {/* the system asks the phone's owner, and wants that to come from a tap */}
        {radios.state === "no-permission" ? (
          <Button onPress={() => void client.transports.request()}>Find phones nearby</Button>
        ) : null}
      </Section>

      <Section title={`Reaching · ${String(devices.length)}`}>
        <ListGroup>
          {devices.map(({ device, over }) => (
            <ListGroup.Item key={device}>
              <ListGroup.ItemContent>
                <ListGroup.ItemTitle>{device.slice(0, 8)}</ListGroup.ItemTitle>
                <ListGroup.ItemDescription>{over.join(", ")}</ListGroup.ItemDescription>
              </ListGroup.ItemContent>
            </ListGroup.Item>
          ))}
        </ListGroup>
      </Section>

      <Section title={`Not on the server yet · ${String(unsent.length)}`}>
        <ListGroup>
          {unsent.slice(0, SHOWN).map((write) => (
            <ListGroup.Item key={write.id}>
              <ListGroup.ItemContent>
                <ListGroup.ItemTitle>{write.procedure}</ListGroup.ItemTitle>
                <ListGroup.ItemDescription>
                  {`held by ${String(write.status().heldBy.length)} other devices`}
                </ListGroup.ItemDescription>
              </ListGroup.ItemContent>
            </ListGroup.Item>
          ))}
        </ListGroup>
      </Section>
    </ScrollView>
  );
}
