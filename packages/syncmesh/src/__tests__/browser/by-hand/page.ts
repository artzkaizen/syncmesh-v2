import { api, client } from "./sync.js";

const said = (error: Error): string => `error: ${error.message}`;

/** The same calls the other page answers, over a client whose worker the app wrote itself. */
const tab = {
  status: () => client.status.get(),
  work: () => client.active.set({ organizationId: "acme" }),
  add: async (id: string, title: string) => {
    const written = await api.pages.add({ id, title });
    return written.isOk() ? "ok" : said(written.error);
  },
  list: async () => {
    const read = await api.pages.list();
    return read.isOk() ? read.value.data.map((page) => page.id) : said(read.error);
  },
};

Object.assign(globalThis, { tab });
