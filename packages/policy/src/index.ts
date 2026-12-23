export type { AllowBlock, AllowEntry, CompareOp, Operation, PolicyNode } from "./ast.js";
export {
  MAX_OPERATORS,
  all,
  allowEntry,
  allow,
  any,
  blockClaims,
  changed,
  claimEquals,
  claimHas,
  claimIncludes,
  deny,
  every,
  granted,
  gt,
  gte,
  is,
  isIn,
  lt,
  lte,
  ne,
  nodeOperands,
  not,
  operatorCount,
  outerRole,
  owner,
  patchOnly,
  resolveAllow,
  role,
  roleAt,
  rowIs,
  ruleClaimNames,
  rules,
  some,
} from "./ast.js";
export type { TestOp } from "./compare.js";
export type { ArithmeticOp, Operand, ScalarKind } from "./value.js";
export { claimAt, operandParts, scalarKind } from "./value.js";
export type { PolicyContext, PolicyGrant, RoleSet } from "./evaluate.js";
export { NO_ROLES, evaluate, roleAtLeast, truth } from "./evaluate.js";
export type { PolicyStep, PolicyVerdict } from "./explain.js";
export { explain, storedColumns } from "./explain.js";
export type { PolicyDoc } from "./doc.js";
export { MalformedPolicy, parsePolicyDoc, parseRule } from "./doc.js";
export { ruleText } from "./text.js";
export type { ValueRule } from "./words.js";
export { operandWords, valueRuleWords } from "./words.js";
