import type { Mesh } from "@syncmesh/client";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createLogger } from "@syncmesh/engine";
import { sqlFileStore } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

import type { HttpCarrierOptions } from "../device/carrier.js";
import type { ClientOptions, InterimWiring } from "../device/options.js";
import type { Router } from "../procedures.js";

import { httpCarrier } from "../device/carrier.js";
import { openDeviceFiles, type DeviceFiles } from "./device-files.js";

/** A device's files, opened beside the copy whose rows name them. */
export async function openFiles<R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  opened: Promise<Mesh<"sqlite", PC>>,
  options: ClientOptions<R, C, PC>,
  interim: InterimWiring<R, C, PC>,
  headers: HttpCarrierOptions,
): Promise<DeviceFiles> {
  const mesh = await opened;
  const { url, storage, limits, clock, log } = options;
  const driver = storage?.driver;
  if (driver === undefined) throw new Error("this client has no database to keep its files beside");
  const carrier = interim.carrier ?? (url === undefined ? undefined : httpCarrier(url, headers));
  return openDeviceFiles({
    mesh,
    driver,
    entries: options.schema.entries,
    bytes: interim.fileStore ?? (await sqlFileStore(driver)),
    send: carrier?.send,
    limits: { file: limits?.file, onDevice: limits?.files?.onDevice },
    now: clock ?? (() => Temporal.Now.instant()),
    log: createLogger(log),
  });
}
