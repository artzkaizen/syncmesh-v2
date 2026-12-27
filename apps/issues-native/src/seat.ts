import { deleteItemAsync, getItem, setItemAsync } from "expo-secure-store";

/** Whom the server took this phone for: what is sent with everything asked of it. */
const KEPT = "issues.seat";
let held = getItem(KEPT) ?? "";

export const token = (): string => held;

/** Keeps the seat the server gave, or gives it up. */
export const keepSeat = async (next: string): Promise<void> => {
  held = next;
  await (next === "" ? deleteItemAsync(KEPT) : setItemAsync(KEPT, next));
};
