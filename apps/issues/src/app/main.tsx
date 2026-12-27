import { RouterProvider } from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { Devtools } from "syncmesh/devtools";
import { SyncProvider, useStatus } from "syncmesh/react";

import { Centered } from "./centered.js";
import { Picker } from "./picker.js";
import { router } from "./router.js";
import { client } from "./sync.js";
import { Workspace } from "./workspace.js";

/** What this browser is waiting on before there is anything to draw, in the client's own words. */
const Opening = () => <Centered>{useStatus(client).message}</Centered>;

/**
 * One gate, before the first pixel: this browser's copy opens, and somebody is working in it.
 * After that nothing here waits for a server, because everything it draws is on this device.
 */
const App = () => (
  <>
    <SyncProvider client={client} fallback={<Opening />} signedOut={<Picker />}>
      <Workspace>
        <RouterProvider router={router} />
      </Workspace>
    </SyncProvider>
    {import.meta.env.DEV && <Devtools client={client} controls />}
  </>
);

const host = document.querySelector("#root");
if (host !== null) createRoot(host).render(<App />);
