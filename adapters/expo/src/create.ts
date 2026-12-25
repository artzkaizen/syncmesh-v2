// first: the key this device signs with is random, and a phone has no randomness until this runs
import "@syncmesh/react-native/entropy";
import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, ClientOptions, DeviceClient } from "@syncmesh/procedures/device";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createBattery } from "@syncmesh/client";
import { openClient, perUserClient } from "@syncmesh/procedures/device";
import { foreground } from "@syncmesh/react-native";
import { installNativeCrypto } from "@syncmesh/react-native/crypto";
import { createSecureStoreVault } from "@syncmesh/react-native/keystore";
import { reachability } from "@syncmesh/react-native/network";
import { nativePhone } from "@syncmesh/react-native/phone";

import { copyName, lastUser, phoneStorage } from "./copies.js";
import { phoneFileStore } from "./files.js";
import { createRadioTurns, openPhoneRadios } from "./radios.js";

/** A server's address, where it is one a phone can reach. */
const unreachable = (url: string | undefined): Error | undefined =>
  url === undefined || /^https?:\/\//.test(url)
    ? undefined
    : new Error(
        `url is "${url}": a phone has no page to complete it from, so give the server's whole address, as in https://app.example/sync`,
      );

/**
 * This device's client on a phone: the same client as `syncmesh`'s, with its copy in the app's own
 * SQLite, its key sealed by the Keychain or Keystore, and its radios. Returns at once; reads and
 * writes made before the copy is open wait for it.
 *
 * Each person who signs in on the phone has a copy of their own, as in a browser.
 *
 * @example
 * export const client = createClient({ schema, procedures, url: "https://app.example/sync", transports: [ble(), lan(), awdl(), wifiAware()] });
 */
export function createClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(options: ClientOptions<R, C, PC> & { readonly active?: M }): DeviceClient<R, PC, M> {
  installNativeCrypto(options.log);
  const refusal = unreachable(options.url);
  const turns = createRadioTurns();
  // one for every copy this phone opens: what its user chose is about the phone, and not a person
  const battery = createBattery(options.battery);
  const phone = nativePhone();
  return perUserClient<R, PC, M, DeviceClient<R, PC, M>>({
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    last: lastUser(options.name),
    open: (user, known) => {
      const turn = turns.next();
      const own =
        options.storage === undefined
          ? phoneStorage(options.schema, options.name, user)
          : undefined;
      const client = openClient<R, C, PC, M>(
        {
          ...options,
          ...(own !== undefined && { storage: own }),
        },
        {
          copy: { ...known, owner: user ?? null },
          knocks: [foreground(), reachability()],
          battery,
          ...(phone !== undefined && { phone }),
          vault: createSecureStoreVault(),
          fileStore: phoneFileStore(copyName(options.name, user)),
          radios: async (choice, mesh, use) => {
            // the copy before this one lets go of the radio first: a phone has one of each
            await turn.come;
            return openPhoneRadios(choice, mesh, use);
          },
          ...(refusal !== undefined && { refusal }),
        },
      );
      const { access, acting } = client["~mesh"];
      const close = async (): Promise<void> => {
        await client.close();
        // the file is let go too: its person may be back before this phone is restarted
        await own?.driver?.close?.();
        turn.done();
      };
      return {
        client: { ...client, close },
        // with no server nobody signs in: a group names each device by itself, and has one copy
        access: options.url === undefined ? undefined : access,
        ready: acting,
      };
    },
  });
}
