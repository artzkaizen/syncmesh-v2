import { useState } from "react";
import { useQuery, useStatus } from "syncmesh/react";

import { api, client } from "./sync.js";

const time = (at: Date) => at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

const between = (low: number, high: number) =>
  String(low + Math.floor(Math.random() * (high - low)));

/**
 * The ward, as the station sees it. Everything on it is read from this screen's own copy, so it
 * goes on working when the network does not, and a reading taken on a phone appears by itself.
 */
export function Ward() {
  const status = useStatus(client);
  const patients = useQuery(api.patients.list());
  const [chosen, setChosen] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const selected = chosen ?? patients.data[0]?.id;

  const admit = async () => {
    const id = crypto.randomUUID();
    const admitted = await api.patients.admit({
      id,
      name: `Patient ${id.slice(0, 4)}`,
      bed: `${String(patients.data.length + 1)}A`,
    });
    setFailure(admitted.isErr() ? admitted.error.message : undefined);
  };

  return (
    <main className="page">
      <header>
        <h1>Rounds</h1>
        <p title={status.message}>{status.state}</p>
      </header>

      {failure === undefined ? null : (
        <div className="problem" role="alert">
          <strong>{failure}</strong>
        </div>
      )}

      <section>
        <h2>Patients</h2>
        {patients.data.length === 0 ? (
          <p className="empty">Nobody admitted yet.</p>
        ) : (
          <ul className="beds">
            {patients.data.map((patient) => (
              <li key={patient.id}>
                <button
                  type="button"
                  className="bed"
                  aria-pressed={patient.id === selected}
                  onClick={() => setChosen(patient.id)}
                >
                  <strong>Bed {patient.bed}</strong>
                  <span>{patient.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="act" onClick={admit}>
          Admit a patient
        </button>
      </section>

      {selected === undefined ? null : <Readings patientId={selected} onFailed={setFailure} />}
    </main>
  );
}

interface ReadingsProps {
  readonly patientId: string;
  readonly onFailed: (message: string | undefined) => void;
}

function Readings({ patientId, onFailed }: ReadingsProps) {
  const readings = useQuery(api.observations.list({ patientId }));
  const record = async (amends?: string) => {
    const recorded = await api.observations.record({
      id: crypto.randomUUID(),
      patientId,
      code: "BP",
      value: `${between(110, 140)}/${between(70, 90)}`,
      ...(amends !== undefined && { amends }),
    });
    onFailed(recorded.isErr() ? recorded.error.message : undefined);
  };
  return (
    <section>
      <h2>Readings</h2>
      {readings.data.length === 0 ? (
        <p className="empty">Nothing recorded for this patient yet.</p>
      ) : (
        <ul className="readings">
          {readings.data.map((reading) => (
            <li key={reading.id} className="reading">
              <span className="code">{reading.code}</span>
              <span className="value">{reading.value}</span>
              {reading.amends === null ? null : (
                <span className="amends">amends an earlier reading</span>
              )}
              <span className="by">
                {reading.authorId} · {time(reading.takenAt)}
              </span>
              <button type="button" className="act" onClick={() => record(reading.id)}>
                Correct
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="act" onClick={() => record()}>
        Record a blood pressure
      </button>
    </section>
  );
}
