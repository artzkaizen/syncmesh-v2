/** A way of an app's own to reach other devices: `createClient({ transports: [zigbee(stick)] })`. */
export { createTransport } from "@syncmesh/transport";
export type {
  LinkFacts,
  LinkTo,
  Medium,
  MediumLink,
  Transport,
  TransportDefinition,
} from "@syncmesh/transport";
