// Runtime enforcement for defineContract contracts (#75).
//
// Contracts declare invariants and a state machine; until now nothing at
// runtime called them. These helpers let a write path:
//   - check every invariant that applies to an operation against the entity as
//     it will be after the write (enforceInvariants), and
//   - guard the UPDATE itself with the states the contract allows the operation
//     from, or with "not terminal" (sourceStates / terminalStates / sqlNotIn),
//     so a concurrent write can't slip past a read-then-write check.
//
// Structural types on purpose: any defineContract() result fits.

export interface EnforceableInvariant {
  name: string;
  check: (entity: unknown) => true | string;
  appliesTo: readonly string[];
}

export interface EnforceableContract {
  name: string;
  invariants?: readonly EnforceableInvariant[];
  // A null target means the operation deletes the entity.
  states?: { field: string; transitions: Record<string, Record<string, string | null>> };
}

/** An operation would leave an entity breaking its contract. */
export class ContractViolationError extends Error {
  readonly code = 'contract_violation';
  constructor(
    readonly contract: string,
    readonly operation: string,
    readonly violations: Array<{ invariant: string; message: string }>,
  ) {
    super(`${contract}.${operation} violates ${violations.map((v) => `${v.invariant} (${v.message})`).join('; ')}`);
    this.name = 'ContractViolationError';
  }
}

/** Every applicable invariant the entity breaks, empty when it satisfies them all. */
export function invariantViolations(
  contract: EnforceableContract,
  operation: string,
  entity: unknown,
): Array<{ invariant: string; message: string }> {
  const violations: Array<{ invariant: string; message: string }> = [];
  for (const invariant of contract.invariants ?? []) {
    if (!invariant.appliesTo.includes(operation)) continue;
    const result = invariant.check(entity);
    if (result !== true) violations.push({ invariant: invariant.name, message: result });
  }
  return violations;
}

/** Throws ContractViolationError when the entity breaks an invariant of the operation. */
export function enforceInvariants(contract: EnforceableContract, operation: string, entity: unknown): void {
  const violations = invariantViolations(contract, operation, entity);
  if (violations.length > 0) throw new ContractViolationError(contract.name, operation, violations);
}

function transitions(contract: EnforceableContract): Record<string, Record<string, string | null>> {
  if (!contract.states) throw new Error(`${contract.name} has no state machine`);
  return contract.states.transitions;
}

/** States the contract allows `operation` from. Throws for an operation no state allows. */
export function sourceStates(contract: EnforceableContract, operation: string): string[] {
  const from = Object.entries(transitions(contract))
    .filter(([, ops]) => Object.prototype.hasOwnProperty.call(ops, operation))
    .map(([state]) => state);
  if (from.length === 0) throw new Error(`${contract.name} has no transition for ${operation}`);
  return from;
}

/** States with no outgoing transitions. */
export function terminalStates(contract: EnforceableContract): string[] {
  return Object.entries(transitions(contract))
    .filter(([, ops]) => Object.keys(ops).length === 0)
    .map(([state]) => state);
}

// State names come from the contract source, never from input, but quote them
// properly anyway so a state containing a quote can't break the SQL.
const sqlList = (values: readonly string[]) => values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');

/** `column IN (...)`, for guarding an UPDATE with sourceStates(). */
export function sqlIn(column: string, values: readonly string[]): string {
  if (values.length === 0) throw new Error('sqlIn needs at least one value');
  return `${column} IN (${sqlList(values)})`;
}

/** `column NOT IN (...)`, for guarding an UPDATE with terminalStates(). */
export function sqlNotIn(column: string, values: readonly string[]): string {
  return values.length === 0 ? '1 = 1' : `${column} NOT IN (${sqlList(values)})`;
}
