import { procedures, schema } from "@syncmesh/issues";
import Constants from "expo-constants";
import { createClient } from "syncmesh/expo";
import { awdl, ble, hotspot, lan, wifiAware } from "syncmesh/transports";

import { token } from "./seat";

/** Where the tracker's server is: `extra.serverUrl`, or in development the machine the bundle came from. */
const developer = Constants.expoConfig?.hostUri?.split(":")[0] ?? "localhost";
// SAFETY: `extra` is this app's own `app.json`, which says an address or nothing
const { serverUrl } = (Constants.expoConfig?.extra ?? {}) as { readonly serverUrl?: string | null };
export const SERVER = serverUrl ?? `http://${developer}:4340`;

/**
 * This phone's client: its own copy of the workspace, the app's procedures over it, and the other
 * phones around it. A phone the server let in once goes on syncing with the ones beside it when
 * neither has a network.
 */
export const client = createClient({
  schema,
  procedures,
  url: `${SERVER}/sync`,
  transports: [ble(), lan(), awdl(), wifiAware(), hotspot()],
  auth: { token },
});
export const { api } = client;
