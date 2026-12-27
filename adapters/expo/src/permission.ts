import type { RadioChoice } from "@syncmesh/procedures/device";

import { PermissionsAndroid, Platform } from "react-native";

/** What Android asks its owner for before a phone may be found and may look around, from version 12. */
const BLUETOOTH = [
  PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
  PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
  PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
];

/** Before version 12 a look around is a question about where the phone is. */
const BEFORE = [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];

/** Wi-Fi from phone to phone, and a hotspot, are asked for by themselves from version 13. */
const WIFI = PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES;

const wanted = (choice: RadioChoice) => {
  const version = Number(Platform.Version);
  if (version < 31) return BEFORE;
  const wifi = choice.has("wifi-aware") || choice.has("hotspot");
  const bluetooth = choice.has("bluetooth") ? BLUETOOTH : [];
  if (!wifi) return bluetooth;
  return version >= 33 ? [...bluetooth, WIFI] : [...bluetooth, ...BEFORE];
};

/**
 * Whether the radios may be used as things stand. On an iPhone only opening one says, so there
 * the answer is yes and the radio's own state says the rest.
 */
export const holdsPermission = async (choice: RadioChoice): Promise<boolean> => {
  if (Platform.OS !== "android") return true;
  const held = await Promise.all(wanted(choice).map((name) => PermissionsAndroid.check(name)));
  return held.every(Boolean);
};

/** Asks the phone's owner, where the platform has a question to ask before a radio opens. */
export const askPermission = async (choice: RadioChoice): Promise<boolean> => {
  if (Platform.OS !== "android") return true;
  const answers = await PermissionsAndroid.requestMultiple(wanted(choice));
  return wanted(choice).every((name) => answers[name] === PermissionsAndroid.RESULTS.GRANTED);
};
