/**
 * The order a run was SENT for, pinned on the run.
 *
 * A contact is one row per phone with ONE flat set of order fields (ref_1,
 * refs_all, amount, …), and every ERP webhook merges over it — including the
 * ERP's half-hourly contact sync and any later send about a DIFFERENT order of the same
 * customer. A run that read those fields live therefore answered for whatever
 * order was written last, not the one its opener named: live 2026-12, a
 * delivery message for HC-SO-2609-213 was confirmed the next day, by which time
 * the contact's ref_1 was HC-SO-2609-229 — the ERP marked 229 "Done Scheduling"
 * and the balance message quoted 229's amount.
 *
 * So the fields that say WHICH order (and how much, whose bank, where the tap
 * goes back) are copied from the send's own payload onto the run when it starts
 * and laid over the live contact attributes for the rest of that run. Fields a
 * flow WRITES (button_status, amended_delivery_date, house_type, …) are
 * deliberately not here: a pinned copy would hide the customer's own answer.
 */

// Only what a flow reads AFTER it has waited for the customer. A field read
// only when the opener is sent (order_total, company_code, delivery_date_N, …)
// cannot go stale and is not here. Add a field when a step after a wait starts
// reading it.
const PINNED_KEYS = new Set([
  "refs_all", // every ERP callback
  "amount", // balance check + balance message
  "bank_block", // balance message
  "callback_url", // every ERP callback
  "company_signature", // disposal fee message
  "disposal_block", // disposal fee message
  "assr_leg", // service arrangement callback
]);
// ref_1, ref_2, … — the order numbers the callbacks and confirmations name.
const PINNED_LINE = /^ref_\d+$/;

export type PinnedAttrs = Record<string, string>;

/** The order fields of ONE ERP send, exactly as it carried them ('' included: an
 *  opener sends amount '' for "no balance", and that must beat a stale amount). */
export function pinOrderAttrs(attributes?: Record<string, unknown> | null): PinnedAttrs {
  const out: PinnedAttrs = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value == null) continue;
    if (PINNED_KEYS.has(key) || PINNED_LINE.test(key)) out[key] = String(value);
  }
  return out;
}

/** Read a run's stored pin back (context is untyped jsonb). */
export function readPinned(context: unknown): PinnedAttrs {
  const pinned = (context as { pinned?: unknown } | null)?.pinned;
  return pinned && typeof pinned === "object" ? pinOrderAttrs(pinned as Record<string, unknown>) : {};
}

/** Live contact attributes with the run's pinned order fields laid over them. */
export function withPinned(live: unknown, pinned: PinnedAttrs): Record<string, unknown> {
  const base = live && typeof live === "object" ? (live as Record<string, unknown>) : {};
  return { ...base, ...pinned };
}
