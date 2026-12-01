"use server";

import { revalidatePath } from "next/cache";
import { and, desc, eq, gt, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { getCurrentMember } from "@/lib/current-member";
import { getDb, type DB } from "@/db/client";
import { automationRun, contact, conversation, conversationMember, member, message } from "@/db/schema";
import { senderForChannel } from "@/lib/whatsapp/channels";
import { markRead } from "@/lib/whatsapp/cloud-api";
import { ensureConversationMemberTable } from "@/db/ensure-conversation-member";
import { getInboxScopes, scopeLabel, unifiedConversationWhere, type InboxScope } from "@/lib/inbox-group";
import type { ConversationListItem } from "@/components/inbox/ConversationList";
import { bypassReadCache } from "@/db/fresh";
import { photoSrcs } from "@/lib/member-photo";
import { attrs, displayName, mediaCaption } from "@/lib/format";
import { enrollContactInDrip } from "@/lib/drip";
import { logActivity } from "@/lib/activity";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS, signSession } from "@/lib/erp-auth";

/**
 * Open another company's conversation from the unified inbox without a full
 * page load: the same checks as /inbox/open/[id], then the session is re-signed
 * in that company and the server-action redirect re-renders the whole shell
 * (top bar, menu, counts) as that company.
 */
export async function openConversationInScope(conversationId: string, search: string): Promise<void> {
  const me = await getCurrentMember();
  if (!me) redirect("/login");
  const db = getDb();
  const convo = await db.query.conversation.findFirst({
    where: eq(conversation.id, conversationId),
    columns: { id: true },
    with: { contact: { columns: { companyId: true } } },
  });
  if (!convo) redirect("/inbox");

  const qs = search.startsWith("?") ? search : "";
  const target = `/inbox/${convo.id}${qs}`;
  if (convo.contact.companyId === me.companyId) redirect(target);

  const scope = (await getInboxScopes()).find((s) => s.companyId === convo.contact.companyId);
  const secret = getCloudflareContext().env.SESSION_SECRET;
  if (!scope || !secret) redirect("/inbox");

  (await cookies()).set(SESSION_COOKIE, await signSession(scope.memberId, secret), SESSION_COOKIE_OPTIONS);
  redirect(target);
}

/**
 * A signed-in member, and the conversation must be in THEIR company.
 *
 * Same guard as src/app/actions.ts: everything exported from a "use server"
 * module is a POST endpoint, reachable by anyone who can find the action id.
 * Without this, an unauthenticated caller could re-queue or unassign any
 * conversation by id, and an id from another tenant is not this member's to
 * touch either.
 */
async function authorizeConversation(conversationId: string) {
  if (!conversationId) return null;
  const me = await getCurrentMember();
  if (!me) return null;
  const db = getDb();
  const convo = await db.query.conversation.findFirst({
    where: eq(conversation.id, conversationId),
    with: { contact: true },
  });
  if (!convo || convo.contact.companyId !== me.companyId) return null;
  return { me, db, convo };
}

/** How many conversations the rail loads per page — newest first. */
const PAGE_SIZE = 200;

/** Cap on how many matches a search returns in one go. */
const SEARCH_LIMIT = 50;

/**
 * The one relational shape the rail renders, so the paged list, "Load more" and
 * search all return identical rows. `where` carries the scope (company +
 * visibility + freshness) and, for search, the match predicate.
 */
function convoQuery(db: DB, where: SQL | undefined, opts: { limit: number; offset?: number }) {
  return db.query.conversation.findMany({
    where,
    orderBy: [desc(conversation.lastMessageAt), desc(conversation.createdAt)],
    limit: opts.limit,
    offset: opts.offset,
    with: {
      contact: true,
      // Which number (and so which company) the customer wrote to — the rail's
      // origin chip, and how a row of another company is told apart.
      channel: { columns: { companyId: true, phone: true } },
      assignedAgent: true,
      assignedDepartment: true,
      tagLinks: { with: { tag: true } },
      memberLinks: { columns: { memberId: true } },
      messages: { orderBy: (m, { desc }) => desc(m.createdAt), limit: 1 },
    },
  });
}
type ConvoRow = Awaited<ReturnType<typeof convoQuery>>[number];

/** Where the rail's rows come from, for labelling them. */
interface RailContext {
  /** The signed-in company; a row of any other company is `foreign`. */
  homeCompanyId: string;
  /** companyId → short label, only when the rail spans several companies. */
  labels: Map<string, string> | null;
}

/**
 * Turn conversation rows into the rail's list items. Factored out of
 * fetchConversations so search returns the exact same shape — one mapper, no
 * drift between the paged list and a search result.
 */
async function toListItems(db: DB, page: ConvoRow[], ctx: RailContext): Promise<ConversationListItem[]> {
  // Customers a flow is currently waiting on — the "Bot handling" filter. One
  // read for the whole page (automation_run is indexed by contact_id, mig 0008).
  const contactIds = [...new Set(page.map((c) => c.contactId))];
  const botRows = contactIds.length
    ? await db
        .selectDistinct({ contactId: automationRun.contactId })
        .from(automationRun)
        .where(and(inArray(automationRun.contactId, contactIds), eq(automationRun.status, "waiting")))
    : [];
  const botActive = new Set(botRows.map((r) => r.contactId));

  // One lookup for every assignee on the page (lib/member-photo.ts).
  const agentPhotos = await photoSrcs(page.map((c) => c.assignedAgentId));

  return page.map((c) => {
    const latest = c.messages[0];
    const a = attrs(c.contact.attributes);
    return {
      id: c.id,
      name: displayName(c.contact.name, c.contact.phone),
      phone: c.contact.phone,
      status: c.status,
      unread: c.unreadCount,
      // A picture / file shows as "Photo" or its file name (plus any caption),
      // not as the "[attachment]" placeholder its body carries.
      lastMessage: latest && (latest.type === "IMAGE" || latest.type === "DOCUMENT") ? mediaCaption(latest.body) : (latest?.body ?? ""),
      lastMedia:
        latest && (latest.type === "IMAGE" || latest.type === "DOCUMENT")
          ? {
              kind: latest.type as "IMAGE" | "DOCUMENT",
              fileName: ((latest.interactivePayload as { fileName?: unknown } | null)?.fileName as string | undefined) ?? null,
            }
          : null,
      lastAt: (latest?.createdAt ?? c.lastMessageAt)?.toISOString() ?? null,
      // The customer is waiting on us only while the NEWEST message is theirs;
      // the moment anyone replies, the row stops counting.
      waitingSince:
        latest && latest.direction === "IN" ? latest.createdAt.toISOString() : null,
      agent: c.assignedAgent?.name ?? null,
      agentId: c.assignedAgentId,
      agentPhoto: (c.assignedAgentId && agentPhotos.get(c.assignedAgentId)) || null,
      departmentId: c.assignedDepartmentId,
      department: c.assignedDepartment?.name ?? null,
      tags: c.tagLinks.map((t) => ({ id: t.tag.id, name: t.tag.name, color: t.tag.color })),
      watcherIds: c.memberLinks.map((l) => l.memberId),
      // The ERP order event writes these onto the contact (api/webhooks/erp).
      orderRef: a.ref_1 || null,
      deliveryDate: a.delivery_date_1 || null,
      starred: a.starred === "1",
      lastType: latest?.type ?? null,
      botActive: botActive.has(c.contactId),
      companyLabel: ctx.labels?.get(c.channel.companyId) ?? null,
      foreign: c.channel.companyId !== ctx.homeCompanyId,
      channelPhone: c.channel.phone,
    };
  });
}

type Me = NonNullable<Awaited<ReturnType<typeof getCurrentMember>>>;

/**
 * The member's conversation scope: every company in their inbox group they hold
 * a row in (lib/inbox-group.ts), each with that row's role visibility. A company
 * in no group is just its own company — the scope this used to be.
 */
async function conversationScope(db: DB, me: Me): Promise<{ where: SQL | undefined; ctx: RailContext }> {
  const scopes: InboxScope[] = await getInboxScopes();
  return {
    where: await unifiedConversationWhere(db, scopes),
    ctx: {
      homeCompanyId: me.companyId,
      labels: scopes.length > 1 ? new Map(scopes.map((s) => [s.companyId, scopeLabel(s)])) : null,
    },
  };
}

/**
 * An offset this deep is already tens of thousands of conversations back; the
 * value arrives from the browser, so cap it rather than let a hand-made call
 * ask Postgres to walk an unbounded scan.
 */
const MAX_OFFSET = 20_000;

/**
 * One page of the conversation rail. The inbox layout awaits this for the first
 * page and the rail calls it again for each "Load more" — one query, one shape,
 * so the appended rows cannot drift from the rendered ones.
 *
 * Paging is by offset, not by a keyset cursor on lastMessageAt: that column is
 * nullable, and in a DESC order Postgres puts those NULLs first, which no
 * "older than X" cursor can express. The rail dedupes by id, so the one row
 * that can shift while paging is absorbed rather than shown twice.
 */
export async function fetchConversations(
  offset = 0
): Promise<{ items: ConversationListItem[]; hasMore: boolean }> {
  const me = await getCurrentMember();
  if (!me) return { items: [], hasMore: false };
  const db = getDb();

  const off = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), MAX_OFFSET);

  // The watcher links are read by convoQuery; on a deploy that lands before the
  // migration the table may not exist yet (see ensure-conversation-member.ts).
  await ensureConversationMemberTable(db).catch(() => {});

  // One row over the page size answers "is there anything older" without a
  // second COUNT. Fresh (db/fresh.ts): the rail refreshes every few seconds, so
  // a cached page would sit a minute behind.
  const scope = await conversationScope(db, me);
  const rows = await convoQuery(db, and(scope.where, bypassReadCache()), { limit: PAGE_SIZE + 1, offset: off });

  const hasMore = rows.length > PAGE_SIZE;
  const page = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
  return { items: await toListItems(db, page, scope.ctx), hasMore };
}

/**
 * Search the WHOLE conversation book — not just the loaded rail — by customer
 * name, phone, order (SO) number, or message text. Returns the same row shape as
 * the rail, so a search for an order number finds an older or even closed
 * conversation that was never paged in (the exact gap the rail's client-side
 * filter had). Case-insensitive substring, scoped to the member's company and
 * visibility, newest first, capped at SEARCH_LIMIT (the caller is told when the
 * cap was hit so it can say "refine your search" instead of implying these are
 * all of them).
 */
export async function searchConversations(
  term: string
): Promise<{ items: ConversationListItem[]; truncated: boolean }> {
  const me = await getCurrentMember();
  if (!me) return { items: [], truncated: false };
  // Strip the LIKE wildcards so a stray % / _ in the term is a literal, not a
  // match-everything.
  const cleaned = (term ?? "").replace(/[%_\\]/g, "").trim();
  if (!cleaned) return { items: [], truncated: false };
  const db = getDb();
  await ensureConversationMemberTable(db).catch(() => {});

  const like = `%${cleaned}%`;
  const digits = cleaned.replace(/\D/g, "");
  // Match the contact (name / any order reference / phone) OR any message body.
  // "Order reference" is every attribute whose key starts with `ref` — the SO
  // number (ref_1, ref_2, …) AND the separate "Ref No." (ref_no_1, ref_no_2, …)
  // shown on the order panel, so a search by either finds the thread. EXISTS so
  // one conversation is one row however many messages hit.
  const match = or(
    sql`exists (select 1 from connect.contact c where c.id = ${conversation.contactId} and (
      c.name ilike ${like}
      or exists (select 1 from jsonb_each_text(c.attributes) kv where kv.key like 'ref%' and kv.value ilike ${like})
      ${digits ? sql`or c.phone like ${`%${digits}%`}` : sql``}
    ))`,
    sql`exists (select 1 from connect.message m where m.conversation_id = ${conversation.id} and m.body ilike ${like})`
  );

  const scope = await conversationScope(db, me);
  const rows = await convoQuery(db, and(scope.where, match, bypassReadCache()), { limit: SEARCH_LIMIT + 1 });
  const truncated = rows.length > SEARCH_LIMIT;
  const page = truncated ? rows.slice(0, SEARCH_LIMIT) : rows;
  return { items: await toListItems(db, page, scope.ctx), truncated };
}

/**
 * Put a conversation back in the unread state.
 *
 * The count is set to 1 rather than restored to what it was: the original
 * number is gone by the time an agent asks for this, and the only thing the
 * action promises is that the row comes back under the Unread tab.
 */
export async function markConversationUnread(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await auth.db
    .update(conversation)
    .set({ unreadCount: 1 })
    .where(eq(conversation.id, conversationId));
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Clear the unread badge when a conversation is opened — standard inbox
 * behaviour. Before this, unread only cleared on a reply, so a thread whose
 * 24-hour window has closed (you cannot reply, only send a template) stayed
 * marked unread forever after you read it. Only writes when there is something
 * to clear, so re-opening an already-read thread is a no-op and never churns
 * the rail.
 */
export async function markConversationRead(conversationId: string): Promise<void> {
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;
  const [changed] = await auth.db
    .update(conversation)
    .set({ unreadCount: 0 })
    .where(and(eq(conversation.id, conversationId), gt(conversation.unreadCount, 0)))
    .returning({ id: conversation.id });
  // Only when a thread was genuinely unread: re-opening an already-read thread
  // (every poll re-renders it) stays a no-op, so the read receipt fires once per
  // batch of unread messages, not on every render.
  if (changed) {
    revalidatePath("/inbox");
    await markLatestInboundRead(auth.db, conversationId, auth.convo.channelId);
  }
}

/**
 * Blue ticks: tell Meta we read the customer's latest message. WhatsApp shows
 * the blue double tick only when the app marks a message read, and marking one
 * id marks every earlier inbound in that conversation too, so the newest inbound
 * wamid covers the whole thread. Sent from the conversation's own number; skips
 * silently when there is no inbound wamid (DEMO / pre-receipt messages) or the
 * channel has no number assigned. markRead() is LIVE-only and best-effort.
 */
async function markLatestInboundRead(db: DB, conversationId: string, channelId: string): Promise<void> {
  const latest = await db.query.message.findFirst({
    where: and(
      eq(message.conversationId, conversationId),
      eq(message.direction, "IN"),
      isNotNull(message.waMessageId)
    ),
    orderBy: desc(message.createdAt),
    columns: { waMessageId: true },
  });
  if (!latest?.waMessageId) return;
  const from = await senderForChannel(db, channelId);
  if (from) await markRead(latest.waMessageId, from);
}

/** Hand a conversation back to the shared queue. */
export async function pushConversationToQueue(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await auth.db
    .update(conversation)
    .set({ status: "QUEUE" })
    .where(eq(conversation.id, conversationId));
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "queued",
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/** Enrol this conversation's contact into a drip campaign (the inbox menu). */
export async function enrollConversationInDrip(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const dripId = String(formData.get("dripId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth || !dripId) return;
  await enrollContactInDrip(auth.db, dripId, auth.convo.contactId);
  revalidatePath(`/inbox/${conversationId}`);
}

/**
 * Record whether this customer still wants marketing messages.
 *
 * The contact panel rendered this as a switch that showed the current value and
 * swallowed every click. The flag is not decoration: createAndSendCampaign
 * filters the audience on it, so when a customer told an agent "stop sending me
 * promotions" there was nothing in the UI that could write that down, and the
 * next broadcast went to them anyway. The automation engine's opt_in / opt_out
 * nodes already set the same column — this is the manual path to it.
 */
export async function setContactMarketingOptIn(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const optIn = String(formData.get("optIn") ?? "") === "1";
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await auth.db
    .update(contact)
    .set({ marketingOptIn: optIn })
    .where(eq(contact.id, auth.convo.contactId));
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Pull a colleague into this conversation as a watcher.
 *
 * Deliberately NOT assignment: assignedAgentId stays exactly as it was, because
 * "the manager is watching this escalation" and "the manager now owns the reply"
 * are different statements and the panel used to be able to make only the second
 * one. Adding the same person twice is a no-op — two agents on a slow panel both
 * pressing Add is ordinary, not an error — which is what the non-partial unique
 * index (conversation_id, member_id) is the ON CONFLICT target for.
 */
export async function addChatMember(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const memberId = String(formData.get("memberId") ?? "");
  if (!memberId) return;
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  // The member id comes from the browser. Being allowed to touch THIS
  // conversation is not permission to attach an arbitrary id: without this,
  // a member of another tenant could be written into this company's thread
  // (and would then be named in its panel and its header).
  const target = await auth.db.query.member.findFirst({
    where: eq(member.id, memberId),
    columns: { id: true, companyId: true, name: true },
  });
  if (!target || target.companyId !== auth.me.companyId) return;

  await ensureConversationMemberTable(auth.db);
  await auth.db
    .insert(conversationMember)
    .values({ conversationId, memberId, addedByMemberId: auth.me.id })
    .onConflictDoNothing({
      target: [conversationMember.conversationId, conversationMember.memberId],
    });
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "watcher_added",
    detail: { to: target.name },
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Take a watcher back off the conversation.
 *
 * No company check on `memberId` beyond the conversation guard: the delete is
 * keyed by (this conversation, that member), so the worst a forged id can do is
 * match no row. The row could only have been created through addChatMember,
 * which does check.
 */
export async function removeChatMember(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const memberId = String(formData.get("memberId") ?? "");
  if (!memberId) return;
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await ensureConversationMemberTable(auth.db);
  await auth.db
    .delete(conversationMember)
    .where(
      and(
        eq(conversationMember.conversationId, conversationId),
        eq(conversationMember.memberId, memberId)
      )
    );
  const removed = await auth.db.query.member.findFirst({ where: eq(member.id, memberId), columns: { name: true } });
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "watcher_removed",
    detail: { to: removed?.name ?? null },
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Drop the agent assignment, leaving the department alone — "unassign" here
 * means "nobody owns this right now", not "take it out of the department".
 */
export async function unassignConversation(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  await auth.db
    .update(conversation)
    .set({ assignedAgentId: null })
    .where(eq(conversation.id, conversationId));
  await logActivity(auth.db, {
    companyId: auth.convo.contact.companyId,
    actorMemberId: auth.me.id,
    entityType: "conversation",
    entityId: conversationId,
    action: "unassigned",
  });
  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
}

/**
 * Pause or resume the customer's automation run from the Service panel.
 *
 * Paused is a status the engine already ignores: resumeRun only advances a
 * `waiting` run, so a customer's reply to a paused flow goes to the agent
 * instead of the bot. The dedupe in dispatch.ts counts `paused` as active, so
 * the same flow does not simply start over on the next message. Resume puts
 * the run back to `waiting` on the step it stopped at.
 *
 * Only a run that is parked on a step (cursor set) can be paused — a `running`
 * run is mid-execution for a few milliseconds and has nothing to stop.
 */
export async function setAutomationRunPaused(formData: FormData) {
  const conversationId = String(formData.get("conversationId") ?? "");
  const runId = String(formData.get("runId") ?? "");
  const pause = String(formData.get("pause") ?? "") === "1";
  if (!runId) return;
  const auth = await authorizeConversation(conversationId);
  if (!auth) return;

  // The run must belong to THIS conversation's customer.
  await auth.db
    .update(automationRun)
    .set({ status: pause ? "paused" : "waiting" })
    .where(
      and(
        eq(automationRun.id, runId),
        eq(automationRun.contactId, auth.convo.contactId),
        eq(automationRun.status, pause ? "waiting" : "paused"),
        isNotNull(automationRun.cursorNodeId)
      )
    );
  revalidatePath(`/inbox/${conversationId}`);
}
