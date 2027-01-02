import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  GENERAL_FORUM_TOPIC_ID,
  MAX_SCHEDULED_TASK_TOPICS,
  MAX_SCHEDULED_TASK_TOPIC_NAME_LENGTH,
  parseForumTopicReference,
  type ScheduledTaskTopic,
} from "@cos-tool-bot/shared";
import type { TFunction } from "i18next";
import { Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

/** The name a person gave the topic, always with its ID; otherwise the ID alone. */
export function topicText(t: TFunction<"admin">, { id, name }: ScheduledTaskTopic) {
  if (name) return t("scheduledTasks.topics.named", { id, name });
  return id === GENERAL_FORUM_TOPIC_ID
    ? t("scheduledTasks.topics.general")
    : t("scheduledTasks.topics.topic", { id });
}

export function TaskTopicsField({
  chatId,
  topics,
  ignoredTopicIds,
  onChange,
}: {
  chatId: number;
  topics: readonly ScheduledTaskTopic[];
  ignoredTopicIds: readonly number[];
  onChange: (topics: ScheduledTaskTopic[]) => void;
}) {
  const { t } = useTranslation("admin");
  const inputId = useId();
  const [input, setInput] = useState("");
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const isGroup = Number.isSafeInteger(chatId) && chatId < 0;

  const add = () => {
    const fail = (text: string) => setFeedback({ error: true, text });
    const reference = parseForumTopicReference(input, { chatId });
    if (!reference.ok)
      return fail(
        t(
          reference.reason === "chat_mismatch"
            ? "scheduledTasks.topics.chatMismatch"
            : "scheduledTasks.topics.invalid",
        ),
      );
    const id = reference.topicId;
    if (topics.some((topic) => topic.id === id))
      return fail(t("scheduledTasks.topics.duplicate", { id }));
    if (ignoredTopicIds.includes(id)) return fail(t("scheduledTasks.topics.ignored", { id }));
    if (topics.length >= MAX_SCHEDULED_TASK_TOPICS)
      return fail(t("scheduledTasks.topics.tooMany", { count: MAX_SCHEDULED_TASK_TOPICS }));
    onChange([...topics, { id }]);
    setInput("");
    const notes = [
      ...(reference.ambiguous ? [t("scheduledTasks.topics.ambiguousLink", { id })] : []),
      ...(reference.chatVerified ? [] : [t("scheduledTasks.topics.unverifiedGroup", { id })]),
    ];
    setFeedback(notes.length > 0 ? { error: false, text: notes.join(" ") } : null);
  };

  return (
    <div className="space-y-2">
      <label htmlFor={inputId} className="text-sm font-medium">
        {t("scheduledTasks.topics.list")}
      </label>
      {topics.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {topics.map((topic) => (
            <li key={topic.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-24">{topicText(t, { id: topic.id })}</span>
              <Input
                className="min-w-0 flex-1"
                value={topic.name ?? ""}
                maxLength={MAX_SCHEDULED_TASK_TOPIC_NAME_LENGTH}
                aria-label={t("scheduledTasks.topics.nameAria", { id: topic.id })}
                placeholder={t("scheduledTasks.topics.namePlaceholder")}
                onChange={(event) => {
                  const name = event.target.value;
                  onChange(
                    topics.map((entry) =>
                      entry.id === topic.id ? { id: topic.id, ...(name ? { name } : {}) } : entry,
                    ),
                  );
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("scheduledTasks.topics.removeAria", { id: topic.id })}
                onClick={() => {
                  setFeedback(null);
                  onChange(topics.filter((entry) => entry.id !== topic.id));
                }}
              >
                <X className="size-4" />
              </Button>
              {ignoredTopicIds.includes(topic.id) && (
                <p className="text-destructive w-full text-xs">
                  {t("scheduledTasks.topics.ignored", { id: topic.id })}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          id={inputId}
          value={input}
          disabled={!isGroup}
          aria-invalid={feedback?.error === true}
          placeholder={t("scheduledTasks.topics.placeholder")}
          onChange={(event) => {
            setInput(event.target.value);
            setFeedback(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            add();
          }}
        />
        <Button
          type="button"
          variant="outline"
          className="shrink-0"
          disabled={!isGroup || !input.trim()}
          onClick={add}
        >
          <Plus className="size-4" />
          {t("scheduledTasks.topics.add")}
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
        {t(isGroup ? "scheduledTasks.topics.listHelp" : "scheduledTasks.topics.groupRequired")}
      </p>
    </div>
  );
}
