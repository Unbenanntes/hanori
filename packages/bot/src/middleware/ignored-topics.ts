import { GENERAL_FORUM_TOPIC_ID, type IgnoredForumTopics } from "@cos-tool-bot/shared";
import type { Api, MiddlewareFn, Transformer } from "grammy";
import type { Message, Update } from "grammy/types";
import type { WrapperContext } from "../context.js";

type TopicMessage = Pick<Message, "chat" | "is_topic_message" | "message_thread_id">;

/**
 * A reply chain also carries `message_thread_id`, so only `is_topic_message` marks a topic.
 * Messages in "General" have neither; they are recognised by the chat being a forum.
 */
export function messageForumTopicId(message: TopicMessage): number | undefined {
  if (message.is_topic_message) return message.message_thread_id;
  return "is_forum" in message.chat && message.chat.is_forum ? GENERAL_FORUM_TOPIC_ID : undefined;
}

export function isIgnoredTopicUpdate(update: Update, ignoredTopics: IgnoredForumTopics): boolean {
  const message = update.message ?? update.edited_message ?? update.callback_query?.message;
  if (!message || !ignoredTopics.restricts(message.chat.id)) return false;
  // Telegram withholds the topic of a message it no longer serves (date 0).
  if (message.date === 0) return true;
  if (message.migrate_to_chat_id !== undefined || message.migrate_from_chat_id !== undefined)
    return false;
  const topicId = messageForumTopicId(message);
  if (message.is_topic_message && topicId === undefined) return true;
  return ignoredTopics.ignores(message.chat.id, topicId);
}

/** Must be the first middleware: nothing may observe, log or queue an ignored message. */
export function createIgnoredTopicMiddleware(
  ignoredTopics: IgnoredForumTopics,
): MiddlewareFn<WrapperContext> {
  return async (ctx, next) => {
    if (!isIgnoredTopicUpdate(ctx.update, ignoredTopics)) await next();
  };
}

/** Resolves the topic of a stored message, or `undefined` when nothing proves where it was sent. */
export type MessageTopicLookup = (chatId: number, messageId: number) => Promise<number | undefined>;

/**
 * Telegram describes a reply across topics without naming the other topic. In a group with ignored
 * topics the quoted text is kept only when a stored message proves it came from a readable one.
 */
export function createCrossTopicQuoteMiddleware(
  ignoredTopics: IgnoredForumTopics,
  lookup: MessageTopicLookup | undefined,
): MiddlewareFn<WrapperContext> {
  return async (ctx, next) => {
    const message = ctx.update.message;
    const external = message?.external_reply;
    if (
      message &&
      external?.chat?.id === message.chat.id &&
      ignoredTopics.restricts(message.chat.id)
    ) {
      const topicId =
        external.message_id === undefined
          ? undefined
          : await lookup?.(message.chat.id, external.message_id).catch(() => undefined);
      if (topicId === undefined || ignoredTopics.ignores(message.chat.id, topicId)) {
        delete message.external_reply;
        delete message.quote;
      }
    }
    await next();
  };
}

const sendGuards = new WeakSet<Transformer>();

/**
 * Refuses every send into an ignored topic with the answer Telegram gives for a forbidden chat, so
 * callers record it as not delivered. The list is read per call and applies to running replies.
 */
export function installIgnoredTopicSendGuard(api: Api, ignoredTopics: IgnoredForumTopics): void {
  const guard: Transformer = (previous, method, payload, signal) => {
    if (!/^(send|copy|forward)/.test(method)) return previous(method, payload, signal);
    const target = payload as {
      chat_id?: number | string;
      message_thread_id?: number;
      reply_parameters?: { message_id?: number };
    };
    const chatId = Number(target.chat_id);
    if (!Number.isSafeInteger(chatId) || !ignoredTopics.restricts(chatId))
      return previous(method, payload, signal);
    // Without a thread the message lands in "General", unless it follows the message it answers.
    const topicId =
      target.message_thread_id ??
      (target.reply_parameters?.message_id === undefined ? GENERAL_FORUM_TOPIC_ID : undefined);
    if (!ignoredTopics.ignores(chatId, topicId)) return previous(method, payload, signal);
    // A typing indicator holds no content, and its failure must not end a reply elsewhere.
    if (method === "sendChatAction")
      return Promise.resolve({ ok: true, result: true } as unknown as Awaited<
        ReturnType<typeof previous<typeof method>>
      >);
    return Promise.resolve({
      ok: false,
      error_code: 403,
      description: "Forbidden: this forum topic is ignored in the group settings",
    });
  };
  sendGuards.add(guard);
  api.config.use(guard);
}

/** One-shot clients skip the Bot's retry logic, but must not skip its send guard. */
export function inheritIgnoredTopicSendGuard(source: Api, target: Api): void {
  for (const transformer of source.config?.installedTransformers?.() ?? [])
    if (sendGuards.has(transformer)) target.config.use(transformer);
}
