/**
 * The ways to reach other devices: `createClient({ transports: [ble(), lan(), awdl(), wifiAware()] })`.
 * The ones named here are syncmesh's own, and `createTransport` makes one of an app's own.
 *
 * @module
 */
export { awdl, ble, hotspot, lan, relay, wifiAware } from "@syncmesh/procedures/device";
export type { AnyTransport, KnownTransport } from "@syncmesh/procedures/device";
export { createTransport } from "@syncmesh/transport";
export type {
  LinkFacts,
  LinkTo,
  Medium,
  MediumLink,
  Transport,
  TransportDefinition,
} from "@syncmesh/transport";
