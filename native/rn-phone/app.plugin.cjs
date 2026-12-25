const {
  AndroidConfig,
  withAndroidManifest,
  withInfoPlist,
  withEntitlementsPlist,
  createRunOncePlugin,
} = require("@expo/config-plugins");

/** Apple's Wi-Fi from device to device finds others by this name, and refuses one that is not declared. */
const SERVICE = "_syncmesh._tcp";
const HOTSPOT = "com.apple.developer.networking.HotspotConfiguration";
const SYNC_SERVICE = "io.syncmesh.phone.SyncService";

/**
 * What a phone needs declared before its Wi-Fi may be used, and before an Android app may stay at
 * work behind others.
 *
 * @type {import("@expo/config-plugins").ConfigPlugin<
 *   { background?: boolean; localNetworkReason?: string; hotspot?: boolean } | undefined
 * >}
 */
const withPhone = (config, options = {}) => {
  const { background = true, hotspot = true, localNetworkReason } = options;
  // iOS 14+ refuses to browse a Bonjour type the app did not declare, and there is no wildcard —
  // which is why the type is fixed and the room travels in the TXT record.
  config = withInfoPlist(config, (mod) => {
    mod.modResults.NSLocalNetworkUsageDescription =
      localNetworkReason ?? "Syncs directly with nearby devices when there is no network.";
    const declared = new Set(mod.modResults.NSBonjourServices ?? []);
    declared.add(SERVICE);
    mod.modResults.NSBonjourServices = [...declared];
    return mod;
  });
  if (hotspot)
    config = withEntitlementsPlist(config, (mod) => {
      mod.modResults[HOTSPOT] = true;
      return mod;
    });
  if (!background) return config;
  config = AndroidConfig.Permissions.withPermissions(config, [
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE",
    "android.permission.POST_NOTIFICATIONS",
  ]);
  return withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    const others = (app.service ?? []).filter(({ $ }) => $["android:name"] !== SYNC_SERVICE);
    app.service = [
      ...others,
      {
        $: {
          "android:name": SYNC_SERVICE,
          "android:exported": "false",
          "android:foregroundServiceType": "connectedDevice",
        },
      },
    ];
    return mod;
  });
};

module.exports = createRunOncePlugin(withPhone, "@syncmesh/rn-phone", "0.2.0");
