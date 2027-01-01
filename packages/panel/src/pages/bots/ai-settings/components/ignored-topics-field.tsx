import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  GENERAL_FORUM_TOPIC_ID,
  MAX_IGNORED_FORUM_TOPICS,
  parseForumTopicReference,
} from "@cos-tool-bot/shared";
import { Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

export function IgnoredTopicsField({
  chatId,
  topicIds,
  savedTopicIds,
  canManage,
  onChange,
  onReviewData,
}: {
  chatId: number;
  topicIds: readonly number[];
  /** Only saved topics have a cleanup: until then the Bot still stores their messages. */
  savedTopicIds: readonly number[];
  canManage: boolean;
  onChange: (topicIds: number[]) => void;
  onReviewData: (topicId: number) => void;
}) {
  const { t } = useTranslation("aiSettings");
  const inputId = useId();
  const [input, setInput] = useState("");
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);

  const add = () => {
    const reference = parseForumTopicReference(input, { chatId });
    const fail = (text: string) => setFeedback({ error: true, text });
    if (!reference.ok)
      return fail(
        t(
          reference.reason === "chat_mismatch"
            ? "ignoredTopics.chatMismatch"
            : "ignoredTopics.invalid",
        ),
      );
    const { topicId } = reference;
    if (topicIds.includes(topicId)) return fail(t("ignoredTopics.duplicate", { id: topicId }));
    if (topicIds.length >= MAX_IGNORED_FORUM_TOPICS)
      return fail(t("ignoredTopics.tooMany", { count: MAX_IGNORED_FORUM_TOPICS }));
    onChange([...topicIds, topicId].sort((a, b) => a - b));
    setInput("");
    const notes = [
      ...(reference.ambiguous ? [t("ignoredTopics.ambiguousLink", { id: topicId })] : []),
      ...(reference.chatVerified ? [] : [t("ignoredTopics.unverifiedGroup", { id: topicId })]),
    ];
    setFeedback(notes.length > 0 ? { error: false, text: notes.join(" ") } : null);
  };

  return (
    <div className="space-y-2">
      <label htmlFor={inputId} className="text-sm font-medium">
        {t("ignoredTopics.title")}
      </label>
      <p className="text-muted-foreground text-xs">{t("ignoredTopics.description")}</p>
      {topicIds.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {topicIds.map((topicId) => (
            <li key={topicId} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span className="min-w-0 flex-1">
                {topicId === GENERAL_FORUM_TOPIC_ID
                  ? t("ignoredTopics.general")
                  : t("ignoredTopics.topic", { id: topicId })}
              </span>
              {canManage && savedTopicIds.includes(topicId) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("ignoredTopics.reviewDataAria", { id: topicId })}
                  onClick={() => onReviewData(topicId)}
                >
                  {t("ignoredTopics.reviewData")}
                </Button>
              )}
              {canManage && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("ignoredTopics.removeAria", { id: topicId })}
                  onClick={() => {
                    setFeedback(null);
                    onChange(topicIds.filter((id) => id !== topicId));
                  }}
                >
                  <X className="size-4" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          id={inputId}
          value={input}
          disabled={!canManage}
          aria-invalid={feedback?.error === true}
          onChange={(event) => {
            setInput(event.target.value);
            setFeedback(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            add();
          }}
          placeholder={t("ignoredTopics.placeholder")}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={!canManage || !input.trim()}
          aria-label={t("ignoredTopics.addAria")}
          onClick={add}
        >
          <Plus className="h-4 w-4" />
          {t("common.add")}
        </Button>
      </div>
      {feedback && (
        <p
          role={feedback.error ? "alert" : "status"}
          className={`text-xs ${feedback.error ? "text-destructive" : "text-warning"}`}
        >
          {feedback.text}
        </p>
      )}
      <p className="text-muted-foreground text-xs">
        {t("ignoredTopics.help")}
        {!canManage && ` ${t("ignoredTopics.readOnly")}`}
      </p>
      <p className="text-muted-foreground text-xs">{t("ignoredTopics.telegramNotice")}</p>
    </div>
  );
}
