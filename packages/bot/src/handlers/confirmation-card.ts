import type { Api } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";

/** Shared presentation only; each operation keeps its own authorization and state transitions. */
export async function sendConfirmationCard(
  api: Api,
  chatId: number,
  text: string,
  keyboard: InlineKeyboardMarkup,
  threadId?: number,
  parseMode?: "HTML",
  replyToMessageId?: number,
): Promise<number> {
  const message = await api.sendMessage(chatId, text, {
    reply_markup: keyboard,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(threadId === undefined ? {} : { message_thread_id: threadId }),
    ...(typeof replyToMessageId === "number" &&
    Number.isSafeInteger(replyToMessageId) &&
    replyToMessageId > 0
      ? {
          reply_parameters: {
            message_id: replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
  });
  return message.message_id;
}
