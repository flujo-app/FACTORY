// One budget for all parts of a large job (flujo-app/FACTORY#31, taken from Greenswarm's engines/lib/parts/money.mjs).
// The limits hold for the whole job: each part may spend only its share of what is left, shared between the parts that
// can run side by side, and what the parts being worked on hold is set aside first. A budget can be anything countable:
// dollars, GPU hours, minutes of agent work, attempts.

const round = (x) => Math.round(x * 100) / 100;

/**
 * What the next part may spend, or { refused, left, cap } when a limit is reached.
 *   limits: { kind: cap } (0 or missing: no limit of that kind)
 *   spent: { kind: amount } spent so far by every attempt of every part
 *   reserved: { kind: amount } held by the parts being worked on now
 *   slots: how many more parts may start side by side now; waiting: how many parts are still to do
 *   floor: { kind: amount } below which a share is not worth starting (default: anything above 0)
 * The last part to do may use all that is left.
 */
export function shareFor({ limits = {}, spent = {}, reserved = {}, slots = 1, waiting = 1, floor = {} }) {
  const share = {};
  for (const [kind, cap] of Object.entries(limits)) {
    if (!cap) continue;
    const left = cap - (spent[kind] ?? 0) - (reserved[kind] ?? 0);
    const each = left / Math.max(1, Math.min(slots, waiting));
    if (!(each > 0) || each < (floor[kind] ?? 0)) return { refused: kind, left: round(Math.max(0, left)), cap };
    share[kind] = round(each);
  }
  return { share };
}

/** Each limit with what is spent, what is held and what is left: { kind: { limit, spent, reserved, left } }. */
export function budgetState(limits = {}, { spent = {}, reserved = {} } = {}) {
  return Object.fromEntries(Object.entries(limits).filter(([, cap]) => cap).map(([kind, cap]) => {
    const used = round(spent[kind] ?? 0), held = round(reserved[kind] ?? 0);
    return [kind, { limit: cap, spent: used, reserved: held, left: round(Math.max(0, cap - used - held)) }];
  }));
}

/**
 * The share of the next part of a ledger (PartLedger): what is spent and held comes from its parts, and every part not
 * finished and not being worked on now still waits, unless `waiting` says otherwise. `slots`: how many more parts may
 * start side by side now.
 */
export function ledgerShare(ledger, limits, { slots = 1, floor = {}, waiting } = {}) {
  const counts = ledger.counts(), totals = ledger.totals();
  waiting ??= counts.planned + counts['needs-check'] + counts.failed;
  return shareFor({ limits, spent: totals.spent, reserved: totals.reserved, slots, waiting, floor });
}

/** A budget in plain words: "41 of 120 minutes used, 30 held for parts being worked on, 49 left". */
export function budgetText(state, units = {}) {
  return Object.entries(state).map(([kind, b]) => {
    const unit = units[kind] ?? kind;
    return `${b.spent} of ${b.limit} ${unit} used${b.reserved ? `, ${b.reserved} held for parts being worked on` : ''}, ${b.left} left`;
  }).join('; ');
}
