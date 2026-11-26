import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CHECK_SUITE_EVENT,
  EVENT_RETRY_MS,
  PULL_REQUEST_EVENTS,
  classifyExit,
  createEventSupport,
  listenArgs,
  type Listen,
  type ListenHandlers,
} from "./events.ts";
import { createPoller } from "./poller.ts";

const url = "https://github.com/acme/repo/pull/1";

// What GitHub answered in November 2026, while check suite events weren't served yet.
const UNSUPPORTED =
  "invalid subscription request: HTTP 422: Unsupported event types: com.github.pull_request.check_suite.status.changed.v1 (https://api.github.com/event-subscriptions)\nEventSubscription.event_types unsupported";
const DISABLED =
  "event subscriptions are in preview and not enabled for this account: HTTP 403: Event subscriptions are not enabled for this account (https://api.github.com/event-subscriptions)";

test("listens to the pull request event types and follows the stream", () => {
  const args = listenArgs(url, PULL_REQUEST_EVENTS);
  assert.deepEqual(args.slice(0, 4), ["event", "listen", "--resource", url]);
  assert.equal(args[args.indexOf("--event") + 1], PULL_REQUEST_EVENTS.join(","));
  assert.ok(args.includes("--follow"));
});

test("classifies listener exits", () => {
  assert.deepEqual(classifyExit(0, ""), { kind: "ended" });
  assert.equal(classifyExit(1, DISABLED).kind, "disabled");
  assert.equal(classifyExit(1, 'unknown command "event" for "gh"').kind, "disabled");
  assert.deepEqual(classifyExit(1, UNSUPPORTED), {
    kind: "unsupported",
    types: [CHECK_SUITE_EVENT],
    error: UNSUPPORTED,
  });
  assert.equal(classifyExit(1, "HTTP 404: Not Found").kind, "error");
  assert.equal(classifyExit(null, "").kind, "error");
});

test("event support drops refused types and accounts for an hour, and backs off errors per pull request", () => {
  let clock = 0;
  const support = createEventSupport(() => clock);
  assert.equal(support.coversCi(), true);
  support.record(url, classifyExit(1, UNSUPPORTED));
  assert.equal(support.coversCi(), false);
  assert.equal(support.types().length, PULL_REQUEST_EVENTS.length - 1);
  assert.equal(support.available(), true);

  support.record(url, { kind: "error", error: "boom" });
  assert.equal(support.retryAt(url), 15_000);
  support.record(url, { kind: "error", error: "boom" });
  assert.equal(support.retryAt(url), 60_000);
  support.attached(url);
  assert.equal(support.retryAt(url), 0);

  support.record(url, classifyExit(1, DISABLED));
  assert.equal(support.available(), false);
  clock += EVENT_RETRY_MS;
  assert.equal(support.available(), true);
  assert.equal(support.coversCi(), true);
});

interface FakeListener {
  url: string;
  types: readonly string[];
  handlers: ListenHandlers;
  stopped: boolean;
}

function harness(options: { ciRunning?: boolean } = {}) {
  let ciRunning = options.ciRunning ?? false;
  let feedbackReads = 0;
  let clock = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let handle = 0;
  const listeners: FakeListener[] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify(value),
    stderr: "",
  });
  const pi = {
    exec: async (command: string, args: string[]) => {
      if (command === "git") {
        if (args.includes("symbolic-ref")) return { code: 0, stdout: "feature", stderr: "" };
        if (args.includes("rev-parse")) return { code: 0, stdout: "origin/feature", stderr: "" };
        if (args.includes("config")) {
          return { code: 0, stdout: "remote.origin.url https://github.com/acme/repo.git", stderr: "" };
        }
      }
      if (command === "gh" && args[0] === "pr") {
        if (args.includes("headRefOid,state,statusCheckRollup")) {
          return response({
            headRefOid: "sha-1",
            state: "OPEN",
            statusCheckRollup: [
              ciRunning
                ? { __typename: "CheckRun", name: "unit", status: "IN_PROGRESS", conclusion: null }
                : { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-01-01T00:00:00Z" },
            ],
          });
        }
        if (args.includes("headRefOid,state")) return response({ headRefOid: "sha-1", state: "OPEN" });
        return { code: 1, stdout: "", stderr: "no pull requests found" };
      }
      if (command === "gh" && args[0] === "api") {
        const query = args.find((arg) => arg.startsWith("query=")) ?? "";
        if (query.includes("headRefName")) {
          return response({
            data: { repository: { open: { nodes: [{
              number: 1, url, state: "OPEN", headRefOid: "sha-1",
              headRepositoryOwner: { login: "acme" },
            }] } } },
          });
        }
        if (query.includes("viewer { login }")) feedbackReads++;
        return response({
          data: {
            viewer: { login: "me" },
            repository: { pullRequest: {
              state: "OPEN",
              comments: { nodes: [] },
              reviews: { nodes: [] },
              reviewThreads: { nodes: [] },
            } },
          },
        });
      }
      assert.fail(`Unexpected command: ${command} ${args.join(" ")}`);
    },
  } as unknown as ExtensionAPI;
  const listen: Listen = (_cwd, listenUrl, types, handlers) => {
    const entry: FakeListener = { url: listenUrl, types, handlers, stopped: false };
    listeners.push(entry);
    return { stop: () => { entry.stopped = true; } };
  };
  const support = createEventSupport(() => clock);
  const poller = createPoller({
    pi,
    onState: () => {},
    onFeedback: () => {},
    listen,
    events: support,
    now: () => clock,
    timers: {
      set: (callback, delay) => { timers.set(++handle, { callback, delay }); return handle; },
      clear: (id) => { timers.delete(id as number); },
    },
  });
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.ok(condition(), "expected asynchronous work to finish");
  };
  /** The single pending timer's delay, once the poller is idle again. */
  const pending = async () => {
    await until(() => timers.size === 1);
    return [...timers.values()][0]!.delay;
  };
  const fire = async () => {
    const [id, entry] = [...timers.entries()][0]!;
    timers.delete(id);
    entry.callback();
    await until(() => timers.size === 1);
  };
  return {
    poller, listeners, support, pending, fire, until,
    feedbackReads: () => feedbackReads,
    setCiRunning: (value: boolean) => { ciRunning = value; },
    advance: (ms: number) => { clock += ms; },
  };
}

test("watching starts one listener on the pull request; unwatching stops it", async () => {
  const h = harness();
  h.poller.start("/repo");
  assert.equal(await h.pending(), 60_000);
  assert.equal(h.listeners.length, 0, "no listener before watching");

  assert.equal((await h.poller.watch("/repo")).ok, true);
  assert.equal(h.listeners.length, 1);
  assert.equal(h.listeners[0]!.url, url);
  assert.deepEqual(h.listeners[0]!.types, [...PULL_REQUEST_EVENTS]);
  assert.equal(await h.pending(), 30_000, "not attached yet: plain watch cadence");

  h.poller.unwatch();
  assert.equal(h.listeners[0]!.stopped, true);
  h.poller.stop();
});

test("an attached stream reads once, then slows polling; each event reads after a short settle", async () => {
  const h = harness();
  h.poller.start("/repo");
  await h.pending();
  await h.poller.watch("/repo");
  await h.pending();

  h.listeners[0]!.handlers.onAttach();
  assert.equal(await h.pending(), 0, "read the current state once attached");
  const reads = h.feedbackReads();
  await h.fire();
  assert.equal(h.feedbackReads(), reads + 1);
  assert.equal(await h.pending(), 120_000, "events cover changes: slow safety poll");

  h.listeners[0]!.handlers.onEvent("com.github.pull_request.review.submitted.v1");
  assert.equal(await h.pending(), 2_000);
  await h.fire();
  assert.equal(h.feedbackReads(), reads + 2);
  assert.equal(await h.pending(), 120_000);
  assert.equal(h.listeners.length, 1, "the same listener keeps following the stream");
  h.poller.stop();
  assert.equal(h.listeners[0]!.stopped, true);
});

test("without check suite events, running CI keeps the watch cadence", async () => {
  const h = harness({ ciRunning: true });
  h.poller.start("/repo");
  await h.pending();
  await h.poller.watch("/repo");
  await h.pending();

  h.listeners[0]!.handlers.onExit(classifyExit(1, UNSUPPORTED));
  assert.equal(h.listeners.length, 2, "restarted at once without the refused type");
  assert.ok(!h.listeners[1]!.types.includes(CHECK_SUITE_EVENT));
  h.listeners[1]!.handlers.onAttach();
  await h.fire();
  assert.equal(await h.pending(), 30_000, "CI results still need polling");

  h.setCiRunning(false);
  await h.fire();
  assert.equal(await h.pending(), 120_000, "CI done: back to the slow safety poll");
  h.poller.stop();
});

test("an account without the preview polls as before and doesn't retry for an hour", async () => {
  const h = harness();
  h.poller.start("/repo");
  await h.pending();
  await h.poller.watch("/repo");
  await h.pending();

  h.listeners[0]!.handlers.onExit(classifyExit(1, DISABLED));
  assert.equal(await h.pending(), 30_000);
  await h.fire();
  assert.equal(h.listeners.length, 1, "no new listener while refused");
  assert.equal(await h.pending(), 30_000);

  h.advance(EVENT_RETRY_MS);
  await h.fire();
  assert.equal(h.listeners.length, 2, "tried again after an hour");
  h.poller.stop();
});

test("listener errors back off before the next listener", async () => {
  const h = harness();
  h.poller.start("/repo");
  await h.pending();
  await h.poller.watch("/repo");
  await h.pending();

  h.listeners[0]!.handlers.onExit({ kind: "error", error: "HTTP 502" });
  await h.fire();
  assert.equal(h.listeners.length, 1, "backing off");
  h.advance(15_000);
  await h.fire();
  assert.equal(h.listeners.length, 2);
  h.poller.stop();
});

test("callbacks from a replaced listener are ignored", async () => {
  const h = harness();
  h.poller.start("/repo");
  await h.pending();
  await h.poller.watch("/repo");
  await h.pending();
  const old = h.listeners[0]!;
  h.poller.unwatch();
  await h.pending();
  old.handlers.onEvent("com.github.pull_request.head.changed.v1");
  old.handlers.onAttach();
  assert.equal(await h.pending(), 60_000, "an unwatched pull request stays on the idle cadence");
  h.poller.stop();
});
