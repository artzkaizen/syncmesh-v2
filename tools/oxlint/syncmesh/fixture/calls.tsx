// Cases for `syncmesh/no-api-call-in-effect`, `syncmesh/no-void-api-call` and
// `syncmesh/no-member-on-mutation-call`. The repository lints nothing under tools/oxlint, so run
// this by hand from this directory:
//
//   ../../../../node_modules/.bin/oxlint --config .oxlintrc.json calls.tsx   # 15 diagnostics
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
    remove: {
      can(input: { id: string }): PromiseLike<unknown> & { "~mesh": { key: string } };
    };
  };
  $operations: { get(id: string): { subscribe(listener: () => void): () => void } };
};
declare const mesh: { api: typeof api };
// the client of plan/api-redesign.md: procedures under `api`, its own members beside it
declare const device: {
  api: {
    notes: {
      add(input: { id: string }): Promise<{ isErr(): boolean; value: { status(): unknown } }>;
      list(): PromiseLike<unknown> & { "~mesh": { key: string } };
    };
  };
  active: { set(next: { organizationId: string }): void };
  writes: { onCorrected(listener: () => void): () => void };
};
declare const useQuery: (call: unknown) => unknown;
declare const useCan: (question: unknown) => boolean;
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
  // the client's procedures are under `api`, and a write there is the same write
  useEffect(() => {
    announce(device.api.notes.add({ id }));
  }, []);
  return null;
}

export async function voided(): Promise<void> {
  // should report — a Result thrown away unread
  void api.issues.move({ id });
  void (await mesh.api.issues.move({ id }));
  void device.api.notes.add({ id });
}

export function members(): unknown[] {
  // should report — a handle read off a call that hands back none
  return [
    api.issues.move({ id }).id,
    mesh.api.issues.move({ id }).committed,
    api.issues.move({ id }).then(() => undefined),
    useApi().issues.move({ id })["status"],
    // the write is what the call resolves to, so its status is not on the call
    device.api.notes.add({ id }).status,
    device.api.notes.add({ id }).value,
  ];
}

export function NotReported() {
  // should NOT report — the ledger is framework surface, and a subscription to it is what effects are for
  useEffect(() => api.$operations.get(id).subscribe(() => undefined), []);
  // nor a client under another name: the heuristic reads `api`, `.api` and `useApi()` only
  useEffect(() => {
    void client.issues.view({ id });
  }, []);
  // nor the client's own members: a subscription and a setting are what effects are for
  useEffect(() => device.writes.onCorrected(() => undefined), []);
  useEffect(() => device.active.set({ organizationId: id }), []);
  // nor a read or a rehearsal handed to its hook during render
  useQuery(device.api.notes.list());
  useCan(api.issues.remove.can({ id }));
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
    await api.issues.remove.can({ id }),
    api.issues.remove.can({ id })["~mesh"].key,
    device.api.notes.list()["~mesh"].key,
    // nor the write itself, read after the await that produced it
    (await device.api.notes.add({ id })).value.status(),
  ];
}
