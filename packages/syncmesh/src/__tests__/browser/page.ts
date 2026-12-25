import { append, values, type OpLog } from "@syncmesh/docs/testing";
import { createElement, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { Devtools } from "syncmesh/devtools";
import { useDocument, useFile, usePresence, useStatus } from "syncmesh/react";

import { DOC } from "./schema.js";
import { api, client } from "./sync.js";

/** What the test asks this page to draw: a file by its hash, and the document once its row exists. */
interface Shown {
  readonly file?: string;
  readonly doc?: true;
}
let shown: Shown = {};
const watchers = new Set<() => void>();
const watch = (listener: () => void) => {
  watchers.add(listener);
  return () => void watchers.delete(listener);
};

function Status() {
  const status = useStatus(client);
  return createElement("p", { id: "status", title: status.message }, status.state);
}

function Cursors() {
  const here = usePresence(client.presence.cursor());
  return createElement(
    "ul",
    { id: "cursors" },
    here.map((peer) =>
      createElement("li", { key: peer.peerId }, `${peer.account}:${peer.value.x},${peer.value.y}`),
    ),
  );
}

function Photo() {
  const drawing = useSyncExternalStore(watch, () => shown);
  const file = useFile(drawing.file === undefined ? undefined : { hash: drawing.file });
  return createElement(
    "a",
    { id: "file", href: file.url, "data-status": file.status, title: file.error?.message },
    `${file.progress}`,
  );
}

function Page() {
  const drawing = useSyncExternalStore(watch, () => shown);
  const page = useDocument(drawing.doc === true ? client.documents.ref<OpLog>(DOC) : undefined);
  return createElement(
    "p",
    { id: "doc", "data-status": page.status },
    page.doc === undefined ? "" : values(page.doc).join(" "),
  );
}

const root = document.querySelector("#root");
if (root !== null)
  createRoot(root).render(
    createElement("main", null, [
      createElement(Status, { key: "status" }),
      createElement(Cursors, { key: "cursors" }),
      createElement(Photo, { key: "photo" }),
      createElement(Page, { key: "page" }),
      createElement(Devtools, { key: "devtools", client, controls: true }),
    ]),
  );

const said = (error: Error): string => `error: ${error.message}`;

/** What the test drives: the client an app would hold, a call at a time. */
const tab = {
  status: () => client.status.get(),
  /** Works in `acme`; the device asks the server for access to it by itself. */
  work: () => client.active.set({ organizationId: "acme" }),
  add: async (id: string, title: string) => {
    const written = await api.pages.add({ id, title });
    return written.isOk() ? "ok" : said(written.error);
  },
  list: async () => {
    const read = await api.pages.list();
    return read.isOk() ? read.value.data.map((page) => page.id) : said(read.error);
  },
  point: (x: number, y: number) => client.presence.cursor().set({ x, y }),
  leave: () => client.presence.cursor().clear(),
  /** Takes a file and names it in a row, as a screen does. */
  put: async (text: string) => {
    const put = await client.files.put(new File([text], "a.txt", { type: "text/plain" }));
    if (put.isErr()) return said(put.error);
    const named = await api.attachments.add({ id: crypto.randomUUID(), file: put.value });
    return named.isOk() ? put.value.hash : said(named.error);
  },
  get: async (hash: string) => {
    const got = await client.files.get({ hash });
    return got.isOk() ? got.value.text() : said(got.error);
  },
  /** One edit of the document, sent when the handle closes. */
  write: async (text: string) => {
    const opened = await client.documents.open<OpLog>(DOC);
    if (opened.isErr()) return said(opened.error);
    append(opened.value.value, text);
    const closed = await opened.value.close();
    return closed.isOk() ? "ok" : said(closed.error);
  },
  show: (next: Shown) => {
    shown = { ...shown, ...next };
    for (const watcher of watchers) watcher();
  },
  stuck: () => client.recovery.list().length,
};

export type TabSurface = typeof tab;

Object.assign(globalThis, { tab });
