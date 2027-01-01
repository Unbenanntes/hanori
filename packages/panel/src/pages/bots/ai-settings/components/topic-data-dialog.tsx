import { Button } from "@/components/ui/button";
import { client } from "@/lib/client";
import { GENERAL_FORUM_TOPIC_ID } from "@cos-tool-bot/shared";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export interface TopicDataTarget {
  chatId: number;
  topicId: number;
}

const COUNT_KEYS = [
  "messages",
  "summaries",
  "engagementSamples",
  "engagementContexts",
  "memories",
  "affinityNotes",
  "videoJobs",
  "logs",
] as const;
const UNDETERMINED_KEYS = ["messages", "engagementSamples", "memories"] as const;

interface TopicDataReport {
  counts: Record<(typeof COUNT_KEYS)[number], number>;
  undetermined: Record<(typeof UNDETERMINED_KEYS)[number], number>;
  activeVideoJobs: number;
}

/** Shows what is stored from an ignored topic. Nothing is deleted without the explicit button. */
export function TopicDataDialog({
  botId,
  target,
  onClose,
}: {
  botId: string;
  target: TopicDataTarget;
  onClose: () => void;
}) {
  const { t } = useTranslation("aiSettings");
  const { chatId, topicId } = target;
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<TopicDataReport | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "deleting" | "deleted">("loading");
  const [failed, setFailed] = useState(false);
  const busy = state === "deleting";

  const endpoint = client.api.bots[":botId"].groups[":chatId"]["ignored-topics"][":topicId"].data;
  const param = { botId, chatId: String(chatId), topicId: String(topicId) };

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  useEffect(() => {
    let current = true;
    setReport(null);
    setFailed(false);
    setState("loading");
    void (async () => {
      try {
        const response = await endpoint.$get({ param });
        const body = await response.json();
        if (!current) return;
        if (body.ok) setReport(body.data);
        else setFailed(true);
      } catch {
        if (current) setFailed(true);
      }
      if (current) setState("ready");
    })();
    return () => {
      current = false;
    };
    // The endpoint and its parameters follow from these values.
  }, [botId, chatId, topicId]);

  const remove = async () => {
    setState("deleting");
    setFailed(false);
    try {
      const response = await endpoint.$delete({ param });
      const body = await response.json();
      if (!body.ok) throw new Error();
      setReport(body.data);
      setState("deleted");
    } catch {
      setFailed(true);
      setState("ready");
    }
  };

  const topic =
    topicId === GENERAL_FORUM_TOPIC_ID
      ? t("ignoredTopics.general")
      : t("ignoredTopics.topic", { id: topicId });
  const deleted = state === "deleted";
  const found = report !== null && COUNT_KEYS.some((key) => report.counts[key] > 0);
  const undetermined = UNDETERMINED_KEYS.filter((key) => (report?.undetermined[key] ?? 0) > 0);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-card text-foreground backdrop:bg-code/35 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-[20px] p-5 shadow-xl"
    >
      <h2 id={titleId} className="text-lg font-semibold tracking-tight">
        {t(deleted ? "topicData.deletedTitle" : "topicData.title", { topic })}
      </h2>
      <p className="text-muted-foreground mt-1 font-mono text-xs">{chatId}</p>

      <div className="mt-3 space-y-3 text-sm" aria-live="polite">
        {!deleted && <p>{t("topicData.description")}</p>}
        {state === "loading" && <p className="text-muted-foreground">{t("topicData.loading")}</p>}
        {failed && (
          <p role="alert" className="text-destructive">
            {t(report ? "topicData.deleteFailed" : "topicData.loadFailed")}
          </p>
        )}
        {report && !found && !deleted && <p>{t("topicData.empty")}</p>}
        {report && (found || deleted) && (
          <dl className="divide-y rounded-lg border">
            {COUNT_KEYS.map((key) => (
              <div key={key} className="flex justify-between gap-4 px-3 py-1.5">
                <dt>{t(`topicData.counts.${key}`)}</dt>
                <dd className="font-mono tabular-nums">{report.counts[key]}</dd>
              </div>
            ))}
          </dl>
        )}
        {report && !deleted && found && (
          <p className="text-warning">{t("topicData.summariesNotice")}</p>
        )}
        {report && (undetermined.length > 0 || report.activeVideoJobs > 0) && (
          <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-xs">
            {undetermined.map((key) => (
              <li key={key}>
                {t(`topicData.undetermined.${key}`, { total: report.undetermined[key] })}
              </li>
            ))}
            {report.activeVideoJobs > 0 && (
              <li>{t("topicData.activeVideoJobs", { total: report.activeVideoJobs })}</li>
            )}
          </ul>
        )}
        {report && <p className="text-muted-foreground text-xs">{t("topicData.limits")}</p>}
      </div>

      <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" autoFocus disabled={busy} onClick={onClose}>
          {t(deleted || !found ? "topicData.close" : "topicData.keep")}
        </Button>
        {found && !deleted && (
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}>
            {t(busy ? "topicData.deleting" : "topicData.delete")}
          </Button>
        )}
      </div>
    </dialog>
  );
}
