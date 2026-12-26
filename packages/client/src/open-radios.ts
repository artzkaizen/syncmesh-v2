import type { ColumnsMap } from "@syncmesh/schema";
import type { TransportContext } from "@syncmesh/transport";

import { omitUndefined } from "@syncmesh/result";

import type { Direct } from "./direct.js";
import type { MeshOptions } from "./options.js";
import type { AppPhase } from "./transports.js";

import { createBattery } from "./battery.js";
import { createNeighbourhood } from "./neighbourhood.js";
import { createRadioPlan } from "./radio-plan.js";
import { runTransports } from "./transports.js";
import { followWaitingNotes } from "./waiting-notes.js";

/** What of a mesh's options is about its radios. */
type RadioOptions = Pick<
  MeshOptions<ColumnsMap>,
  "transports" | "mesh" | "knocks" | "start" | "battery" | "phone"
>;

/** A mesh's transports, running, and the plan that gives each radio among them its job. */
export function openRadios(
  options: RadioOptions,
  context: TransportContext & { readonly direct: Direct },
  onPhase: (phase: AppPhase) => void,
) {
  const { engine, direct, identity } = context;
  const battery = options.battery ?? createBattery();
  const self = identity.peerId;
  const plan = createRadioPlan({ direct, engine, self, battery, phone: options.phone });
  const around = createNeighbourhood(engine, direct);
  const links = runTransports(
    options.transports ?? [],
    { ...context, neighbourhood: around.hood },
    options.mesh,
    options.knocks,
    omitUndefined({ start: options.start, onPhase, prepare: plan.prepare }),
  );
  around.follow(links);
  links.onLinkEvent(({ kind, transport, peer, why }) =>
    engine.log.debug("mesh.link", `a link of ${transport}: ${kind}${why ? `, ${why}` : ""}`, {
      fields: { kind, transport, ...omitUndefined({ peer, why }) },
    }),
  );
  const followed = plan.follow(links);
  const offNotes = followWaitingNotes({ direct, engine, onLinkEvent: links.onLinkEvent });
  const stop = (): void => {
    offNotes();
    plan.stop();
  };
  return { around, battery, plan: { ...plan, stop }, links: followed };
}
