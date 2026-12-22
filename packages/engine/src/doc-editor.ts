import type { PeerId, State } from "@syncmesh/kernel";
import type { DocColumns } from "@syncmesh/kernel";

import { getRecord } from "@syncmesh/kernel";
import { Result, omitUndefined } from "@syncmesh/result";

import type { DocAddress } from "./doc-log.js";
import type { EngineOptions } from "./options.js";
import type { StateLookup, Validator } from "./validate.js";

import { docEditProbe } from "./doc-rules.js";
import { DocChangeRefused, type ValidationError } from "./errors.js";

/** Who may edit a document, as an engine answers it. */
export interface DocEditorApi {
  /**
   * Whether `author` may edit the document at `doc` as this device holds its row, by the
   * validator this engine folds with: the row's `update` rule, the author's grant, its partitions
   * and revocations, exactly as a doc change from it would be judged (RFC-0023 §11). The authority
   * the validator names always may, except where a person is at this one: then it is they who may
   * or may not. Ok on an engine that validates nothing, which folds any
   * author's doc changes too.
   */
  readonly mayEditDoc: (author: PeerId, doc: DocAddress) => Result<void, ValidationError>;
}

export interface DocEditorDeps {
  readonly validate: Validator | undefined;
  readonly docs: DocColumns | undefined;
  readonly getState: () => State;
  readonly before: StateLookup;
  readonly peerId: PeerId;
  /** Whoever is at this device (`EngineOptions.person`). */
  readonly person?: EngineOptions["person"] | undefined;
}

export function createDocEditor(deps: DocEditorDeps): DocEditorApi {
  const { validate, docs, getState, before, peerId, person } = deps;
  return {
    mayEditDoc: (author, doc) => {
      if (validate === undefined) return Result.ok(undefined);
      const partition = getRecord(getState(), doc.table, doc.key)?.partition;
      const user = author === peerId ? person?.(partition) : undefined;
      if (author === validate.authority && user === undefined) return Result.ok(undefined);
      const adapter = docs?.get(doc.table)?.get(doc.column);
      if (adapter === undefined)
        return Result.err(
          new DocChangeRefused({
            ...doc,
            rung: "column",
            message: `${doc.table}.${doc.column} is not a document column`,
          }),
        );
      const probe = docEditProbe(author, doc, adapter, partition);
      return validate.validate({ ...probe, ...omitUndefined({ user }) }, before);
    },
  };
}
