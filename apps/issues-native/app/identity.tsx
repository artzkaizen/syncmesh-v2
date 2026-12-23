import { useRouter } from "expo-router";

import { Picker } from "../src/picker";

/** The picker as a sheet over the app, for somebody who is in already. */
export default function IdentityScreen() {
  const router = useRouter();
  // `dismissTo`, so nothing behind the answer can ask the question again
  return <Picker onEntered={() => router.dismissTo("/")} />;
}
