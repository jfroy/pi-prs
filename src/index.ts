import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  PI_PR_CI_FAILURE_CHANNEL,
  PI_PR_FEEDBACK_CHANNEL,
  PI_PR_PROTOCOL,
  PI_PR_STATE_CHANNEL,
  type FeedbackEvent,
  type PullRequestTarget,
  isCiFailureEvent,
  isFeedbackEvent,
} from "./api.ts";
import { BABYSIT_MESSAGE_TYPE, BABYSIT_PROMPT } from "./babysit.ts";
import {
  CI_FAILURE_MESSAGE_TYPE,
  formatCiFailureMessage,
  registerCiFailureRenderer,
} from "./ci-message.ts";
import { createFooterPublisher } from "./footer.ts";
import { formatModelMessage } from "./format.ts";
import { loadHtmlConverter } from "./markdown.ts";
import { FEEDBACK_MESSAGE_TYPE, registerFeedbackRenderer } from "./message.ts";
import { spawnListen } from "./events.ts";
import { createPoller } from "./poller.ts";
import {
  restoreWatch,
  samePullRequest,
  WATCH_STATE_TYPE,
  type WatchState,
} from "./watch-state.ts";

const USAGE = "Usage: /pr watch [--babysit] | /pr unwatch";

export default async function (pi: ExtensionAPI) {
  await loadHtmlConverter();

  let sessionActive = false;
  let savedTarget: PullRequestTarget | undefined;

  const footer = createFooterPublisher(pi);

  const poller = createPoller({
    pi,
    // GitHub event subscriptions wake the poller while watching; polling is the fallback.
    listen: spawnListen,
    onWatchChange: (target) => {
      if (!sessionActive) return;
      if (!target && !savedTarget) return;
      if (target && savedTarget && samePullRequest(target, savedTarget)) return;
      pi.appendEntry<WatchState>(WATCH_STATE_TYPE, {
        version: 1,
        target: target ?? null,
      });
      savedTarget = target;
    },
    onState: (state) => {
      pi.events.emit(PI_PR_STATE_CHANNEL, state);
      footer.publish(state);
    },
    onCiFailure: (event) => {
      // Outside a session the listener drops events; keep them unseen instead.
      if (!sessionActive) return false;
      pi.events.emit(PI_PR_CI_FAILURE_CHANNEL, event);
      return true;
    },
    onFeedback: (target, feedback) => {
      pi.events.emit(PI_PR_FEEDBACK_CHANNEL, {
        protocol: PI_PR_PROTOCOL,
        source: "pi-prs",
        target,
        feedback,
      } satisfies FeedbackEvent);
    },
  });

  registerFeedbackRenderer(pi);
  registerCiFailureRenderer(pi);

  const stopCiListener = pi.events.on(PI_PR_CI_FAILURE_CHANNEL, (raw) => {
    if (!sessionActive || !isCiFailureEvent(raw) || raw.failures.length === 0)
      return;
    pi.sendMessage(
      {
        customType: CI_FAILURE_MESSAGE_TYPE,
        content: formatCiFailureMessage(raw),
        display: true,
        details: raw,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  // Any extension may publish review feedback on this channel; pi-prs turns it
  // into a follow-up message for the agent.
  const stopFeedbackListener = pi.events.on(PI_PR_FEEDBACK_CHANNEL, (raw) => {
    if (!sessionActive || !isFeedbackEvent(raw) || raw.feedback.length === 0) {
      return;
    }
    pi.sendMessage(
      {
        customType: FEEDBACK_MESSAGE_TYPE,
        content: formatModelMessage(raw.target, raw.feedback),
        display: true,
        details: raw,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  pi.registerCommand("pr", {
    description:
      "Watch pull request feedback and CI failures, optionally with babysitting instructions",
    getArgumentCompletions: (prefix) => {
      const options = [
        {
          value: "watch",
          label: "watch",
          description: "Load review feedback and CI failures, then watch",
        },
        {
          value: "watch --babysit",
          label: "watch --babysit",
          description: "Watch and assess feedback, fix valid findings, reply and resolve",
        },
        { value: "unwatch", label: "unwatch", description: "Stop watching" },
      ];
      const matches = options.filter((option) =>
        option.value.startsWith(prefix),
      );
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      const action = words[0];

      if (action === "unwatch" && words.length === 1) {
        const stopped = poller.unwatch();
        ctx.ui.notify(
          stopped
            ? "Stopped watching the pull request"
            : "No pull request is being watched",
          "info",
        );
        return;
      }

      const babysit = words.length === 2 && words[1] === "--babysit";
      if (action !== "watch" || (words.length !== 1 && !babysit)) {
        ctx.ui.notify(USAGE, action ? "warning" : "info");
        return;
      }

      const result = await poller.watch(
        ctx.cwd,
        babysit
          ? () => {
              // Use the same synchronous enqueue path as feedback. sendUserMessage
              // awaits input hooks before queuing, even while the agent is busy.
              pi.sendMessage(
                {
                  customType: BABYSIT_MESSAGE_TYPE,
                  content: BABYSIT_PROMPT,
                  display: true,
                },
                { deliverAs: "followUp", triggerTurn: true },
              );
            }
          : undefined,
      );
      if (!result.ok) {
        ctx.ui.notify(`Cannot watch pull request: ${result.error}`, "error");
        return;
      }
      const target = result.target!;
      ctx.ui.notify(
        `Watching ${target.owner}/${target.name}#${target.number}`,
        "info",
      );
    },
  });

  const startSession = (ctx: ExtensionContext) => {
    // Shutdown stops timers, not the persisted watch intent. Rebuild from the
    // active branch on reattachment and tree navigation, without a babysit prompt.
    poller.stop();
    const resume = restoreWatch(ctx.sessionManager.getBranch());
    savedTarget = resume?.target;
    sessionActive = true;
    poller.start(ctx.cwd, resume);
  };
  pi.on("session_start", (_event, ctx) => startSession(ctx));
  pi.on("session_tree", (_event, ctx) => startSession(ctx));

  pi.on("session_shutdown", () => {
    sessionActive = false;
    poller.stop();
    footer.clear();
    footer.dispose();
    stopFeedbackListener();
    stopCiListener();
  });
}
