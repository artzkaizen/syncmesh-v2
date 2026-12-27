/** Metro, told where the workspace is, and that a `./schema.js` of it may be a `./schema.ts`. */
/* oxlint-disable typescript/no-unsafe-return -- Metro's resolver API is untyped: `resolveRequest`
   is declared to return `any`, so every delegation below is an unsafe return by the rule's
   reckoning. Typing it would mean restating Metro's own `Resolution` union here and keeping it in
   step with their releases, which trades a real risk for an imaginary one. */
const { getDefaultConfig } = require("expo/metro-config");
const path = require("node:path");

const workspace = path.resolve(__dirname, "../..");
const config = getDefaultConfig(__dirname);

config.watchFolders = [workspace];
config.resolver.nodeModulesPaths = [
  path.resolve(__dirname, "node_modules"),
  path.resolve(workspace, "node_modules"),
];
config.resolver.unstable_enablePackageExports = true;
config.resolver.unstable_conditionNames = ["require", "import", "react-native"];

/**
 * `./schema.js` meaning `./schema.ts`, which is what the rest of this repo writes.
 *
 * `@syncmesh/issues` is an app rather than a built package, so its export map points at
 * TypeScript source — and that source uses the `.js` specifiers Node's own ESM resolution
 * requires, where the extension names the *output* and the file on disk is `.ts`. Metro has no
 * such rule, so it looks for a `schema.js` nobody ever emits and fails. This is the mapping, and
 * it is confined to relative requests that do not resolve on their own: a real `.js` file still
 * wins, so nothing that works today is redirected.
 */
const sourceExtensions = (context, moduleName, platform) => {
  if (moduleName.startsWith(".") && moduleName.endsWith(".js")) {
    try {
      return context.resolveRequest(context, moduleName, platform);
    } catch {
      return context.resolveRequest(context, moduleName.slice(0, -".js".length), platform);
    }
  }
  return context.resolveRequest(context, moduleName, platform);
};

config.resolver.resolveRequest = sourceExtensions;

module.exports = config;
