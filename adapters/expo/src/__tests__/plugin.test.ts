import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

interface InfoPlistMod {
  readonly modResults: Readonly<Record<string, string | readonly string[]>>;
  readonly modRequest: { readonly nextMod: (mod: InfoPlistMod) => InfoPlistMod };
}

/** An app's config, as far as this plugin reads and changes it. */
interface Config {
  readonly name: string;
  readonly slug: string;
  readonly mods?: {
    readonly ios?: { readonly infoPlist?: (mod: InfoPlistMod) => Promise<InfoPlistMod> };
  };
}

describe("the config plugin", () => {
  test("declares why the app asks, its background radio, and the name devices look for", async () => {
    const require = createRequire(import.meta.url);
    // SAFETY: a config plugin takes an app's config and answers it with its changes added
    const plugin = require("../../app.plugin.cjs") as (
      config: Config,
      options: { readonly reason: string },
    ) => Config;
    const config = plugin({ name: "crew", slug: "crew" }, { reason: "To share with your crew." });
    const infoPlist = config.mods?.ios?.infoPlist;
    const written = await infoPlist?.({
      modResults: {},
      modRequest: { nextMod: (mod) => mod },
    });
    expect(written).toMatchObject({
      modResults: {
        NSBluetoothAlwaysUsageDescription: "To share with your crew.",
        NSLocalNetworkUsageDescription: "To share with your crew.",
        NSBonjourServices: ["_syncmesh._tcp"],
        UIBackgroundModes: ["bluetooth-central", "bluetooth-peripheral"],
      },
    });
  });
});
