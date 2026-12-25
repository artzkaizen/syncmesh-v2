import type { RunningTransports } from "./transports.js";

/** `mesh.transports`: the running links' add, remove, list, events and route forcing. */
export const transportsSurface = (links: RunningTransports) => ({
  add: links.add,
  remove: links.remove,
  list: links.list,
  onLinkEvent: links.onLinkEvent,
  force: links.force,
  release: links.release,
  forced: links.forced,
});
