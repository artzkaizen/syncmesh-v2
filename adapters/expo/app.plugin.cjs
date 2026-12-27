const { createRunOncePlugin } = require("@expo/config-plugins");
const { default: withBluetooth } = require("@syncmesh/rn-ble/app.plugin.js");
const withPhone = require("@syncmesh/rn-phone/app.plugin.js");

const REASON = "Syncs directly with nearby devices when there is no network.";

/**
 * What an app that reaches the devices around it has to declare before it is built: why it asks
 * for Bluetooth and the local network, that its radio goes on in the background, and the name its
 * devices look for each other under.
 *
 * @type {import("@expo/config-plugins").ConfigPlugin<
 *   { reason?: string; background?: boolean; hotspot?: boolean } | undefined
 * >}
 */
const withSyncmesh = (config, options = {}) => {
  const { reason = REASON, background = true, hotspot = true } = options;
  const bluetooth = withBluetooth(config, {
    bluetoothAlwaysPermission: reason,
    modes: background ? ["central", "peripheral"] : [],
    neverForLocation: true,
  });
  return withPhone(bluetooth, { background, hotspot, localNetworkReason: reason });
};

module.exports = createRunOncePlugin(withSyncmesh, "syncmesh/expo", "0.0.0");
