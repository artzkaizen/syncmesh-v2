import type { InspectDoor } from "@syncmesh/procedures/device";

import type { DevtoolsSource } from "../contract.js";
import type { DevtoolsControls } from "../controls.js";
import type { MeshSourceOptions } from "./mesh-source.js";

import { createMeshControls } from "./mesh-controls.js";
import { createMeshSource } from "./mesh-source.js";
import { createRemoteControls } from "./remote-controls.js";
import { createRemoteSource } from "./remote-source.js";

/** What an inspector needs of a client `createClient` made: where it is read, and when that changes. */
export interface InspectedClient {
  readonly "~inspect": InspectDoor;
  readonly status: { readonly subscribe: (listener: () => void) => () => void };
}

/**
 * The inspector's readings of one client's device, wherever its copy is: on this thread, or in
 * the worker that holds it for every tab. A client opens another copy when another person signs
 * in, and a source stays with the copy it was made over.
 *
 * @param options For a copy on this thread; the thread that holds any other has its own.
 */
export async function createClientSource(
  client: Pick<InspectedClient, "~inspect">,
  options: MeshSourceOptions = {},
): Promise<DevtoolsSource> {
  const door = client["~inspect"];
  return "here" in door
    ? createMeshSource(await door.here, options)
    : createRemoteSource({ inspect: door.elsewhere });
}

/** What can hold one of this device's connections shut or slow by hand, wherever its copy is. */
export async function createClientControls(
  client: Pick<InspectedClient, "~inspect">,
): Promise<DevtoolsControls> {
  const door = client["~inspect"];
  return "here" in door
    ? createMeshControls(await door.here)
    : createRemoteControls({ inspect: door.elsewhere });
}
