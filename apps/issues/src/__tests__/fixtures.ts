import type { TestServer } from "syncmesh/testing";

import { createTestDevice, createTestServer } from "syncmesh/testing";

import type { SeedOptions } from "../seed.js";

import { WORKSPACE_ID } from "../domain.js";
import { procedures } from "../procedures.js";
import { schema, workspace } from "../schema.js";
import { seedWorkspace } from "../seed.js";

/** Who is in this workspace, and what they may do. The role is the whole of the difference. */
export const CAST = {
  ada: { account: "acct_ada", role: "admin" },
  bo: { account: "acct_bo", role: "member" },
  chidi: { account: "acct_chidi", role: "member" },
  dalia: { account: "acct_dalia", role: "guest" },
} as const;
export type Who = keyof typeof CAST;

/** The workspace, for a call made on a device: a test names it, as nothing else has chosen one. */
export const here = { workspaceId: WORKSPACE_ID };

const start = () => createTestServer({ schema, procedures, log: () => undefined });
type Server = Awaited<ReturnType<typeof start>>;

const running = new Set<Pick<TestServer<typeof procedures>, "close">>();

/** Closes what a test opened. */
export const closeAll = async (): Promise<void> => {
  for (const server of running) await server.close();
  running.clear();
};

/** One person's device: their own copy, signed in with the role {@link CAST} gives them. */
const open = (server: Server) => (who: Who) =>
  createTestDevice(server, {
    user: { id: CAST[who].account },
    membership: workspace.membership(WORKSPACE_ID, CAST[who].role),
  });
export type Device = Awaited<ReturnType<ReturnType<typeof open>>>;

/** A server with a workspace in it, and the way to open devices of it that hold the same rows. */
export const openWorkspace = async (options: SeedOptions = {}) => {
  const server = await start();
  running.add(server);
  const seeded = await seedWorkspace(server, options);
  const openOne = open(server);
  return {
    server,
    seeded,
    device: async (who: Who): Promise<Device> => {
      const device = await openOne(who);
      await server.settled();
      return device;
    },
  };
};
