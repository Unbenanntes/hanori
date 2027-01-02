/** Overrides inherit current Bot task-Agent defaults at execution time. No credentials are stored here. */
export interface AgentExecutionConfig {
  providerId?: string;
  modelId?: string;
  systemPrompt?: string;
  toolNames?: string[];
  timeoutMs?: number;
  maxSteps?: number;
}

export type TaskSchedule =
  | { kind: "once"; at: string; timezone: string }
  | { kind: "interval"; startsAt: string; everySeconds: number; timezone: string }
  | {
      kind: "calendar";
      startsAt: string;
      timezone: string;
      period: "week" | "month" | "quarter";
      hour: number;
      minute: number;
      weekday?: number;
      dayOfMonth?: number;
    };

export const MAX_SCHEDULED_TASK_TOPICS = 50;
export const MAX_SCHEDULED_TASK_TOPIC_NAME_LENGTH = 128;
/** Applies when an approved plan reads history without naming a limit. */
export const DEFAULT_SCHEDULED_TASK_MESSAGES = 500;

export interface ScheduledTaskTopic {
  id: number;
  /** Written by a person. Telegram gives a Bot no way to look a topic's name up. */
  name?: string;
}
export type ScheduledTaskTopics =
  | { mode: "selected"; items: ScheduledTaskTopic[] }
  | { mode: "all" };
/** What one run read from a topic. Without `returnedCount` the run did not read it. */
export interface ScheduledTaskTopicRead extends ScheduledTaskTopic {
  returnedCount?: number;
  truncated?: boolean;
  /** Ignored in the group settings after the plan was saved, so the run skipped it. */
  ignored?: true;
}

export interface ScheduledTaskPlan {
  name: string;
  instructions: string;
  dataScope: {
    kind: "none" | "chat";
    lookbackHours?: number;
    maxMessages?: number;
    /** Absent for plans that read only the topic the task belongs to. */
    topics?: ScheduledTaskTopics;
  };
  destination: { chatId: number; threadId?: number };
  schedule: TaskSchedule;
  agentName?: string;
  agent: AgentExecutionConfig;
}

/** The plan as it ran, with what was read from each topic of a multi-topic plan. */
export type ScheduledTaskRunPlan = ScheduledTaskPlan & { topicReads?: ScheduledTaskTopicRead[] };

export interface ScheduledTaskActor {
  botId: string;
  chatId: number;
  threadId?: number;
  userId: number;
  userName?: string;
  isAdmin: boolean;
  isBotAdmin?: boolean;
}
export type ScheduledTaskStatus = "pending" | "active" | "paused" | "completed" | "cancelled";
export interface ScheduledTaskRecord {
  id: string;
  botId: string;
  chatId: number;
  threadId: number | null;
  proposerId: number;
  approvedByUserId: number | null;
  proposerName: string;
  activePlan: ScheduledTaskPlan | null;
  pendingPlan: ScheduledTaskPlan | null;
  revision: number;
  pendingVersion: number | null;
  expiresAt: string | null;
  confirmationMessageId: number | null;
  status: ScheduledTaskStatus;
  nextRunAt: string | null;
  runningRunId: string | null;
  consecutiveFailures: number;
  createdAt: string;
  latestRun?: ScheduledTaskRun | null;
}
export interface ScheduledTaskRun {
  id: string;
  taskId: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  trial: boolean;
  manual?: boolean;
  messageIds?: number[];
  scheduledFor: string;
  startedAt: string;
  finishedAt: string | null;
  plan: ScheduledTaskRunPlan;
  agent: AgentExecutionConfig;
  output: string | null;
  error: string | null;
}
export interface ScheduledTaskDecision {
  id: string;
  version: number;
  messageId?: number;
  action: "approve" | "trial" | "cancel";
}
export interface ScheduledTaskPort {
  propose(
    actor: ScheduledTaskActor,
    plan: ScheduledTaskPlan,
    taskId?: string,
  ): Promise<ScheduledTaskRecord>;
  bindConfirmation(
    actor: ScheduledTaskActor,
    id: string,
    version: number,
    messageId: number,
  ): Promise<void>;
  decide(actor: ScheduledTaskActor, decision: ScheduledTaskDecision): Promise<ScheduledTaskRecord>;
  get(actor: ScheduledTaskActor, id: string): Promise<ScheduledTaskRecord | null>;
  list(actor: ScheduledTaskActor): Promise<ScheduledTaskRecord[]>;
  runs(actor: ScheduledTaskActor, id: string): Promise<ScheduledTaskRun[]>;
  manage(
    actor: ScheduledTaskActor,
    id: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<ScheduledTaskRecord>;
  getPendingDiscussion(
    actor: ScheduledTaskActor,
    replyToMessageId?: number,
  ): Promise<ScheduledTaskRecord | null>;
}
