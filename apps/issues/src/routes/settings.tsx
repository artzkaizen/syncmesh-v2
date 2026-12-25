import { createFileRoute } from "@tanstack/react-router";

import { Page } from "../app/page.js";
import { Settings } from "../app/settings.js";

/** The settings page: about this browser, so it is a page of its own and not a panel over the list. */
export const Route = createFileRoute("/settings")({
  component: () => (
    <Page title="Settings">
      <Settings />
    </Page>
  ),
});
