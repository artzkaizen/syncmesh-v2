import type { ReactNode } from "react";
import type { FileRef } from "syncmesh";

import { readTrialLink } from "@syncmesh/experiment/trial-link";
import { batteryGauge } from "@syncmesh/react-native/phone";
import { Suspense, use, useEffect, useState, useSyncExternalStore } from "react";
import { Button, Linking, SafeAreaView, ScrollView, StyleSheet, Text } from "react-native";
import { useDevices, useFile, useQuery } from "syncmesh/react";

import { measure } from "./measure";
import { openBench, type Bench } from "./pair";
import { runTrial } from "./trial";

/** What the app was opened with says whether this is a run the computer asked for. */
const opening = Linking.getInitialURL().then((link) => openBench(readTrialLink(link)));

const me = Math.random().toString(36).slice(2, 6);
const FILE_BYTES = 3_000_000;

/** How a file comes, for as long as this is on the screen: its owner waits for it. */
function Coming({
  file,
  say,
}: {
  readonly file: FileRef;
  readonly say: (line: string) => void;
}): ReactNode {
  const { status, progress } = useFile(file);
  const share = Math.floor(progress * 4) * 25;
  const [since] = useState(() => performance.now());
  useEffect(() => {
    say(
      `file ${status} ${String(share)}% after ${String(Math.round(performance.now() - since))} ms`,
    );
  }, [status, share]);
  return <Text style={styles.line}>{`${status} ${String(share)}%`}</Text>;
}

export function App(): ReactNode {
  return (
    <Suspense fallback={null}>
      <Phone />
    </Suspense>
  );
}

/** Two phones with this app open side by side: whom each reaches, over what, and what came. */
function Phone(): ReactNode {
  const bench: Bench = use(opening);
  const { client } = bench;
  const { api } = client;
  const radios = useSyncExternalStore(
    client.transports.status.subscribe,
    client.transports.status.get,
  );
  const devices = useDevices(client);
  const notes = useQuery(api.list());
  const [watching, setWatching] = useState<FileRef>();
  const last = notes.data?.findLast(({ file }) => file !== null)?.file ?? undefined;
  const [said, setSaid] = useState<readonly string[]>([]);
  const say = (line: string): void => {
    console.log(`BENCH ${line}`);
    setSaid((before) => [...before, line].slice(-30));
  };
  // once, when the app opens: a run the computer asked for plays by itself
  useEffect(() => runTrial(bench, say), []);
  useEffect(() => {
    if (radios.state === "no-permission") void client.transports.request();
    say(`radios ${radios.state}: ${radios.message}`);
  }, [radios]);
  useEffect(() => {
    say(
      `reaches ${devices.map(({ device, over }) => `${device.slice(0, 6)} over ${over.join("+")}`).join(", ") || "nobody"}`,
    );
  }, [devices]);
  const count = notes.data?.length ?? 0;
  useEffect(() => {
    if (count > 0)
      say(`holds ${String(count)} notes: ${(notes.data ?? []).map(({ from }) => from).join(" ")}`);
  }, [count]);

  const write = async (bytes?: number): Promise<void> => {
    const id = Math.random().toString(36).slice(2);
    const put =
      bytes === undefined ? undefined : await client.files.put(new Uint8Array(bytes).fill(7));
    if (put?.isErr() === true) return say(`the file was not kept: ${put.error.message}`);
    const wrote = await api.add({ id, from: me, file: put?.unwrap() });
    say(wrote.isOk() ? `wrote ${id}` : `did not write: ${wrote.error.message}`);
  };
  return (
    <SafeAreaView style={styles.page}>
      <Button title="Write a note" onPress={() => void write()} />
      <Button title="Send a file of 3 MB" onPress={() => void write(FILE_BYTES)} />
      <Button title="Open the last file" onPress={() => setWatching(last)} />
      <Button title="Measure the radios" onPress={() => void measure(client, say)} />
      <Button title="Read the battery" onPress={() => say(JSON.stringify(batteryGauge()))} />
      {watching !== undefined && <Coming file={watching} say={say} />}
      <ScrollView>
        {said.map((line, at) => (
          <Text key={`${String(at)} ${line}`} style={styles.line}>
            {line}
          </Text>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  line: { fontFamily: "monospace", fontSize: 12, paddingVertical: 2 },
  page: { flex: 1, gap: 8, padding: 16 },
});
