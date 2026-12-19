// Cases for `syncmesh/no-api-call-in-effect`, `syncmesh/no-void-api-call` and
// `syncmesh/no-member-on-mutation-call`. The repository lints nothing under tools/oxlint, so run
// this by hand from this directory:
//
//   ../../../../node_modules/.bin/oxlint --config .oxlintrc.json calls.tsx   # 11 diagnostics
//
// Every line under "should report" must produce one diagnostic, and nothing under
// "should NOT report" may produce any.

import * as React from "react";
import { useEffect, useInsertionEffect, useLayoutEffect } from "react";

declare const api: {
  issues: {
    view(input: { id: string }): Promise<unknown>;
    move(input: { id: string }): Promise<unknown>;
    get(input: { id: string }): { "~mesh": { run(): unknown } };
    remove: { can(input: { id: string }): { run(): unknown } };
  };
  $operations: { get(id: string): { subscribe(listener: () => void): () => void } };
};
declare const mesh: { api: typeof api };
declare const useApi: () => typeof api;
declare const client: typeof api;
declare const announce: (written: Promise<unknown>) => void;
declare const id: string;

export function Reported() {
  // should report — a write a render caused
  useEffect(() => {
    api.issues.view({ id });
  }, []);
  useLayoutEffect(() => void mesh.api.issues.view({ id }), []); // and the `void`: two
  useInsertionEffect(() => {
    announce(useApi().issues.view({ id }));
  }, []);
  React.useEffect(() => {
    const later = () => api.issues.move({ id }); // nested: the mount still arranged it
    later();
  }, []);
  return null;
}

export async function voided(): Promise<void> {
  // should report — a Result thrown away unread
  void api.issues.move({ id });
  void (await mesh.api.issues.move({ id }));
}

export function members(): unknown[] {
  // should report — a handle read off a call that hands back none
  return [
    api.issues.move({ id }).id,
    mesh.api.issues.move({ id }).committed,
    api.issues.move({ id }).then(() => undefined),
    useApi().issues.move({ id })["status"],
  ];
}

export function NotReported() {
  // should NOT report — the ledger is framework surface, and a subscription to it is what effects are for
  useEffect(() => api.$operations.get(id).subscribe(() => undefined), []);
  // nor a client under another name: the heuristic reads `api`, `.api` and `useApi()` only
  useEffect(() => {
    void client.issues.view({ id });
  }, []);
  return (
    <button
      // nor a write from the event that means it, its answer handed on
      onClick={() => announce(api.issues.move({ id }))}
      type="button"
    />
  );
}

export async function read(): Promise<unknown[]> {
  return [
    // should NOT report — a query descriptor is read through its adapter key
    api.issues.get({ id })["~mesh"].run(),
    // nor the awaited answer, nor a rehearsal reached through the leaf and run
    (await api.issues.move({ id })) ?? undefined,
    api.issues.remove.can({ id }).run(),
  ];
}
