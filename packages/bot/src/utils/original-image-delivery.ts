import { stat } from "node:fs/promises";
import { InputFile, type Api } from "grammy";
import type { InputMediaDocument } from "grammy/types";

export const MAX_ORIGINAL_IMAGE_DOCUMENT_BYTES = 45 * 1024 * 1024;
export const ORIGINAL_IMAGE_DOCUMENT_CAPTION = "📎 原图文件（未压缩）";

export async function sendOriginalImageDocuments(
  api: Api,
  chatId: number,
  files: string[],
  topic: { message_thread_id?: number },
  anchorMessageId: number | undefined,
): Promise<number[]> {
  const existingFiles: string[] = [];
  for (const file of files) {
    try {
      const info = await stat(file);
      if (info.isFile() && info.size > 0 && info.size <= MAX_ORIGINAL_IMAGE_DOCUMENT_BYTES) {
        existingFiles.push(file);
      }
    } catch {
      // Skip nonexistent or unreadable files.
    }
  }
  if (existingFiles.length === 0) {
    throw new Error("ORIGINAL_IMAGE_FILES_MISSING");
  }

  const replyOptions =
    typeof anchorMessageId === "number" &&
    Number.isSafeInteger(anchorMessageId) &&
    anchorMessageId > 0
      ? {
          reply_parameters: {
            message_id: anchorMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {};

  if (existingFiles.length === 1) {
    const sent = await api.sendDocument(chatId, new InputFile(existingFiles[0]!), {
      ...topic,
      disable_notification: true,
      caption: ORIGINAL_IMAGE_DOCUMENT_CAPTION,
      ...replyOptions,
    });
    return [sent.message_id];
  }

  const messageIds: number[] = [];
  for (let offset = 0; offset < existingFiles.length; offset += 10) {
    const batch = existingFiles.slice(offset, offset + 10);
    if (batch.length === 1) {
      const sent = await api.sendDocument(chatId, new InputFile(batch[0]!), {
        ...topic,
        disable_notification: true,
        caption: ORIGINAL_IMAGE_DOCUMENT_CAPTION,
        ...replyOptions,
      });
      messageIds.push(sent.message_id);
      continue;
    }
    const documents: InputMediaDocument[] = batch.map((file, index) => ({
      type: "document",
      media: new InputFile(file),
      ...(index === 0 ? { caption: ORIGINAL_IMAGE_DOCUMENT_CAPTION } : {}),
    }));
    const sent = await api.sendMediaGroup(chatId, documents, {
      ...topic,
      disable_notification: true,
      ...replyOptions,
    });
    messageIds.push(...sent.map((message) => message.message_id));
  }
  return messageIds;
}
