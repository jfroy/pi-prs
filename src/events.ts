import { spawn } from "node:child_process";

/**
 * GitHub event subscriptions (`gh event listen`, in public preview) wake the
 * poller when a watched pull request changes, so feedback and CI failures
 * arrive in seconds instead of on the next poll.
 *
 * Events are a hint, never the source of truth: each one only schedules the
 * normal poll cycle, which reads GitHub as before. Accounts without the
 * preview, older gh releases and event types GitHub does not serve yet all
 * fall back to polling.
 */

export const CHECK_SUITE_EVENT =
  "com.github.pull_request.check_suite.status.changed.v1";

export const PULL_REQUEST_EVENTS = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  CHECK_SUITE_EVENT,
] as const;

/** Refused accounts and unsupported event types are tried again after this. */
export const EVENT_RETRY_MS = 3_600_000;
const BACKOFF_MS = [15_000, 60_000, 300_000, 900_000];
const STDERR_LIMIT = 4_096;

export type ListenExit =
  /** The listener ended without an error, for example when its subscription expired. */
  | { kind: "ended" }
  /** This account, or this gh, cannot use event subscriptions. */
  | { kind: "disabled"; error: string }
  /** GitHub refused these event types; the rest still work. */
  | { kind: "unsupported"; types: string[]; error: string }
  | { kind: "error"; error: string };

export interface ListenHandlers {
  /** The stream is attached: changes from now on arrive as events. */
  onAttach(): void;
  onEvent(type: string): void;
  onExit(exit: ListenExit): void;
}

export interface Listener {
  stop(): void;
}

export type Listen = (
  cwd: string,
  url: string,
  types: readonly string[],
  handlers: ListenHandlers,
) => Listener;

export function listenArgs(url: string, types: readonly string[]): string[] {
  return [
    "event",
    "listen",
    "--resource",
    url,
    "--event",
    types.join(","),
    "--follow",
    "--jq",
    ".type",
  ];
}

export function classifyExit(code: number | null, stderr: string): ListenExit {
  const error = stderr.trim();
  if (/not enabled for this account|unknown command "event"/i.test(error)) {
    return { kind: "disabled", error };
  }
  const unsupported = /Unsupported event types: ([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(
    error,
  );
  if (unsupported?.[1]) {
    return {
      kind: "unsupported",
      types: unsupported[1]
        .split(",")
        .map((type) => type.trim())
        .filter(Boolean),
      error,
    };
  }
  if (code === 0) return { kind: "ended" };
  return { kind: "error", error: error || `gh event listen exited with ${code}` };
}

/** Runs `gh event listen --follow` and reports each event line as it arrives. */
export const spawnListen: Listen = (cwd, url, types, handlers) => {
  let stopped = false;
  let stderr = "";
  let pending = "";
  const child = spawn("gh", listenArgs(url, types), {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const type = line.trim();
      if (type && !stopped) handlers.onEvent(type);
    }
  });
  child.stderr.on("data", (chunk: string) => {
    // gh prints this each time the stream (re)attaches.
    if (!stopped && /Listening for events/i.test(chunk)) handlers.onAttach();
    stderr = (stderr + chunk).slice(-STDERR_LIMIT);
  });
  let exited = false;
  const exit = (result: ListenExit) => {
    if (exited) return;
    exited = true;
    if (!stopped) handlers.onExit(result);
  };
  child.on("error", (error) => exit({ kind: "error", error: error.message }));
  child.on("close", (code) => exit(classifyExit(code, stderr)));
  return {
    stop: () => {
      stopped = true;
      child.kill();
    },
  };
};

/** What GitHub accepted lately, shared by every listener of a poller. */
export interface EventSupport {
  available(): boolean;
  types(): string[];
  /** CI results arrive as events too, so a running CI needn't be polled fast. */
  coversCi(): boolean;
  /** When a listener for this URL may start again after failures. */
  retryAt(url: string): number;
  record(url: string, exit: ListenExit): void;
  attached(url: string): void;
}

export function createEventSupport(now: () => number = Date.now): EventSupport {
  let disabledUntil = 0;
  const dropped = new Map<string, number>();
  const failures = new Map<string, { count: number; retryAt: number }>();
  const types = () =>
    PULL_REQUEST_EVENTS.filter((type) => (dropped.get(type) ?? 0) <= now());
  return {
    available: () => now() >= disabledUntil && types().length > 0,
    types,
    coversCi: () => types().includes(CHECK_SUITE_EVENT),
    retryAt: (url) => failures.get(url)?.retryAt ?? 0,
    attached: (url) => {
      failures.delete(url);
    },
    record: (url, exit) => {
      if (exit.kind === "disabled") {
        disabledUntil = now() + EVENT_RETRY_MS;
      } else if (exit.kind === "unsupported") {
        for (const type of exit.types) dropped.set(type, now() + EVENT_RETRY_MS);
      } else if (exit.kind === "error") {
        const count = (failures.get(url)?.count ?? 0) + 1;
        const delay = BACKOFF_MS[Math.min(count, BACKOFF_MS.length) - 1] ?? 0;
        failures.set(url, { count, retryAt: now() + delay });
      }
    },
  };
}
