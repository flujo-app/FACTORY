// flujo-factory/work-parts: plan very large jobs in parts (flujo-app/FACTORY#31). Independent of what a part contains:
// cut a dependency graph into parts and order them in waves, keep where each part stands in a ledger, mark parts for a new
// check when something they read changes, and share one budget between them. The team board uses the same pieces for
// factory_plan_parts (WORKFLOWS.md, "Plan large jobs in parts").
export { csrOf, reversed, components, partition, waves, dependencyWaves } from './partition.mjs';
export { PartLedger, fileLedgerStore, memoryLedgerStore, writeFileAtomic, PART_STATUSES, STATUS_WORDS } from './ledger.mjs';
export { shareFor, budgetState, ledgerShare, budgetText } from './budget.mjs';
