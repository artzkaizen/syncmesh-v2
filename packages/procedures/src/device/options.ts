import type { SessionProvider, Storage } from "@syncmesh/client";
import type { Log } from "@syncmesh/engine";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { Transport } from "@syncmesh/transport";

import type { ClientOptions as MeshClientOptions } from "../options.js";
import type { Router } from "../procedures.js";
import type { ActiveKeep } from "./active.js";
import type { Carrier } from "./carrier.js";
import type { Schedule } from "./enrol.js";
import type { NearbyChoice, OpenRadios } from "./nearby.js";
import type { CopyOpening } from "./per-user.js";
import type { SharedAccess } from "./shared-key.js";
import type { DeviceId } from "./status.js";

/** What a device takes and keeps, in bytes. */
export interface ClientLimits {
  /** The largest file `client.files.put` takes. 100 MB where nothing is said. */
  readonly file?: number;
  /**
   * How many bytes one write may carry. 1 MB where nothing is said, and never more than 1,000
   * rows: a write over either is refused before anything of it is written.
   */
  readonly write?: number;
  readonly files?: {
    /** How much of the files its rows name this device keeps, the newest first. 2 GB where nothing is said. */
    readonly onDevice?: number;
  };
}

/** What a client is made from (plan/api-redesign.md, 5.5). */
export interface ClientOptions<R extends Router, C extends ColumnsMap, PC extends PresenceMap> {
  readonly schema: MeshClientOptions<R, C, PC>["schema"];
  readonly procedures?: R;
  /**
   * The server's sync path. With it the client asks the server who it is, enrols, connects and
   * renews by itself. Absent, it is a client with no server.
   */
  readonly url?: string;
  /**
   * A closed group with no server: every device given the same secret is in. Absent, and with no
   * `url`, one device owns the group and lets the others in with `client.access`.
   */
  readonly access?: SharedAccess;
  /**
   * Reaches the other devices around this one, with or without a server: every way this device
   * has, or the ones named. Where a runtime has no radio it does nothing and `client.nearby` says so.
   */
  readonly nearby?: boolean | NearbyChoice;
  /**
   * More ways to reach other devices: a radio or a network of the app's own, each written with
   * `createTransport` (`syncmesh/transports`). Used beside `nearby`, the server and the relay, and
   * one link to a device is as good as another: whichever suits what is being sent carries it. A
   * transport belongs to one client.
   */
  readonly transports?: readonly Transport[];
  /**
   * A relay the devices of a group with no server meet at (`syncmesh/relay`): it forwards and
   * keeps what they signed, and judges none of it.
   */
  readonly relay?: string;
  /** For an app that holds a token instead of the browser's cookies: sent with everything asked of the server. */
  readonly auth?: { readonly token: () => string };
  /**
   * `"explicit"`: no call takes its partition from `client.active`, and the id is required in
   * every call's type.
   */
  readonly active?: "explicit";
  /**
   * Where this device's copy is kept. Absent in a browser tab, it is SQLite in the origin's
   * private files, held by one worker every tab of the origin shares.
   */
  readonly storage?: Storage;
  /**
   * Which copy of this origin, in a browser: two clients with different names keep two
   * independent copies there. A device handed its `storage` is told where its copy is by that.
   */
  readonly name?: string;
  readonly documents?: MeshClientOptions<R, C, PC>["documents"];
  readonly limits?: ClientLimits;
  readonly log?: Log;
  readonly clock?: () => Temporal.Instant;
}

/**
 * What a device still has to be handed until the library derives it. Not app-facing: each field
 * goes when its step of plan/api-redesign.md section 13 lands.
 */
export interface InterimWiring<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
> extends Pick<
  MeshClientOptions<R, C, PC>,
  "identity" | "vault" | "trust" | "transports" | "knocks" | "windows" | "link" | "start"
> {
  /** Who is signed in, on a device that is handed its session and so does not enrol by itself. */
  readonly session?: SessionProvider;
  /** The server's own device, on a device that does not enrol by itself. */
  readonly server?: DeviceId;
  /** How the device reaches its server, in place of `fetch` and a WebSocket: a test's own. */
  readonly carrier?: Carrier;
  /** Runs something later, in place of a timer: what lets a test drive renewal by its clock. */
  readonly schedule?: Schedule;
  /** Where the active partitions are kept, in place of the tab's own storage. */
  readonly keep?: ActiveKeep;
  /**
   * Why no copy can be kept where this runs. With it nothing is opened and nothing is asked: the
   * client's status says it, and every call answers with it.
   */
  readonly refusal?: Error;
  /** Where this runtime keeps the bytes of files; absent, in the device's own database. */
  readonly fileStore?: FileStore;
  /** The radios this runtime has: a phone's own. */
  readonly radios?: OpenRadios;
  /** Which person's copy this storage is, on a device that keeps one copy per person. */
  readonly copy?: CopyOpening;
}
