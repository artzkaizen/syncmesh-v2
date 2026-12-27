import { serveClient } from "syncmesh/worker";
serveClient(() => import("./sync.js"));
