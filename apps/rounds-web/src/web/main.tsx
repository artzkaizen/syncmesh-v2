import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { Ward } from "./ward.js";

const root = document.querySelector("#root");
if (root !== null)
  createRoot(root).render(
    <StrictMode>
      <Ward />
    </StrictMode>,
  );
