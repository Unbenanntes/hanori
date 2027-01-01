import {
  affinityAnchors,
  affinityEvents,
  botLogs,
  botMemories,
  bots,
  conversationCompactionState,
  conversationMessages,
  conversationSummaries,
  engagementSamples,
  mediaTranscriptionJobs,
  videoDownloadJobs,
  type Database,
} from "@cos-tool-bot/database";
import { GENERAL_FORUM_TOPIC_ID, IgnoredForumTopics } from "@cos-tool-bot/shared";
import { and, count, eq, inArray, isNotNull, not, or, sql, type SQL } from "drizzle-orm";
import { storedForumTopicId } from "./ignored-topic-filter.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface TopicDataScope {
  botId: string;
  chatId: number;
  topicId: number;
}

export interface TopicDataCounts {
  messages: number;
  /** All compacted summaries of the group: they mix topics and cannot be split. */
  summaries: number;
  engagementSamples: number;
  /** Samples of other topics that only lose their stored context. */
  engagementContexts: number;
  memories: number;
  affinityNotes: number;
  videoJobs: number;
  logs: number;
}

export interface TopicDataReport {
  counts: TopicDataCounts;
  /** Rows of this group that no stored message ties to any topic. They are left alone. */
  undetermined: { messages: number; engagementSamples: number; memories: number };
  /** Video jobs still being processed; they can be removed once they finish. */
  activeVideoJobs: number;
}

export class TopicNotIgnoredError extends Error {}

const REMOVED_REASON = "来源话题的数据已清理";
const FINISHED_TRANSCRIPTIONS = [
  "pending_confirmation",
  "expired",
  "completed",
  "failed",
  "cancelled",
] as const;
const FINISHED_DOWNLOADS = ["completed", "failed", "cancelled", "delivery_unknown"] as const;

/** Drops the active compaction of a chat. Later turns rebuild it from the rows still readable. */
export async function retireCompactions(
  tx: Pick<Database, "delete">,
  botId: string,
  chatIds: readonly number[],
): Promise<void> {
  if (chatIds.length === 0) return;
  await tx
    .delete(conversationCompactionState)
    .where(
      and(
        eq(conversationCompactionState.botId, botId),
        inArray(conversationCompactionState.chatId, [...chatIds]),
      ),
    );
}

function scopeConditions({ botId, chatId, topicId }: TopicDataScope) {
  const group = and(eq(conversationMessages.botId, botId), eq(conversationMessages.chatId, chatId));
  const messages = and(group, sql`${storedForumTopicId()} = ${topicId}`)!;
  const rowIds = sql`(select ${conversationMessages.id} from ${conversationMessages} where ${messages})`;
  const telegramIds = (where: SQL) => sql`(
    select (${conversationMessages.meta}->>'tgMessageId')::bigint from ${conversationMessages}
    where ${where} and ${conversationMessages.meta}->>'tgMessageId' ~ '^[0-9]{1,15}$'
  )`;
  const inTopic = telegramIds(messages);
  const stored = telegramIds(sql`${group} and ${storedForumTopicId()} is not null`);

  const samplesOfChat = and(
    eq(engagementSamples.botId, botId),
    eq(engagementSamples.chatId, chatId),
  );
  const samples = and(samplesOfChat, sql`${engagementSamples.messageId} in ${inTopic}`)!;
  const memoriesOfChat = and(
    eq(botMemories.botId, botId),
    or(eq(botMemories.sourceChatId, chatId), eq(botMemories.scopeChatId, chatId)),
  );
  // A consolidated memory names one source message; its evidence rows list all of them.
  const memories = and(
    memoriesOfChat,
    sql`(
      (${botMemories.sourceChatId} = ${chatId} and ${botMemories.sourceMessageId} in ${inTopic})
      or exists (
        select 1 from memory_consolidation_evidence evidence
        where evidence.memory_id = ${botMemories.id} and evidence.chat_id = ${chatId}
          and evidence.action in ('add', 'update')
          and exists (
            select 1 from unnest(evidence.source_message_ids) source(id)
            where source.id in ${rowIds}
          )
      )
    )`,
  )!;
  const fromRows = (column: SQL) => sql`exists (
    select 1 from jsonb_array_elements_text(${column}::jsonb) source(id)
    where source.id::bigint in ${rowIds}
  )`;
  const thread = (
    column: typeof mediaTranscriptionJobs.threadId | typeof videoDownloadJobs.threadId,
  ) =>
    topicId === GENERAL_FORUM_TOPIC_ID
      ? sql`coalesce(${column}, ${GENERAL_FORUM_TOPIC_ID}) = ${GENERAL_FORUM_TOPIC_ID}`
      : sql`${column} = ${topicId}`;
  const transcriptions = and(
    eq(mediaTranscriptionJobs.botId, botId),
    eq(mediaTranscriptionJobs.chatId, chatId),
    thread(mediaTranscriptionJobs.threadId),
  )!;
  const downloads = and(
    eq(videoDownloadJobs.botId, botId),
    eq(videoDownloadJobs.chatId, chatId),
    thread(videoDownloadJobs.threadId),
  )!;
  const finishedTranscriptions = and(
    inArray(mediaTranscriptionJobs.status, [...FINISHED_TRANSCRIPTIONS]),
    eq(mediaTranscriptionJobs.cleanupPending, false),
  )!;
  const finishedDownloads = and(
    inArray(videoDownloadJobs.status, [...FINISHED_DOWNLOADS]),
    eq(videoDownloadJobs.cleanupPending, false),
  )!;

  return {
    messages,
    untaggedMessages: and(group, sql`${storedForumTopicId()} is null`)!,
    samples,
    sampleContexts: and(
      samplesOfChat,
      isNotNull(engagementSamples.context),
      not(samples),
      sql`exists (
        select 1 from jsonb_array_elements(${engagementSamples.context}::jsonb) entry
        where (entry->>'messageId')::bigint in ${inTopic}
      )`,
    )!,
    unmatchedSamples: and(samplesOfChat, sql`${engagementSamples.messageId} not in ${stored}`)!,
    memories,
    unmatchedMemories: and(
      memoriesOfChat,
      sql`(${memories}) is not true`,
      sql`(${botMemories.sourceMessageId} is null or ${botMemories.sourceMessageId} not in ${stored})`,
    )!,
    anchors: and(
      eq(affinityAnchors.botId, botId),
      eq(affinityAnchors.sourceChatId, chatId),
      fromRows(sql`${affinityAnchors.sourceMessageIds}`),
    )!,
    events: and(
      eq(affinityEvents.botId, botId),
      eq(affinityEvents.sourceChatId, chatId),
      sql`${affinityEvents.reason} <> ${REMOVED_REASON}`,
      fromRows(sql`${affinityEvents.sourceMessageIds}`),
    )!,
    logs: and(
      eq(botLogs.botId, botId),
      sql`${botLogs.meta}->>'chatId' = ${String(chatId)}`,
      sql`(
        ${botLogs.meta}->>'threadId' = ${String(topicId)}
        or (case when ${botLogs.meta}->>'messageId' ~ '^[0-9]{1,15}$'
          then (${botLogs.meta}->>'messageId')::bigint end) in ${inTopic}
      )`,
    )!,
    transcriptions: and(transcriptions, finishedTranscriptions)!,
    downloads: and(downloads, finishedDownloads)!,
    activeTranscriptions: and(transcriptions, not(finishedTranscriptions))!,
    activeDownloads: and(downloads, not(finishedDownloads))!,
    summaries: and(
      eq(conversationSummaries.botId, botId),
      eq(conversationSummaries.chatId, chatId),
    )!,
  };
}

/** Removes what the Bot stored from one ignored topic. Nothing is guessed from message content. */
export class IgnoredTopicCleanup {
  constructor(private readonly db: Database) {}

  async preview(scope: TopicDataScope): Promise<TopicDataReport> {
    return this.db.transaction(
      async (tx) => {
        await this.requireIgnored(tx, scope);
        const where = scopeConditions(scope);
        return {
          counts: {
            messages: await rows(tx, conversationMessages, where.messages),
            summaries: await rows(tx, conversationSummaries, where.summaries),
            engagementSamples: await rows(tx, engagementSamples, where.samples),
            engagementContexts: await rows(tx, engagementSamples, where.sampleContexts),
            memories: await rows(tx, botMemories, where.memories),
            affinityNotes:
              (await rows(tx, affinityAnchors, where.anchors)) +
              (await rows(tx, affinityEvents, where.events)),
            videoJobs:
              (await rows(tx, mediaTranscriptionJobs, where.transcriptions)) +
              (await rows(tx, videoDownloadJobs, where.downloads)),
            logs: await rows(tx, botLogs, where.logs),
          },
          ...(await this.remaining(tx, where)),
        };
      },
      { isolationLevel: "repeatable read" },
    );
  }

  async run(scope: TopicDataScope): Promise<TopicDataReport> {
    return this.db.transaction(async (tx) => {
      await this.requireIgnored(tx, scope);
      const where = scopeConditions(scope);
      const affected = async (query: Promise<unknown[]>) => (await query).length;

      // Samples, memories and logs only know message IDs, so the messages must go last.
      const samples = await affected(
        tx.delete(engagementSamples).where(where.samples).returning({ id: engagementSamples.id }),
      );
      const contexts = await affected(
        tx
          .update(engagementSamples)
          .set({ context: null, contextPurgedAt: new Date() })
          .where(where.sampleContexts)
          .returning({ id: engagementSamples.id }),
      );
      const memories = await affected(
        tx.delete(botMemories).where(where.memories).returning({ id: botMemories.id }),
      );
      const anchors = await affected(
        tx.delete(affinityAnchors).where(where.anchors).returning({ id: affinityAnchors.id }),
      );
      // The score history stays consistent; only the text written about the topic is replaced.
      const events = await affected(
        tx
          .update(affinityEvents)
          .set({ reason: REMOVED_REASON })
          .where(where.events)
          .returning({ id: affinityEvents.id }),
      );
      const logs = await affected(
        tx.delete(botLogs).where(where.logs).returning({ id: botLogs.id }),
      );
      const transcriptions = await affected(
        tx
          .delete(mediaTranscriptionJobs)
          .where(where.transcriptions)
          .returning({ id: mediaTranscriptionJobs.id }),
      );
      const downloads = await affected(
        tx.delete(videoDownloadJobs).where(where.downloads).returning({ id: videoDownloadJobs.id }),
      );
      const remaining = await this.remaining(tx, where);
      const messages = await affected(
        tx
          .delete(conversationMessages)
          .where(where.messages)
          .returning({ id: conversationMessages.id }),
      );
      await retireCompactions(tx, scope.botId, [scope.chatId]);
      const summaries = await affected(
        tx
          .delete(conversationSummaries)
          .where(where.summaries)
          .returning({ id: conversationSummaries.id }),
      );
      return {
        counts: {
          messages,
          summaries,
          engagementSamples: samples,
          engagementContexts: contexts,
          memories,
          affinityNotes: anchors + events,
          videoJobs: transcriptions + downloads,
          logs,
        },
        ...remaining,
      };
    });
  }

  private async remaining(tx: Transaction, where: ReturnType<typeof scopeConditions>) {
    return {
      undetermined: {
        messages: await rows(tx, conversationMessages, where.untaggedMessages),
        engagementSamples: await rows(tx, engagementSamples, where.unmatchedSamples),
        memories: await rows(tx, botMemories, where.unmatchedMemories),
      },
      activeVideoJobs:
        (await rows(tx, mediaTranscriptionJobs, where.activeTranscriptions)) +
        (await rows(tx, videoDownloadJobs, where.activeDownloads)),
    };
  }

  /** Only a saved list stops new messages, so cleaning any other topic would not last. */
  private async requireIgnored(tx: Transaction, { botId, chatId, topicId }: TopicDataScope) {
    const [bot] = await tx
      .select({ aiConfig: bots.aiConfig })
      .from(bots)
      .where(eq(bots.id, botId))
      .for("share");
    const override = bot?.aiConfig?.groupOverrides?.[String(chatId)];
    const ignored = new IgnoredForumTopics({ [String(chatId)]: override });
    if (!override?.ignoredTopicIds || !ignored.ignores(chatId, topicId))
      throw new TopicNotIgnoredError("Topic is not in the saved ignore list");
  }
}

async function rows(
  tx: Transaction,
  table:
    | typeof conversationMessages
    | typeof conversationSummaries
    | typeof engagementSamples
    | typeof botMemories
    | typeof affinityAnchors
    | typeof affinityEvents
    | typeof mediaTranscriptionJobs
    | typeof videoDownloadJobs
    | typeof botLogs,
  where: SQL,
): Promise<number> {
  const [result] = await tx.select({ total: count() }).from(table).where(where);
  return Number(result?.total ?? 0);
}
