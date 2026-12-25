import { announce } from "../overrule.js";

/** A write as the screen waits on it: made, or not made and why. */
interface Answer {
  readonly isErr: () => boolean;
  readonly error?: { readonly _tag?: string; readonly message: string };
}

/**
 * Waits for a write somebody asked for, and puts why on the screen where this device refused it.
 * One that changed nothing, as a reaction tapped twice, was not refused.
 *
 * @example
 * onClick={() => say(api.issues.setStatus({ id, status }))}
 */
export const say = async (write: Promise<Answer>): Promise<void> => {
  const { error } = await write;
  if (error === undefined || error._tag === "NothingWritten") return;
  announce(crypto.randomUUID(), error.message);
};
