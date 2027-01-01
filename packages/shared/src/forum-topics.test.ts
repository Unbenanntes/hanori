import { describe, expect, it } from "vitest";
import { IgnoredForumTopics, parseForumTopicReference } from "./forum-topics.js";

const chat = { chatId: -1001234567890, username: "ExampleGroup" };
const topic = (topicId: number, extra = {}) => ({
  ok: true,
  topicId,
  chatVerified: true,
  ambiguous: false,
  ...extra,
});

describe("parseForumTopicReference", () => {
  it.each([
    ["42", topic(42)],
    [" 1 ", topic(1)],
    ["https://t.me/c/1234567890/42/7", topic(42)],
    ["https://t.me/c/1234567890/42/7?single&comment=3#x", topic(42)],
    ["https://t.me/c/1234567890/7?thread=42", topic(42)],
    ["t.me/c/1234567890/42/7/", topic(42)],
    ["https://t.me/examplegroup/42/7", topic(42)],
    ["http://telegram.me/ExampleGroup/42/7", topic(42)],
    ["https://t.me/c/1234567890/42", topic(42, { ambiguous: true })],
    ["https://t.me/ExampleGroup/42", topic(42, { ambiguous: true })],
  ])("reads %s", (input, expected) => {
    expect(parseForumTopicReference(input, chat)).toEqual(expected);
  });

  it("says when a public link cannot be checked against the group", () => {
    expect(
      parseForumTopicReference("https://t.me/another_group/42/7", { chatId: chat.chatId }),
    ).toEqual(topic(42, { chatVerified: false }));
  });

  it.each(["https://t.me/c/999/42/7", "https://t.me/another_group/42/7"])(
    "rejects a link to another group: %s",
    (input) => {
      expect(parseForumTopicReference(input, chat)).toEqual({ ok: false, reason: "chat_mismatch" });
    },
  );

  it.each([
    "",
    "0",
    "-5",
    "1.5",
    "99999999999",
    "topic",
    "https://example.com/c/1234567890/42/7",
    "https://t.me.example.com/c/1234567890/42/7",
    "ftp://t.me/c/1234567890/42/7",
    "https://t.me/c/1234567890",
    "https://t.me/c/1234567890/42/7/9",
    "https://t.me/c/1234567890/x/7",
    "https://t.me/c/1234567890/42/x",
    "https://t.me/c/1234567890/7?thread=x",
    "https://t.me/+AbCdEf/42",
    "https://t.me/ExampleGroup",
  ])("rejects %j", (input) => {
    expect(parseForumTopicReference(input, chat)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("IgnoredForumTopics", () => {
  it("ignores only the listed topics of the listed group", () => {
    const topics = new IgnoredForumTopics({ "-100": { ignoredTopicIds: [20, 1] } });
    expect([20, 1, 30, undefined].map((id) => topics.ignores(-100, id))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(topics.ignores(-200, 20)).toBe(false);
    expect(topics.restricts(-200)).toBe(false);
  });

  it.each([undefined, null, {}, { "-100": {} }, { "-100": { ignoredTopicIds: [] } }])(
    "restricts nothing for %j",
    (overrides) => {
      const topics = new IgnoredForumTopics(overrides);
      expect(topics.restricts(-100)).toBe(false);
      expect(topics.ignores(-100, 20)).toBe(false);
    },
  );

  it.each(["20", [0], ["20"], { 0: 20 }])("blocks the whole group for %j", (ignoredTopicIds) => {
    const topics = new IgnoredForumTopics({ "-100": { ignoredTopicIds } });
    expect(topics.ignores(-100, undefined)).toBe(true);
    expect(topics.ignores(-100, 30)).toBe(true);
    expect(topics.ignores(-200, 30)).toBe(false);
  });

  it("blocks every group, but no private chat, when the overrides cannot be read", () => {
    const topics = new IgnoredForumTopics("broken");
    expect(topics.ignores(-100, 30)).toBe(true);
    expect(topics.ignores(42, undefined)).toBe(false);
  });

  it("changes in place", () => {
    const topics = new IgnoredForumTopics();
    topics.setGroup(-100, [20]);
    expect(topics.ignores(-100, 20)).toBe(true);
    topics.replaceAll({ "-100": { ignoredTopicIds: [30] } });
    expect([20, 30].map((id) => topics.ignores(-100, id))).toEqual([false, true]);
  });
});
