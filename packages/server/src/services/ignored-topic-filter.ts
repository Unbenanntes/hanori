import { bots, conversationMessages } from "@cos-tool-bot/database";
import { GENERAL_FORUM_TOPIC_ID } from "@cos-tool-bot/shared";
import { sql, type SQL } from "drizzle-orm";

/**
 * Topic a stored row belongs to. "General" rows hold an explicit null. Tool calls and system rows
 * hold no topic of their own and follow the message that started their turn. Anything else is NULL.
 */
export function storedForumTopicId(): SQL<number | null> {
  const topic = (meta: SQL) =>
    sql`coalesce((${meta}->>'threadId')::bigint, ${sql.raw(String(GENERAL_FORUM_TOPIC_ID))})`;
  const meta = sql`${conversationMessages.meta}`;
  return sql<number | null>`(case
    when ${meta}::jsonb ? 'threadId' then ${topic(meta)}
    when ${meta}->>'turnOrderId' ~ '^[1-9][0-9]{0,8}$' then (
      select ${topic(sql.raw("turn_source.meta"))} from conversation_messages turn_source
      where turn_source.id = (${meta}->>'turnOrderId')::integer
        and turn_source.bot_id = ${conversationMessages.botId}
        and turn_source.chat_id = ${conversationMessages.chatId}
        and turn_source.meta::jsonb ? 'threadId'
    )
  end)`;
}

/**
 * Keeps rows outside the topics their group ignores. Every query that reads history for a reply,
 * a search, a summary, a memory or an outside service must include it. It reads the settings in
 * the same statement, so a saved change applies at once and a failed read fails the query. Groups
 * with ignored topics also lose rows whose topic is unknown, since those may come from one.
 */
export function outsideIgnoredTopics(botId: string): SQL {
  // Does not refer to the outer row, so PostgreSQL evaluates it once per statement.
  // A list that is not an array of numbers is kept as `false` and hides the whole group.
  const ignored = sql`(
    select jsonb_object_agg(entry.key, case
      when jsonb_typeof(entry.value->'ignoredTopicIds') <> 'array'
        or jsonb_path_exists(entry.value->'ignoredTopicIds', '$[*] ? (@.type() != "number")')
      then 'false'::jsonb else entry.value->'ignoredTopicIds' end)
    from ${bots}, jsonb_each(nullif(${bots.aiConfig}::jsonb->'groupOverrides', 'null'::jsonb)) entry
    where ${bots.id} = ${botId}
      and coalesce(entry.value->'ignoredTopicIds', 'null'::jsonb) not in ('null'::jsonb, '[]'::jsonb)
  )`;
  const chatKey = sql`${conversationMessages.chatId}::text`;
  return sql`(case
    when coalesce(${ignored} ? ${chatKey}, false)
      then jsonb_typeof(${ignored}->${chatKey}) = 'array'
        and coalesce(not ((${ignored}->${chatKey}) @> to_jsonb(${storedForumTopicId()})), false)
    else true
  end)`;
}
