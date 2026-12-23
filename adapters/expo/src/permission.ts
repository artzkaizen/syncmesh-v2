import { PermissionsAndroid, Platform } from "react-native";

/** What Android asks its owner for before a phone may be found and may look around, from version 12. */
const NEARBY = [
  PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
  PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
  PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
];

/** Before version 12 a look around is a question about where the phone is. */
const BEFORE = [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];

const wanted = () => (Number(Platform.Version) >= 31 ? NEARBY : BEFORE);

/**
 * Whether the radios may be used as things stand. On an iPhone only opening one says, so there
 * the answer is yes and the radio's own state says the rest.
 */
export const holdsPermission = async (): Promise<boolean> => {
  if (Platform.OS !== "android") return true;
  const held = await Promise.all(wanted().map((name) => PermissionsAndroid.check(name)));
  return held.every(Boolean);
};

/** Asks the phone's owner, where the platform has a question to ask before a radio opens. */
export const askPermission = async (): Promise<boolean> => {
  if (Platform.OS !== "android") return true;
  const answers = await PermissionsAndroid.requestMultiple(wanted());
  return wanted().every((name) => answers[name] === PermissionsAndroid.RESULTS.GRANTED);
};
