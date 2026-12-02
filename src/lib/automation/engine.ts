import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureAutomationRunColumns } from "@/db/ensure-automation-run";
import { setConversationClosedAt } from "@/db/ensure-conversation-closed-at";
import {
  automation as automationTable,
  automationRun,
  contact as contactTable,
  contactTag,
  conversation as conversationTable,
  conversationTag,
  form as formTable,
  message,
  tag as tagTable,
} from "@/db/schema";
import { asGraph, type FlowGraph, type FlowNode } from "./types";
import { CUSTOMER_DATE_KEYS, DELIVERY_DATE_HISTORY_KEY } from "./delivery-history";
import { dueAt } from "./time";
import { callRestApi, type RestBindings, type RestSecrets } from "./rest";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { applyParams, cleanParam, interpolate } from "./vars";
import { readPinned, withPinned, type PinnedAttrs } from "./order-pin";
import { callbackTarget, flowTrace } from "./trace";
import { attrs } from "@/lib/format";
import { getOrCreateConversation, sendOutbound } from "@/lib/whatsapp/transport";
import { approvedTemplateBody } from "@/lib/whatsapp/templates";
import { generateAgentReply } from "@/lib/ai";
import { enrollContactInDrip, removeContactFromDrip } from "@/lib/drip";

/**
 * Automation runtime. Interprets a FlowGraph node-by-node, performing side
 * effects (send message, set attribute, tag, assign) and pausing on nodes that
 * await customer input (ask_buttons / collect_input) or time (delay). Progress
 * is persisted on AutomationRun so a run can resume on the next event.
 */

const MAX_STEPS = 100; // safety against cycles

/** Hostnames served by the ERP worker, all answered by the one ERP binding. */
const ERP_HOSTS = ["erp.houzscentury.com"];

function erpBindings(): RestBindings {
  let erp: CloudflareEnv["ERP"];
  try {
    erp = getCloudflareContext().env.ERP;
  } catch {
    erp = undefined; // not inside the Worker (seed script, tests)
  }
  if (!erp) return {};
  return Object.fromEntries(ERP_HOSTS.map((h) => [h, erp]));
}
/** PR preview or staging. Read from the Worker env as well: `next dev` puts
 *  .dev.vars there but not on process.env. */
function isPreview(): boolean {
  if (process.env.CONNECT_PREVIEW === "1") return true;
  try {
    return getCloudflareContext().env.CONNECT_PREVIEW === "1";
  } catch {
    return false; // not inside the Worker (seed script, tests)
  }
}
const MAX_JUMP_DEPTH = 10; // safety against jump_to_automation chains forming a cycle

function nextNodeId(
  graph: FlowGraph,
  fromId: string,
  branch?: string
): string | undefined {
  const edges = graph.edges.filter((e) => e.from === fromId);
  if (branch) {
    const exact = edges.find((e) => e.branch === branch);
    if (exact) return exact.to;
  }
  const dflt = edges.find((e) => e.branch == null || e.branch === "default");
  return (dflt ?? edges[0])?.to;
}

function findNode(graph: FlowGraph, id: string): FlowNode | undefined {
  return graph.nodes.find((n) => n.id === id);
}

/** ONE statement: the key is merged into the jsonb in Postgres, so no read
 *  round trip (every query is a region hop) and no lost update when two runs
 *  write the same contact at once. */
async function setContactAttr(contactId: string, key: string, value: string) {
  const db = getDb();
  const patch = JSON.stringify({ [key]: value });
  // A customer-submitted delivery/service date also lands in the durable
  // `delivery_date_history` record (the form overwrites the live attribute, so
  // without this every earlier preferred date is lost). One extra array element,
  // appended atomically in the same jsonb merge — no read-modify-write.
  if (CUSTOMER_DATE_KEYS.has(key) && value.trim() !== "") {
    const entry = JSON.stringify({ date: value, source: "customer", at: new Date().toISOString() });
    // Append to the history unless the last entry is already this same customer
    // date — the amend loop can re-submit the same date, which should not be
    // recorded twice in a row.
    await db
      .update(contactTable)
      .set({
        attributes: sql`coalesce(${contactTable.attributes}, '{}'::jsonb) || ${patch}::jsonb || case
          when coalesce(${contactTable.attributes} -> ${DELIVERY_DATE_HISTORY_KEY} -> -1 ->> 'date', '') = ${value}
           and coalesce(${contactTable.attributes} -> ${DELIVERY_DATE_HISTORY_KEY} -> -1 ->> 'source', '') = 'customer'
          then '{}'::jsonb
          else jsonb_build_object(${DELIVERY_DATE_HISTORY_KEY}, coalesce(${contactTable.attributes} -> ${DELIVERY_DATE_HISTORY_KEY}, '[]'::jsonb) || ${entry}::jsonb)
        end`,
      })
      .where(eq(contactTable.id, contactId));
    return;
  }
  await db
    .update(contactTable)
    .set({ attributes: sql`coalesce(${contactTable.attributes}, '{}'::jsonb) || ${patch}::jsonb` })
    .where(eq(contactTable.id, contactId));
}

async function ensureTag(companyId: string, name: string) {
  const db = getDb();
  const [row] = await db
    .insert(tagTable)
    .values({ companyId, name })
    .onConflictDoUpdate({
      target: [tagTable.companyId, tagTable.name],
      set: { name },
    })
    .returning();
  return row;
}

interface RunCtx {
  runId: string;
  automationId: string;
  graph: FlowGraph;
  companyId: string;
  contactId: string;
  conversationId: string;
  contactName: string | null;
  contactPhone: string;
  /** how many jump_to_automation handoffs led here; caps a jump cycle. */
  jumpDepth: number;
  /** Staff member who started this run from the ERP ("Send Now"), so a failed
   *  bot send alerts them (HC-0232). Null for every other trigger. */
  sentByMemberId: string | null;
  /** The order fields of the ERP send that started this run (order-pin.ts),
   *  read in place of the contact's live ones. Empty for every other trigger. */
  pinned: PinnedAttrs;
}

/** Append ONE entry to the run's log in Postgres — one statement, not a read
 *  of the whole log and a write of it back (two region hops per node, and a
 *  lost entry when two steps of the same run overlap). */
async function logStep(runId: string, entry: Record<string, unknown>) {
  const db = getDb();
  const row = JSON.stringify([{ ...entry, at: new Date().toISOString() }]);
  await db
    .update(automationRun)
    .set({ log: sql`coalesce(${automationRun.log}, '[]'::jsonb) || ${row}::jsonb` })
    .where(eq(automationRun.id, runId));
}

/** Execute one node; returns { next } to continue, or { pause } to stop and wait. */
async function execNode(
  node: FlowNode,
  ctx: RunCtx
): Promise<{ next?: string } | { pause: "button" | "text" | "form" | "delay"; resumeAt?: Date; branch?: never }> {
  const db = getDb();
  const d = node.data ?? {};
  const liveAttrs = (await db.query.contact.findFirst({ where: eq(contactTable.id, ctx.contactId) }))?.attributes;
  const varCtx = {
    full_name: ctx.contactName,
    phone: ctx.contactPhone,
    // Live contact attributes, with the order this run was sent for laid over
    // them: the contact's ref_1 / amount may by now describe another order.
    attributes: withPinned(liveAttrs, ctx.pinned),
    run_id: ctx.runId,
  };

  switch (node.type) {
    case "trigger":
      return { next: nextNodeId(ctx.graph, node.id) };

    case "send_text": {
      await sendOutbound(ctx.conversationId, interpolate(d.message ?? "", varCtx), {
        isBot: true, sentByMemberId: ctx.sentByMemberId ?? undefined,
      });
      await logStep(ctx.runId, { node: node.id, type: node.type });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "ask_buttons": {
      await sendOutbound(ctx.conversationId, interpolate(d.message ?? "", varCtx), {
        isBot: true, sentByMemberId: ctx.sentByMemberId ?? undefined,
        buttons: d.buttons ?? [],
      });
      await logStep(ctx.runId, { node: node.id, type: node.type, awaiting: "button" });
      return { pause: "button" };
    }

    case "collect_input": {
      await sendOutbound(ctx.conversationId, interpolate(d.message ?? "", varCtx), {
        isBot: true, sentByMemberId: ctx.sentByMemberId ?? undefined,
      });
      await logStep(ctx.runId, { node: node.id, type: node.type, awaiting: "text" });
      return { pause: "text" };
    }

    case "send_template": {
      // An approved WhatsApp template — the only thing Meta will deliver to OPEN a
      // conversation (outside the 24h customer-service window), so every business-
      // initiated first message uses this. transport sends via the template path in
      // LIVE and records `message` so the inbox shows the sentence; templateParams
      // fill the body's {{1}}, {{2}}, … in order. With buttons (the template's quick
      // replies) the run pauses for the tap and edges branch on the button id, just
      // like ask_buttons; without them it is a one-shot send like send_text.
      // cleanParam after interpolate: Meta rejects a body parameter that
      // contains a newline or tab (132000-class, whole send lost), so a
      // multi-line field such as {bank_block} must be flattened to one line.
      // Single-line fields (names, refs, dates) are unchanged by it.
      const params = (d.templateParams ?? []).map((p) => cleanParam(interpolate(String(p), varCtx)));
      const awaiting = !!(d.buttons && d.buttons.length > 0);
      // The thread shows the approved body with these params, not `message`:
      // the delivery flows' 2/3/4-order openers all carry the 1-order
      // `message`, so a 2-order send read as one order in the inbox
      // (HC-SO-013256 + 013258, 2026-10-29). `message` stays the fallback
      // for DEMO and for a template Meta's list cannot give us.
      const approved = d.templateName ? await approvedTemplateBody(d.templateName, d.templateLang ?? "en") : null;
      const shown = approved ? applyParams(approved, params) : interpolate(d.message ?? "", varCtx);
      await sendOutbound(ctx.conversationId, shown, {
        isBot: true, sentByMemberId: ctx.sentByMemberId ?? undefined,
        ...(d.templateName
          ? { template: { name: d.templateName, lang: d.templateLang, params } }
          : {}),
        ...(awaiting ? { buttons: d.buttons } : {}),
      });
      await logStep(ctx.runId, {
        node: node.id,
        type: node.type,
        template: d.templateName,
        ...(awaiting ? { awaiting: "button" } : {}),
      });
      return awaiting ? { pause: "button" } : { next: nextNodeId(ctx.graph, node.id) };
    }

    case "send_form": {
      // Send a Meta WhatsApp Flow form. d.formId points at a houzs-connect form
      // whose PUBLISHED meta flow id is what's actually sent; flow_token = the run
      // id so the submission resumes THIS run. A missing / unpublished form sends
      // nothing and continues, so a not-yet-published form never hangs the flow.
      //
      // "Published" is the form's STATUS, not the presence of a flow id: a
      // Publish that Meta refuses still records the DRAFT flow's id (so the next
      // attempt adopts it instead of creating another), and sending that id is
      // refused too — live 2026-10-07 the Property Details form (draft, id
      // recorded, "Blocked by Integrity") was sent, Meta answered 139000, and
      // the run sat waiting for a form the customer never got, so the button
      // questions behind this node never ran.
      const formRow = d.formId
        ? await db.query.form.findFirst({ where: eq(formTable.id, d.formId) })
        : null;
      const flowId = formRow?.status === "published" ? (formRow.metaFlowId ?? "") : "";
      if (!flowId) {
        await logStep(ctx.runId, { node: node.id, type: node.type, skipped: "form not published" });
        return { next: nextNodeId(ctx.graph, node.id) };
      }
      const sent = await sendOutbound(ctx.conversationId, interpolate(d.message ?? "", varCtx), {
        isBot: true, sentByMemberId: ctx.sentByMemberId ?? undefined,
        flow: {
          flowId,
          flowToken: ctx.runId,
          cta: d.flowCta || "Open form",
          screen: d.flowScreen || "FORM",
        },
      });
      // A form Meta refused (or a blocked contact) never comes back filled in:
      // waiting for it would hang the run. Record why and carry on to whatever
      // follows — for the delivery flows, the same questions as buttons.
      const sentRow = sent ? await db.query.message.findFirst({ where: eq(message.id, sent.id) }) : null;
      if (!sentRow || sentRow.status === "FAILED") {
        const reason =
          (sentRow?.interactivePayload as { reason?: string } | null)?.reason ?? "message not sent";
        await logStep(ctx.runId, { node: node.id, type: node.type, skipped: `form refused: ${reason}` });
        return { next: nextNodeId(ctx.graph, node.id) };
      }
      await logStep(ctx.runId, { node: node.id, type: node.type, awaiting: "form", formId: d.formId });
      return { pause: "form" };
    }

    case "ai_agent_reply": {
      const lastIn = await db.query.message.findFirst({
        where: and(
          eq(message.conversationId, ctx.conversationId),
          eq(message.direction, "IN")
        ),
        orderBy: desc(message.createdAt),
      });
      const reply = await generateAgentReply({
        systemPrompt: d.message,
        lastCustomerMessage: lastIn?.body ?? "",
        contactName: ctx.contactName,
        attributes: attrs(varCtx.attributes),
      });
      await sendOutbound(ctx.conversationId, reply, { isBot: true, sentByMemberId: ctx.sentByMemberId ?? undefined });
      await logStep(ctx.runId, { node: node.id, type: node.type });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "set_attribute": {
      if (d.key) await setContactAttr(ctx.contactId, d.key, interpolate(String(d.value ?? ""), varCtx));
      await logStep(ctx.runId, { node: node.id, type: node.type, key: d.key, value: d.value });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "add_tag": {
      if (d.tag) {
        const tag = await ensureTag(ctx.companyId, d.tag);
        await db
          .insert(contactTag)
          .values({ contactId: ctx.contactId, tagId: tag.id })
          .onConflictDoNothing();
        await db
          .insert(conversationTag)
          .values({ conversationId: ctx.conversationId, tagId: tag.id })
          .onConflictDoNothing();
      }
      await logStep(ctx.runId, { node: node.id, type: node.type, tag: d.tag });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "remove_tag": {
      if (d.tag) {
        const tag = await db.query.tag.findFirst({
          where: and(eq(tagTable.companyId, ctx.companyId), eq(tagTable.name, d.tag)),
        });
        if (tag) {
          await db
            .delete(contactTag)
            .where(and(eq(contactTag.contactId, ctx.contactId), eq(contactTag.tagId, tag.id)));
          await db
            .delete(conversationTag)
            .where(
              and(
                eq(conversationTag.conversationId, ctx.conversationId),
                eq(conversationTag.tagId, tag.id)
              )
            );
        }
      }
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "assign": {
      const set: { assignedAgentId?: string; assignedDepartmentId?: string } = {};
      if (d.memberId != null) set.assignedAgentId = d.memberId;
      if (d.departmentId != null) set.assignedDepartmentId = d.departmentId;
      if (Object.keys(set).length) {
        await db
          .update(conversationTable)
          .set(set)
          .where(eq(conversationTable.id, ctx.conversationId));
      }
      await logStep(ctx.runId, { node: node.id, type: node.type });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "set_status": {
      const status = (d.status ?? "OPEN").toUpperCase();
      if (["OPEN", "CLOSED", "QUEUE", "PENDING"].includes(status)) {
        await db
          .update(conversationTable)
          .set({ status: status as "OPEN" | "CLOSED" | "QUEUE" | "PENDING" })
          .where(eq(conversationTable.id, ctx.conversationId));
        // Keep closed_at in step with the status (dashboard resolution time).
        await setConversationClosedAt(db, ctx.conversationId, status === "CLOSED");
      }
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "criteria_router": {
      const values = attrs(varCtx.attributes);
      const lookup: Record<string, string> = {
        ...values,
        full_name: ctx.contactName ?? "",
        phone: ctx.contactPhone,
      };
      for (const rule of d.rules ?? []) {
        const v = lookup[rule.field];
        const has = v != null && v !== "";
        let match = false;
        if (rule.op === "set") match = has;
        else if (rule.op === "unset") match = !has;
        else if (rule.op === "eq") match = has && v === rule.value;
        else if (rule.op === "neq") match = v !== rule.value;
        else if (rule.op === "contains") match = has && v.includes(rule.value ?? "");
        if (match) {
          await logStep(ctx.runId, { node: node.id, type: node.type, matched: rule.branch });
          return { next: nextNodeId(ctx.graph, node.id, rule.branch) };
        }
      }
      return { next: nextNodeId(ctx.graph, node.id, "default") };
    }

    case "call_rest_api": {
      // Staging and PR previews must never reach the ERP or a live sheet: a
      // preview shares production data, and staging's flows are test copies.
      if (isPreview()) {
        await logStep(ctx.runId, { node: node.id, type: node.type, skipped: "preview" });
        return { next: nextNodeId(ctx.graph, node.id) };
      }
      // Real outbound HTTP (see lib/automation/rest.ts). callRestApi never
      // throws: a dead endpoint is logged and the flow carries on, because the
      // customer conversation must survive a failed ERP/Sheet write.
      // Header-only secrets (`{secret:NAME}`), read here so rest.ts stays
      // pure. ERP_CALLBACK_KEY = the ERP's CHAT_CALLBACK_KEY, which
      // /api/chat-callback checks as X-Chat-Key.
      const secrets: RestSecrets = { ERP_CALLBACK_KEY: process.env.ERP_CALLBACK_KEY };
      // The ERP over its Service Binding when the Worker has one (wrangler.toml
      // [[services]] ERP -> autocount-sync-api); absent in local dev / scripts,
      // where the call simply goes over the network.
      const res = await callRestApi(d, varCtx, { secrets, bindings: erpBindings() });
      // Which order this call NAMED — the one fact the response alone does not
      // prove. Kept on the run log and sent to Cloudflare's logs (trace.ts).
      const target = callbackTarget(typeof d.body === "string" ? interpolate(d.body, varCtx) : "");
      flowTrace("callback", {
        run_id: ctx.runId,
        phone: ctx.contactPhone,
        node: node.id,
        callback: target.event,
        ref: target.ref,
        refs: target.refs,
        // The contact's ref_1 right now. Different from `ref` = the contact was
        // overwritten by another order after this run's opener went out.
        contact_ref_1: attrs(liveAttrs).ref_1,
        ok: res.ok,
        status: res.status,
        error: res.error,
        response: res.snippet,
      });
      await logStep(ctx.runId, {
        node: node.id,
        type: node.type,
        method: res.method,
        url: res.url,
        ok: res.ok,
        status: res.status,
        ...(target.ref ? { sent: target } : {}),
        response: res.snippet,
        ...(res.error ? { error: res.error } : {}),
        ...(res.missingSecrets ? { missingSecrets: res.missingSecrets } : {}),
        // Who answered a failed call (edge vs the ERP worker) and which path it
        // took — the two questions the 2026-10-05 callback hunt needed answered.
        ...(res.via ? { via: res.via } : {}),
        ...(res.responseHeaders ? { responseHeaders: res.responseHeaders } : {}),
      });
      // Only a successful call may overwrite an attribute — persisting an error
      // page would poison later criteria_router branches on that key.
      if (res.ok && d.saveResponseTo) {
        await setContactAttr(ctx.contactId, String(d.saveResponseTo), res.text);
      }
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "opt_in":
    case "opt_out": {
      await db
        .update(contactTable)
        .set({ marketingOptIn: node.type === "opt_in" })
        .where(eq(contactTable.id, ctx.contactId));
      await logStep(ctx.runId, { node: node.id, type: node.type });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "add_to_drip":
    case "remove_from_drip": {
      // d.campaignId is the drip campaign id (the builder's drip dropdown sets it).
      if (d.campaignId) {
        if (node.type === "add_to_drip") {
          const result = await enrollContactInDrip(db, d.campaignId, ctx.contactId);
          await logStep(ctx.runId, { node: node.id, type: node.type, drip: d.campaignName, result });
        } else {
          await removeContactFromDrip(db, d.campaignId, ctx.contactId);
          await logStep(ctx.runId, { node: node.id, type: node.type, drip: d.campaignName });
        }
      } else {
        await logStep(ctx.runId, { node: node.id, type: node.type, skipped: "no drip selected" });
      }
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "jump_to_automation": {
      // Hand the contact to the target automation (a fresh run from its trigger),
      // then END this run — the target takes over. A missing target, a self-jump,
      // or exceeding the depth cap is a no-op that just continues, so a mis-built
      // flow neither dead-ends nor loops forever.
      const target = typeof d.targetAutomationId === "string" ? d.targetAutomationId : "";
      const canJump = target !== "" && target !== ctx.automationId && ctx.jumpDepth < MAX_JUMP_DEPTH;
      await logStep(ctx.runId, { node: node.id, type: node.type, target, jumped: canJump });
      if (canJump) {
        // The target carries on the same send, so it answers for the same order.
        await startRun(target, ctx.contactId, { pinned: ctx.pinned }, ctx.jumpDepth + 1);
        return { next: undefined };
      }
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "google_sheets":
    case "eval": {
      // STUB: config is captured + persisted in the graph and the run continues,
      // but the side effect is not executed yet. Kept as a pass-through so a flow
      // built around it does not dead-end.
      await logStep(ctx.runId, { node: node.id, type: node.type, stub: true });
      return { next: nextNodeId(ctx.graph, node.id) };
    }

    case "delay": {
      // Pause until now + the configured delay. The scheduler (sweeper.ts) wakes
      // the run after resumeAt and continues from the node after this one. A
      // missing/zero amount resumes on the next tick rather than hanging.
      const resumeAt = dueAt(d.unit, d.amount);
      await logStep(ctx.runId, {
        node: node.id,
        type: node.type,
        unit: d.unit,
        amount: d.amount,
        resumeAt: resumeAt.toISOString(),
      });
      return { pause: "delay", resumeAt };
    }

    case "end":
    default:
      return { next: undefined };
  }
}

async function advance(ctx: RunCtx, startNodeId: string | undefined) {
  const db = getDb();
  let nodeId = startNodeId;
  let steps = 0;
  while (nodeId && steps++ < MAX_STEPS) {
    const node = findNode(ctx.graph, nodeId);
    if (!node) break;
    const res = await execNode(node, ctx);
    if ("pause" in res) {
      await db
        .update(automationRun)
        .set({
          status: "waiting",
          cursorNodeId: node.id,
          // Only a delay carries a wake time; a button/text/form wait clears it
          // so a run that used to be on a delay cannot be swept after it moves on.
          resumeAt: res.resumeAt ?? null,
          context: {
            conversationId: ctx.conversationId,
            waitingFor: res.pause,
            saveTo: node.data?.saveTo ?? null,
            sentByMemberId: ctx.sentByMemberId,
            pinned: ctx.pinned,
          },
        })
        .where(eq(automationRun.id, ctx.runId));
      return;
    }
    nodeId = res.next;
  }
  await db
    .update(automationRun)
    .set({ status: "completed", cursorNodeId: null, resumeAt: null })
    .where(eq(automationRun.id, ctx.runId));
}

async function buildCtx(runId: string, jumpDepth = 0): Promise<RunCtx | null> {
  const db = getDb();
  const run = await db.query.automationRun.findFirst({
    where: eq(automationRun.id, runId),
  });
  if (!run) return null;
  const automation = await db.query.automation.findFirst({
    where: eq(automationTable.id, run.automationId),
  });
  if (!automation || !run.contactId) return null;
  const contact = await db.query.contact.findFirst({
    where: eq(contactTable.id, run.contactId),
  });
  if (!contact) return null;
  const convo = await getOrCreateConversation(automation.channelId, contact.id);
  return {
    runId,
    automationId: automation.id,
    graph: asGraph(automation.graph),
    companyId: automation.companyId,
    contactId: contact.id,
    conversationId: convo.id,
    contactName: contact.name,
    contactPhone: contact.phone,
    jumpDepth,
    sentByMemberId: (run.context as { sentByMemberId?: string | null } | null)?.sentByMemberId ?? null,
    pinned: readPinned(run.context),
  };
}

/**
 * Choose which trigger node to start from. A flow can have several trigger nodes
 * (Seampify packs multiple entry points — e.g. one per "Action Callback Id" — into
 * a single automation). When an entry hint is given, start from the trigger whose
 * configured callbackId / keywords matches it, so the correct branch runs; else the
 * first trigger.
 */
function pickEntryTrigger(
  graph: FlowGraph,
  entry?: { callbackId?: string; tag?: string }
): FlowNode | undefined {
  const triggers = graph.nodes.filter((n) => n.type === "trigger");
  const key = entry?.callbackId ?? entry?.tag;
  if (key != null && key !== "") {
    const matched = triggers.find((t) => {
      const d = t.data ?? {};
      if (d.callbackId && d.callbackId === key) return true;
      return Array.isArray(d.keywords) && (d.keywords as string[]).includes(key);
    });
    if (matched) return matched;
  }
  return triggers[0] ?? graph.nodes[0];
}

/** Statuses of a run that is still part of the customer's conversation. */
export const LIVE_RUN_STATUSES = ["running", "waiting", "paused"] as const;

/**
 * Retire every unfinished run of this automation for this contact, because a
 * fresh one is about to start (a new ERP send). Each customer reply is fed to
 * the contact's waiting runs, so a run left waiting by an earlier send — a test
 * the customer never finished, an order they never answered — would answer the
 * NEW send's taps too: seen live 2026-10-07, when three New Delivery Follow-up
 * runs (one per send, two of them a day old) each replied to one "Amend Date"
 * tap and the customer got the reason prompt twice and the confirmation three
 * times, and a Yes would have posted three callbacks to the ERP. A superseded
 * run keeps its log and is shown as such; it never resumes. Returns the ids.
 */
export async function supersedeRuns(
  automationId: string,
  contactId: string,
  reason: string
): Promise<string[]> {
  const db = getDb();
  await ensureAutomationRunColumns(db);
  const live = await db.query.automationRun.findMany({
    where: and(
      eq(automationRun.automationId, automationId),
      eq(automationRun.contactId, contactId),
      inArray(automationRun.status, [...LIVE_RUN_STATUSES])
    ),
  });
  for (const run of live) {
    await logStep(run.id, { node: run.cursorNodeId, type: "superseded", reason });
    await db
      .update(automationRun)
      .set({ status: "superseded", cursorNodeId: null })
      .where(eq(automationRun.id, run.id));
  }
  return live.map((r) => r.id);
}

/** Start a fresh run of an automation for a contact (from a trigger). */
export async function startRun(
  automationId: string,
  contactId: string,
  entry?: { callbackId?: string; tag?: string; sentByMemberId?: string | null; pinned?: PinnedAttrs },
  jumpDepth = 0
) {
  const db = getDb();
  await ensureAutomationRunColumns(db);
  const automation = await db.query.automation.findFirst({
    where: eq(automationTable.id, automationId),
  });
  if (!automation) return null;
  const graph = asGraph(automation.graph);
  const trigger = pickEntryTrigger(graph, entry);
  if (!trigger) return null;

  const [run] = await db
    .insert(automationRun)
    .values({
      automationId,
      contactId,
      status: "running",
      log: [],
      context: { sentByMemberId: entry?.sentByMemberId ?? null, pinned: entry?.pinned ?? {} },
    })
    .returning();
  const ctx = await buildCtx(run.id, jumpDepth);
  if (!ctx) return run;
  flowTrace("run_start", {
    run_id: run.id,
    phone: ctx.contactPhone,
    automation: automation.name,
    ref: ctx.pinned.ref_1,
    refs: ctx.pinned.refs_all,
    amount: ctx.pinned.amount,
  });
  await advance(ctx, trigger.id);
  return run;
}

/** Resume a waiting run with the customer's reply (button id or free text). */
/**
 * Feed a customer reply into one waiting run.
 *
 * Returns whether the run actually MOVED. That return value is load-bearing:
 * callers use it to decide whether the reply has been dealt with, and a run can
 * be `waiting` for something this reply cannot satisfy — most importantly
 * `waitingFor: "delay"`, which neither branch below matches and which nothing in
 * the app ever resumes. Reporting those as handled is what silently muted the
 * contact (see handleCustomerReply).
 */
export async function resumeRun(
  runId: string,
  input: { buttonId?: string; text?: string; flow?: { fields: Record<string, string> } }
): Promise<boolean> {
  const db = getDb();
  await ensureAutomationRunColumns(db);
  const run = await db.query.automationRun.findFirst({
    where: eq(automationRun.id, runId),
  });
  if (!run || run.status !== "waiting" || !run.cursorNodeId) return false;
  const ctx = await buildCtx(runId);
  if (!ctx) return false;

  const context = (run.context as { waitingFor?: string; saveTo?: string } | null) ?? {};
  const cursor = run.cursorNodeId;

  if (context.waitingFor === "button" && input.buttonId != null) {
    // Only a tap the waiting node actually offers moves the run. nextNodeId's
    // default-edge fallback is right for a router; for a button wait it meant
    // a stray tap (a redelivered earlier button, a tap on an old message)
    // silently took the FIRST edge — seen live 2026-10-06 when a redelivered
    // "Amend Date" landed on the reason prompt and picked "Renovation Delay".
    const offered = ctx.graph.edges.some((e) => e.from === cursor && e.branch === input.buttonId);
    if (!offered) {
      await logStep(ctx.runId, { node: cursor, type: "resume", ignored: input.buttonId });
      return false;
    }
    flowTrace("tap", {
      run_id: ctx.runId,
      phone: ctx.contactPhone,
      button: input.buttonId,
      node: cursor,
      ref: ctx.pinned.ref_1,
      refs: ctx.pinned.refs_all,
    });
    await advance(ctx, nextNodeId(ctx.graph, cursor, input.buttonId));
    return true;
  }
  if (context.waitingFor === "text" && input.text != null) {
    if (context.saveTo) await setContactAttr(ctx.contactId, context.saveTo, input.text);
    await advance(ctx, nextNodeId(ctx.graph, cursor));
    return true;
  }
  if (context.waitingFor === "form" && input.flow != null) {
    // A Flow submission writes MANY attributes: one per form field, keyed by the
    // field key (which equals the contact attribute key the flow was built for).
    for (const [key, value] of Object.entries(input.flow.fields)) {
      await setContactAttr(ctx.contactId, key, String(value));
    }
    await advance(ctx, nextNodeId(ctx.graph, cursor));
    return true;
  }
  return false;
}

/**
 * Resume a run that paused on a Delay node whose time is up. Unlike resumeRun
 * (which is fed a customer reply), a delay carries no input — it simply continues
 * from the node after the delay. Returns whether it moved.
 *
 * The caller (the cron sweeper, src/lib/automation/sweeper.ts) has already claimed
 * the row (waiting → running, clearing resume_at) so two ticks cannot double-fire
 * it; this guards on the stored waitingFor so a non-delay wait is never run here.
 */
export async function resumeDelayRun(runId: string): Promise<boolean> {
  const db = getDb();
  await ensureAutomationRunColumns(db);
  const run = await db.query.automationRun.findFirst({
    where: eq(automationRun.id, runId),
  });
  if (!run || !run.cursorNodeId) return false;
  const context = (run.context as { waitingFor?: string } | null) ?? {};
  if (context.waitingFor !== "delay") return false;
  const ctx = await buildCtx(runId);
  if (!ctx) return false;
  await advance(ctx, nextNodeId(ctx.graph, run.cursorNodeId));
  return true;
}
