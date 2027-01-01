import { i18n } from "@/i18n";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useState } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { GroupOverrideRow } from "./group-override-row";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

test("warns when a group override exceeds the default history budget", async () => {
  render(
    <GroupOverrideRow
      savedIgnoredTopicIds={[]}
      canManageIgnoredTopics
      onReviewTopicData={vi.fn()}
      groupKey="-100"
      override={{
        chatId: -100,
        whitelisted: true,
        groupHistoryMaxTokens: 16_000,
      }}
      onUpdate={vi.fn()}
      onRemove={vi.fn()}
    />,
  );

  await page.getByRole("button", { name: "Expand group settings" }).click();

  await expect.element(page.getByText(/This budget exceeds the default/)).toBeVisible();
  const historyBudget = page.getByRole("spinbutton").last();
  await expect.element(historyBudget).toHaveAttribute("min", "2000");
  await expect.element(historyBudget).toHaveAttribute("step", "1000");
});

function IgnoredTopicsHarness(props: {
  ids?: number[];
  saved?: number[];
  canManage?: boolean;
  onReview?: (topicId: number) => void;
  onRemove?: () => void;
}) {
  const [ids, setIds] = useState(props.ids);
  return (
    <>
      <code data-testid="ids">{JSON.stringify(ids)}</code>
      <GroupOverrideRow
        groupKey="-1001234567890"
        override={{ chatId: -1001234567890, whitelisted: true, ignoredTopicIds: ids }}
        savedIgnoredTopicIds={props.saved ?? []}
        canManageIgnoredTopics={props.canManage ?? true}
        onReviewTopicData={props.onReview ?? vi.fn()}
        onUpdate={(updates) => "ignoredTopicIds" in updates && setIds(updates.ignoredTopicIds)}
        onRemove={props.onRemove ?? vi.fn()}
      />
    </>
  );
}

const topicInput = () => page.getByLabelText("Ignored topics");
async function addTopic(value: string) {
  await topicInput().fill(value);
  await page.getByRole("button", { name: "Ignore topic" }).click();
}

test("adds ignored topics by ID or link and explains what it cannot verify", async () => {
  render(<IgnoredTopicsHarness />);
  await page.getByRole("button", { name: "Expand group settings" }).click();
  const ids = page.getByTestId("ids");

  await addTopic("https://t.me/c/1234567890/42/7?single");
  await addTopic("1");
  await expect.element(ids).toHaveTextContent("[1,42]");
  await expect.element(page.getByText("General (ID 1)")).toBeVisible();

  await addTopic("https://t.me/c/999/50/7");
  await expect.element(page.getByRole("alert")).toHaveTextContent("another group");
  await addTopic("not a topic");
  await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a topic ID");
  await addTopic("42");
  await expect.element(page.getByRole("alert")).toHaveTextContent("already in the list");
  await expect.element(ids).toHaveTextContent("[1,42]");

  await addTopic("https://t.me/c/1234567890/60");
  await expect.element(page.getByRole("status")).toHaveTextContent("could also be a message");
  await addTopic("https://t.me/some_group/70/7");
  await expect.element(page.getByRole("status")).toHaveTextContent("names a public group");
  await expect.element(ids).toHaveTextContent("[1,42,60,70]");
  await expect.element(page.getByText(/Telegram still delivers these messages/)).toBeVisible();
});

test("removes the last ignored topic with an explicit empty list", async () => {
  const onReview = vi.fn();
  render(<IgnoredTopicsHarness ids={[42, 50]} saved={[42]} onReview={onReview} />);
  await page.getByRole("button", { name: "Expand group settings" }).click();
  // Topic 50 is not saved yet, so there is nothing to clean up.
  await page.getByRole("button", { name: /Show stored data/ }).click();
  expect(onReview).toHaveBeenCalledWith(42);
  await page.getByRole("button", { name: "Stop ignoring topic 50" }).click();
  await page.getByRole("button", { name: "Stop ignoring topic 42" }).click();
  await expect.element(page.getByTestId("ids")).toHaveTextContent("[]");
});

test("lets an editor see, but neither change nor remove, a group's ignored topics", async () => {
  render(<IgnoredTopicsHarness ids={[42]} saved={[42]} canManage={false} />);
  await page.getByRole("button", { name: "Expand group settings" }).click();
  await expect.element(page.getByText("Topic 42")).toBeVisible();
  await expect.element(topicInput()).toBeDisabled();
  await expect.element(page.getByText(/Only owners and admins can change this list/)).toBeVisible();
  expect(page.getByRole("button", { name: /Stop ignoring/ }).elements()).toHaveLength(0);
  await expect
    .element(page.getByRole("button", { name: "Remove group -1001234567890" }))
    .toBeDisabled();
});

test("warns that removing a group ends its ignored topics", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const onRemove = vi.fn();
  render(<IgnoredTopicsHarness ids={[42]} saved={[42]} onRemove={onRemove} />);
  await page.getByRole("button", { name: "Remove group -1001234567890" }).click();
  expect(confirm.mock.calls[0]?.[0]).toContain("the Bot will read them again");
  expect(onRemove).not.toHaveBeenCalled();
  confirm.mockRestore();
});
