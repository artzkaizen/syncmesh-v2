import { useEffect, useState } from "react";
import { createClient, type ActorConn } from "rivetkit/client";
import type { Allergy, Note, Viewer, patientChart } from "../actors/patient-chart";
import type { registry } from "../registry";

type Grant = { endpoint: string; namespace: string; actorId: string; rivetToken: string; identityToken: string };
type Chart = { allergies: Allergy[]; notes: Note[] };

/** Asks our server for a grant. The session cookie rides along; nothing here names a user. */
async function fetchGrant(patientId: string): Promise<Grant> {
  const response = await fetch("/api/rivet/patient-chart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ patientId }),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(response.status === 403 ? "You're not on this patient's care team" : "Could not open the chart");
  return (await response.json()) as Grant;
}

/** Opens one chart over a WebSocket and keeps it live until the component unmounts. */
export function usePatientChart(patientId: string) {
  const [chart, setChart] = useState<Chart>();
  const [viewers, setViewers] = useState<Viewer[]>([]);
  const [conn, setConn] = useState<ActorConn<typeof patientChart>>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let disposed = false;
    let opened: ActorConn<typeof patientChart> | undefined;

    (async () => {
      // One grant per new socket: the first open, then each reconnect after the token expires.
      // getToken and getParams fire together, so they share one request.
      let pending: Promise<Grant> | undefined;
      const nextGrant = () => (pending ??= fetchGrant(patientId).finally(() => setTimeout(() => (pending = undefined), 1_000)));

      const first = await nextGrant();
      const client = createClient<typeof registry>({
        endpoint: first.endpoint,
        namespace: first.namespace,
        getToken: async () => (await nextGrant()).rivetToken,
      });
      opened = client.patientChart
        .getForId(first.actorId, { getParams: async () => ({ identityToken: (await nextGrant()).identityToken }) })
        .connect();
      if (disposed) return void opened.dispose();

      opened.on("allergyChanged", (allergy: Allergy) =>
        setChart((c) => c && { ...c, allergies: [...c.allergies.filter((a) => a.id !== allergy.id), allergy] }));
      opened.on("noteSigned", (note: Note) => setChart((c) => c && { ...c, notes: [...c.notes, note] }));
      opened.on("viewers", setViewers);
      // Reload after every (re)connect: events sent while the socket was down are not replayed.
      opened.onOpen(() => void opened?.getChart().then(setChart, (e: Error) => setError(e.message)));
      setConn(opened);
    })().catch((e: Error) => setError(e.message));

    return () => {
      disposed = true;
      void opened?.dispose();
    };
  }, [patientId]);

  return { chart, viewers, conn, error };
}
