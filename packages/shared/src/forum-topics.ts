/** Telegram gives messages in the "General" topic no marker; its topic ID is always 1. */
export const GENERAL_FORUM_TOPIC_ID = 1;
export const MAX_IGNORED_FORUM_TOPICS = 100;
const MAX_FORUM_TOPIC_ID = 2_147_483_647;

export function isForumTopicId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_FORUM_TOPIC_ID
  );
}

/** Never invents a name: a topic without one is shown by its ID. */
export function forumTopicLabel(topic: { id: number; name?: string }): string {
  return topic.name ?? `话题 ${topic.id}`;
}

export type ForumTopicReference =
  | {
      ok: true;
      topicId: number;
      /** False when the link names a public group whose username is not known here. */
      chatVerified: boolean;
      /** A link with one number can be a topic, or a message outside every topic. */
      ambiguous: boolean;
    }
  | { ok: false; reason: "invalid" | "chat_mismatch" };

/** Reads a topic ID, or a link to a topic or to a message inside one. */
export function parseForumTopicReference(
  input: string,
  chat: { chatId: number; username?: string },
): ForumTopicReference {
  const invalid = { ok: false, reason: "invalid" } as const;
  const text = input.trim();
  const toId = (value: string | undefined) => {
    const id = value && /^\d{1,10}$/.test(value) ? Number(value) : undefined;
    return isForumTopicId(id) ? id : undefined;
  };
  if (/^\d+$/.test(text)) {
    const topicId = toId(text);
    return topicId === undefined
      ? invalid
      : { ok: true, topicId, chatVerified: true, ambiguous: false };
  }

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return invalid;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    !["t.me", "www.t.me", "telegram.me"].includes(url.hostname)
  )
    return invalid;

  const segments = url.pathname.split("/").filter(Boolean);
  let chatMatches: boolean | undefined;
  if (segments[0] === "c") {
    segments.shift();
    const internalId = segments.shift();
    if (!internalId || !/^\d{1,13}$/.test(internalId)) return invalid;
    chatMatches = chat.chatId === Number(`-100${internalId}`);
  } else {
    const username = segments.shift();
    if (!username || !/^[a-z]\w{3,31}$/i.test(username)) return invalid;
    if (chat.username)
      chatMatches = username.toLowerCase() === chat.username.replace(/^@/, "").toLowerCase();
  }
  if (segments.length < 1 || segments.length > 2) return invalid;
  const first = toId(segments[0]);
  if (first === undefined || (segments.length === 2 && toId(segments[1]) === undefined))
    return invalid;
  const threadParameter = url.searchParams.get("thread");
  const thread = threadParameter === null ? undefined : toId(threadParameter);
  if (threadParameter !== null && thread === undefined) return invalid;
  if (chatMatches === false) return { ok: false, reason: "chat_mismatch" };
  return {
    ok: true,
    topicId: thread ?? first,
    chatVerified: chatMatches === true,
    ambiguous: segments.length === 1 && thread === undefined,
  };
}

/**
 * Live view of the topics each group ignores. A list that cannot be read blocks the whole group,
 * because treating it as empty would process messages the operator asked to ignore.
 */
export class IgnoredForumTopics {
  private groups = new Map<string, ReadonlySet<number> | "unreadable">();
  private unreadable = false;

  constructor(groupOverrides?: unknown) {
    this.replaceAll(groupOverrides);
  }

  replaceAll(groupOverrides: unknown): void {
    this.groups = new Map();
    this.unreadable = false;
    if (groupOverrides === undefined || groupOverrides === null) return;
    if (typeof groupOverrides !== "object" || Array.isArray(groupOverrides)) {
      this.unreadable = true;
      return;
    }
    for (const [chatId, override] of Object.entries(groupOverrides))
      this.setGroup(
        chatId,
        (override as { ignoredTopicIds?: unknown } | null | undefined)?.ignoredTopicIds,
      );
  }

  setGroup(chatId: number | string, topicIds: unknown): void {
    const key = String(chatId);
    if (topicIds === undefined || topicIds === null) this.groups.delete(key);
    else if (!Array.isArray(topicIds) || !topicIds.every(isForumTopicId))
      this.groups.set(key, "unreadable");
    else if (topicIds.length === 0) this.groups.delete(key);
    else this.groups.set(key, new Set(topicIds));
  }

  /** True when the group ignores at least one topic, or its settings cannot be read. */
  restricts(chatId: number): boolean {
    return chatId < 0 && (this.unreadable || this.groups.has(String(chatId)));
  }

  /** `undefined` means the message belongs to no topic, which only an unreadable list blocks. */
  ignores(chatId: number, topicId: number | undefined): boolean {
    if (chatId >= 0) return false;
    const group = this.unreadable ? "unreadable" : this.groups.get(String(chatId));
    if (group === undefined) return false;
    return group === "unreadable" || (topicId !== undefined && group.has(topicId));
  }
}
