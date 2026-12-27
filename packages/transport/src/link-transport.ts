import type { FrameLink } from "./link.js";
import type { Transport, TransportContext } from "./transport.js";

import { createFrameTransport } from "./transport.js";

/** The 20-line transport: one link from `pipe`, bridged. Enough for a relay socket or a loopback end. */
export const linkTransport = (
  name: string,
  pipe: (ctx: TransportContext) => FrameLink | Promise<FrameLink>,
): Transport =>
  createFrameTransport({
    name,
    open: async (ctx, attach) => void attach(await pipe(ctx)),
  });
