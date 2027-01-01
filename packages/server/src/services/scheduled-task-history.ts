import type { Database } from "@cos-tool-bot/database";
import type {
  IgnoredForumTopics,
  ScheduledTaskRecord,
  ScheduledTaskTopic,
  ScheduledTaskTopicRead,
  ScheduledTaskTopics,
  TopicHistoryCoverage,
} from "@cos-tool-bot/shared";
import { readScopedHistory } from "./scoped-history.js";

/** Task history remains restricted to attributable original user/context messages. */
export function readScheduledTaskHistory(
  db: Pick<Database, "select">,
  source: Pick<ScheduledTaskRecord, "botId" | "chatId" | "threadId">,
  window: { since: Date; until: Date; limit: number },
) {
  return readScopedHistory(db, source, window);
}

/**
 * Applies the current group settings to an approved topic scope. A listed topic that was ignored
 * after approval is taken out and noted for the run record. An ignored topic is never mentioned
 * for a task that reads all topics.
 */
export function currentTaskTopics(
  approved: ScheduledTaskTopics,
  chatId: number,
  ignoredTopics: IgnoredForumTopics,
): { readable: "all" | ScheduledTaskTopic[]; reads: ScheduledTaskTopicRead[] } {
  // Settings that cannot be read hide the whole group, which must not look like a quiet day.
  if (ignoredTopics.ignores(chatId, undefined))
    throw new Error("无法读取群组的忽略话题设置，本次没有执行");
  if (approved.mode === "all") return { readable: "all", reads: [] };
  const readable = approved.items.filter((topic) => !ignoredTopics.ignores(chatId, topic.id));
  if (readable.length === 0) throw new Error("任务指定的话题都已在群组设置中忽略，本次没有执行");
  return {
    readable,
    reads: approved.items.map((topic) =>
      readable.includes(topic) ? topic : { ...topic, ignored: true },
    ),
  };
}

/** Adds what was really read to the topics of one run. */
export function recordTopicReads(
  reads: readonly ScheduledTaskTopicRead[],
  coverage: readonly TopicHistoryCoverage[],
): ScheduledTaskTopicRead[] {
  const known = new Map(reads.map((topic) => [topic.id, topic]));
  return [
    ...coverage.map(({ topicId, returnedCount, truncated }) => ({
      ...(known.get(topicId) ?? { id: topicId }),
      returnedCount,
      truncated,
    })),
    ...reads.filter((topic) => topic.ignored),
  ];
}
