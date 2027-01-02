import { conversationMessages, userPrivacySettings, type Database } from "@cos-tool-bot/database";
import {
  forumTopicLabel,
  type HistoryCoverage,
  type ScheduledTaskTopic,
} from "@cos-tool-bot/shared";
import { conversationMessageOrderId } from "./conversation-store.js";
import { outsideIgnoredTopics, storedForumTopicId } from "./ignored-topic-filter.js";
import { and, asc, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";

interface HistoryWindow {
  since: Date;
  until: Date;
  limit: number;
}

/** Stored messages of one chat that a reader may see, whatever topic they belong to. */
function readableMessages(
  source: { botId: string; chatId: number },
  window: HistoryWindow,
  roles: readonly string[],
) {
  return and(
    eq(conversationMessages.botId, source.botId),
    eq(conversationMessages.chatId, source.chatId),
    outsideIgnoredTopics(source.botId),
    gte(conversationMessages.createdAt, window.since),
    lte(conversationMessages.createdAt, window.until),
    inArray(
      conversationMessages.role,
      roles.filter((role) => ["user", "context", "assistant"].includes(role)),
    ),
    sql`(
      (${conversationMessages.role} IN ('user','context') AND ${conversationMessages.userId} IS NOT NULL
        AND coalesce(${userPrivacySettings.mode}, 'normal') = 'normal')
      OR (${conversationMessages.role} = 'assistant' AND EXISTS (
        SELECT 1 FROM conversation_messages summary_source
        LEFT JOIN user_privacy_settings summary_privacy
          ON summary_privacy.bot_id = summary_source.bot_id AND summary_privacy.user_id = summary_source.user_id
        WHERE summary_source.id::text = ${conversationMessages.meta}->>'turnOrderId'
          AND summary_source.bot_id = ${conversationMessages.botId}
          AND summary_source.chat_id = ${conversationMessages.chatId}
          AND summary_source.role IN ('user','context') AND summary_source.user_id IS NOT NULL
          AND summary_source.meta::jsonb ? 'threadId'
          AND (summary_source.meta->>'threadId') IS NOT DISTINCT FROM (${conversationMessages.meta}->>'threadId')
          AND coalesce(summary_privacy.mode, 'normal') = 'normal'
      ))
    )`,
  );
}

const senderPrivacy = and(
  eq(userPrivacySettings.botId, conversationMessages.botId),
  eq(userPrivacySettings.userId, conversationMessages.userId),
);

interface HistoryRow {
  content: string | null;
  fallback: string;
  createdAt: Date;
  userName: string | null;
  role: string;
  meta: unknown;
}

function historyMessage(row: HistoryRow) {
  return {
    content: row.content ?? row.fallback,
    createdAt: row.createdAt.toISOString(),
    userName: row.userName,
    role: row.role,
    meta: row.meta,
  };
}

function historyCoverage(
  source: { botId: string; chatId: number; threadId?: number | null },
  window: HistoryWindow,
  messages: readonly { createdAt: string }[],
  truncated: boolean,
): HistoryCoverage {
  const timestamps = messages.map((message) => message.createdAt).sort();
  return {
    scope: {
      ...source,
      since: window.since.toISOString(),
      until: window.until.toISOString(),
      limit: window.limit,
    },
    returnedCount: messages.length,
    firstMessageAt: timestamps[0] ?? null,
    lastMessageAt: timestamps.at(-1) ?? null,
    complete: !truncated,
    truncated,
    reason: truncated ? "message_limit" : null,
    collectionCoverage: "unknown",
  };
}

/** Reads attributable messages and optional assistant replies with verified source privacy/topic. */
export async function readScopedHistory(
  db: Pick<Database, "select">,
  source: { botId: string; chatId: number; threadId: number | null },
  window: HistoryWindow,
  roles: readonly string[] = ["user", "context"],
) {
  const rows = await db
    .select({
      content: conversationMessages.userAuthoredContent,
      fallback: conversationMessages.content,
      createdAt: conversationMessages.createdAt,
      userName: conversationMessages.userName,
      role: conversationMessages.role,
      meta: conversationMessages.meta,
    })
    .from(conversationMessages)
    .leftJoin(userPrivacySettings, senderPrivacy)
    .where(
      and(
        readableMessages(source, window, roles),
        source.threadId === null
          ? sql`${conversationMessages.meta}::jsonb ? 'threadId' AND ${conversationMessages.meta}->>'threadId' IS NULL`
          : sql`${conversationMessages.meta}->>'threadId' = ${String(source.threadId)}`,
      ),
    )
    .orderBy(desc(conversationMessageOrderId()), desc(conversationMessages.id))
    .limit(window.limit + 1);
  const truncated = rows.length > window.limit;
  const messages = rows.slice(0, window.limit).reverse().map(historyMessage);
  const coverage = historyCoverage(source, window, messages, truncated);
  return { messages, complete: coverage.complete, coverage };
}

/**
 * Reads several topics of one chat under one shared limit. Every topic gives its newest message,
 * then its second newest, and so on until the limit is reached. A busy topic therefore cannot
 * displace a quiet one, and what a quiet topic leaves unused goes to the others. Messages stored
 * without a topic are left out, because nothing tells which topic they belong to.
 */
export async function readTopicHistory(
  db: Pick<Database, "select">,
  source: { botId: string; chatId: number; topics: "all" | readonly ScheduledTaskTopic[] },
  window: HistoryWindow,
  roles: readonly string[] = ["user", "context"],
) {
  const selected = source.topics === "all" ? undefined : source.topics;
  const topicId = storedForumTopicId();
  const newestFirst = sql`${conversationMessageOrderId()} desc, ${conversationMessages.id} desc`;
  const ranked = db
    .select({
      id: conversationMessages.id,
      topicId: sql<number>`${topicId}`.as("topic_id"),
      orderId: sql<number>`${conversationMessageOrderId()}`.as("order_id"),
      rank: sql<number>`row_number() over (partition by ${topicId} order by ${newestFirst})`.as(
        "topic_rank",
      ),
      available: sql<number>`count(*) over (partition by ${topicId})`.as("available"),
    })
    .from(conversationMessages)
    .leftJoin(userPrivacySettings, senderPrivacy)
    .where(
      and(
        readableMessages(source, window, roles),
        sql`${conversationMessages.meta}::jsonb ? 'threadId'`,
        selected && inArray(topicId, selected.length > 0 ? selected.map(({ id }) => id) : [0]),
      ),
    )
    .as("ranked");
  const shared = db
    .select({
      id: ranked.id,
      topicId: ranked.topicId,
      orderId: ranked.orderId,
      rank: ranked.rank,
      available: ranked.available,
      position:
        sql<number>`row_number() over (order by ${ranked.rank}, ${ranked.orderId} desc, ${ranked.id} desc)`.as(
          "position",
        ),
    })
    .from(ranked)
    .as("shared");
  // The newest row of a topic is kept even past the limit, so that the topic is still reported.
  const rows = await db
    .select({
      topicId: sql`${shared.topicId}`.mapWith(Number),
      available: sql`${shared.available}`.mapWith(Number),
      position: sql`${shared.position}`.mapWith(Number),
      content: conversationMessages.userAuthoredContent,
      fallback: conversationMessages.content,
      createdAt: conversationMessages.createdAt,
      userName: conversationMessages.userName,
      role: conversationMessages.role,
      meta: conversationMessages.meta,
    })
    .from(shared)
    .innerJoin(conversationMessages, eq(conversationMessages.id, shared.id))
    .where(or(lte(shared.position, window.limit), eq(shared.rank, 1)))
    .orderBy(asc(shared.topicId), asc(shared.orderId), asc(shared.id));

  const byTopic = new Map<number, typeof rows>();
  for (const row of rows) {
    const stored = byTopic.get(row.topicId);
    if (stored) stored.push(row);
    else byTopic.set(row.topicId, [row]);
  }
  const topics = (selected ?? [...byTopic.keys()].map((id): ScheduledTaskTopic => ({ id }))).map(
    (topic) => {
      const stored = byTopic.get(topic.id) ?? [];
      const messages = stored.filter((row) => row.position <= window.limit).map(historyMessage);
      return {
        topicId: topic.id,
        label: forumTopicLabel(topic),
        returnedCount: messages.length,
        truncated: messages.length < (stored[0]?.available ?? 0),
        messages,
      };
    },
  );
  const messages = topics.flatMap((topic) => topic.messages);
  return {
    topics,
    messages,
    coverage: {
      ...historyCoverage(
        { botId: source.botId, chatId: source.chatId },
        window,
        messages,
        topics.some((topic) => topic.truncated),
      ),
      topics: topics.map(({ messages: _messages, ...topic }) => topic),
    },
  };
}
