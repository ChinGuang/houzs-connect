import { getCloudflareContext } from "@opennextjs/cloudflare";

/**
 * Flow trace lines for Cloudflare Workers Logs.
 *
 * The Worker has [observability] on (wrangler.toml), so every console.log is
 * kept and searchable in the Cloudflare dashboard (Workers -> houzs-connect ->
 * Observability). Before this, those logs only showed THAT a request happened;
 * which Sales Order a Confirm tap was recorded against lived in the database
 * alone (automation_run.log), which the people investigating a wrong tap could
 * not read (HC-SO-2609-213 / 229, 2026-12).
 *
 * One object per line, so Cloudflare indexes each field and a query can filter
 * on it: `trace = "flow"` for all of them, plus `phone`, `ref`, `run_id` or
 * `event`. Events, in the order a delivery conversation produces them:
 *   erp_webhook  the ERP wrote order fields onto the contact (a send or a sync)
 *   run_start    a flow run began, and the order it is pinned to
 *   tap          the customer tapped a button / replied, and the run that took it
 *   callback     the flow called the ERP: the order it NAMED, and the reply
 *
 * No message text, name, address or bank block — order numbers, amounts,
 * statuses and the phone only. Never throws: a trace must not break a flow.
 */
export type FlowTraceEvent = "erp_webhook" | "run_start" | "tap" | "callback";

/*
  COST GUARDS. Cloudflare bills log ingestion by the GB (Observability pricing,
  from 2026-12-01), and these lines share the account's allowance with every
  other Worker's logs. Three things keep them a rounding error:
    - FLOW_TRACE = "0" (wrangler.toml [vars] or the dashboard) turns every line
      off without a code change.
    - Every string field is cut to MAX_FIELD characters, so one line stays
      well under a kilobyte whatever an ERP reply contains.
    - The caller skips the one high-volume, zero-information case: a contact
      sync that leaves ref_1 as it was (see handleErpWebhook).
*/
const MAX_FIELD = 300;

function traceOff(): boolean {
  if (process.env.FLOW_TRACE === "0") return true;
  try {
    // `next dev` and the Worker put vars on the Cloudflare env, not process.env.
    return (getCloudflareContext().env as { FLOW_TRACE?: string }).FLOW_TRACE === "0";
  } catch {
    return false; // not inside the Worker (seed script, tests)
  }
}

export function flowTrace(event: FlowTraceEvent, fields: Record<string, unknown>): void {
  try {
    if (traceOff()) return;
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || v === "") continue;
      clean[k] = typeof v === "string" && v.length > MAX_FIELD ? `${v.slice(0, MAX_FIELD)}…` : v;
    }
    console.log({ trace: "flow", event, ...clean });
  } catch {
    // logging only
  }
}

/** What a callback body tells the ERP: the event and the order(s) it names.
 *  Read from the interpolated body, so it is exactly what was sent. */
export function callbackTarget(body: string): { event?: string; ref?: string; refs?: string } {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const pick = (k: string) => (typeof parsed?.[k] === "string" && parsed[k] ? String(parsed[k]) : undefined);
    return { event: pick("event"), ref: pick("ref"), refs: pick("refs") };
  } catch {
    return {};
  }
}
