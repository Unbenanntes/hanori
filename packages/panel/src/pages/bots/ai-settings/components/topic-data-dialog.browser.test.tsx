import { i18n } from "@/i18n";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TopicDataDialog } from "./topic-data-dialog";

const counts = {
  messages: 12,
  summaries: 2,
  engagementSamples: 3,
  engagementContexts: 1,
  memories: 4,
  affinityNotes: 0,
  videoJobs: 0,
  logs: 5,
};
const report = {
  counts,
  undetermined: { messages: 7, engagementSamples: 0, memories: 1 },
  activeVideoJobs: 1,
};
const URL_PATH = "/api/bots/bot-1/groups/-100/ignored-topics/42/data";

function stubFetch(get: () => Response, remove: () => Response = () => Response.json({})) {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = input instanceof Request ? input.method : (init?.method ?? "GET");
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith(URL_PATH)) return Response.json({ ok: false }, { status: 404 });
      requests.push(method);
      return method === "DELETE" ? remove() : get();
    }),
  );
  return requests;
}

const ok = (data: unknown) => () => Response.json({ ok: true, data });
const open = (onClose = vi.fn()) => {
  render(
    <TopicDataDialog botId="bot-1" target={{ chatId: -100, topicId: 42 }} onClose={onClose} />,
  );
  return onClose;
};

beforeEach(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => vi.unstubAllGlobals());

test("keeps the data unless the deletion is confirmed", async () => {
  const requests = stubFetch(ok(report));
  const onClose = open();
  await expect.element(page.getByText("Messages", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("7 messages have no topic number", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText(/1 video jobs are still running/)).toBeVisible();
  await expect.element(page.getByText(/mix all topics of the group/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Keep data" })).toHaveFocus();
  await page.getByRole("button", { name: "Keep data" }).click();
  expect(onClose).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(requests).toEqual(["GET"]);
});

test("shows the numbers that were really deleted", async () => {
  const requests = stubFetch(
    ok(report),
    ok({ ...report, counts: { ...counts, messages: 13 }, activeVideoJobs: 0 }),
  );
  open();
  await page.getByRole("button", { name: "Delete data" }).click();
  await expect
    .element(page.getByRole("heading", { name: "Deleted stored data of Topic 42" }))
    .toBeVisible();
  await expect.element(page.getByText("13", { exact: true })).toBeVisible();
  expect(page.getByRole("button", { name: "Delete data" }).elements()).toHaveLength(0);
  expect(requests).toEqual(["GET", "DELETE"]);
});

test("offers no deletion when nothing matches or the count fails", async () => {
  const none = Object.fromEntries(Object.keys(counts).map((key) => [key, 0]));
  stubFetch(ok({ ...report, counts: none }));
  const { unmount } = await render(
    <TopicDataDialog botId="bot-1" target={{ chatId: -100, topicId: 42 }} onClose={vi.fn()} />,
  );
  await expect.element(page.getByText(/No stored data can be matched/)).toBeVisible();
  expect(page.getByRole("button", { name: "Delete data" }).elements()).toHaveLength(0);
  await unmount();

  stubFetch(() => Response.json({ ok: false, error: "x" }, { status: 409 }));
  open();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Could not count");
  expect(page.getByRole("button", { name: "Delete data" }).elements()).toHaveLength(0);
});

test("reports a failed deletion and allows another attempt", async () => {
  stubFetch(ok(report), () => Response.json({ ok: false, error: "x" }, { status: 500 }));
  open();
  await page.getByRole("button", { name: "Delete data" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Nothing was deleted");
  await expect.element(page.getByRole("button", { name: "Delete data" })).toBeEnabled();
});
