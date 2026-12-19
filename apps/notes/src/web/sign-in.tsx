import { useState } from "react";

import { announceSession, authClient } from "./auth-client.js";

/** Email and password, as better-auth takes them. Signing in tells the worker who is here. */
export function SignIn() {
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<string>();

  const submit = async (form: FormData) => {
    const email = String(form.get("email"));
    const password = String(form.get("password"));
    const answered = creating
      ? await authClient.signUp.email({ email, password, name: String(form.get("name")) })
      : await authClient.signIn.email({ email, password });
    if (answered.error) setFailure(answered.error.message ?? "That did not work.");
    else announceSession();
  };

  return (
    <form action={submit} aria-label={creating ? "Create account" : "Sign in"}>
      <h1>Notes</h1>
      {creating ? <input name="name" placeholder="Your name" required /> : null}
      <input name="email" type="email" placeholder="Email" required />
      <input name="password" type="password" placeholder="Password" minLength={8} required />
      <button type="submit">{creating ? "Create account" : "Sign in"}</button>
      <button type="button" onClick={() => setCreating(!creating)}>
        {creating ? "I have an account" : "I need an account"}
      </button>
      {failure === undefined ? null : <p role="alert">{failure}</p>}
    </form>
  );
}
