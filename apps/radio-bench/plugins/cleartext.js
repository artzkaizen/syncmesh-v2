/**
 * Lets this test app reach a relay on the computer beside it without TLS. A release build of Android
 * refuses that unless its manifest allows it. Not for an app people use.
 */
const { withAndroidManifest } = require("expo/config-plugins");

module.exports = (config) =>
  withAndroidManifest(config, (android) => {
    const [application] = android.modResults.manifest.application ?? [];
    if (application !== undefined) application.$["android:usesCleartextTraffic"] = "true";
    return android;
  });
