// What live mode's voice can read from a thread and do to it. Every action returns a plain value
// the voice model is told as the result of its function call; a failure comes back as `error`
// text for the model to say, never as a failed effect.
import {
  CommandId,
  LIVE_MODE_IMPORTANCE_PRESETS,
  type LiveModeImportancePreset,
  MessageId,
  type PlanId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { SEND_TO_USER_TOOL_NAME, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as LiveMode from "./LiveMode.ts";

const clipStart = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}…`;
/** A long text keeps its opening and its end, where the outcome is. */
const clipMiddle = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.floor(max * 0.6))} […] ${text.slice(text.length - Math.floor(max * 0.4))}`;

/** How far back a thread is read for its recent exchange. */
const RECENT_MESSAGES = 40;
/** The id the orchestrator gives the message that records an answer to an agent's question. */
const ANSWER_MESSAGE_PREFIX = "async-answer:";

/**
 * The text an agent showed the user in full, which is a tool call and not a message. A call's
 * output is not always loaded with its record, so the text is then taken from what was sent.
 */
const shownToUser = (item: {
  readonly toolName: string | null;
  readonly input: unknown;
  readonly output?: unknown;
}): string | undefined => {
  const shown = sentMessageFromToolItem(item);
  if (shown !== undefined) return shown;
  if (resolveT3McpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME) return undefined;
  const { input } = item;
  return typeof input === "object" &&
    input !== null &&
    "message" in input &&
    typeof input.message === "string"
    ? input.message
    : undefined;
};

/**
 * An agent marks the option it would take in the label itself. Aloud that is said once, as a
 * fact about the option, and the option is still found by the name that was spoken.
 */
const RECOMMENDED = /\s*\(recommended\)\s*$/i;
const spokenLabel = (label: string) => label.replace(RECOMMENDED, "").trim();
const sameWords = (left: string, right: string) =>
  spokenLabel(left).toLowerCase() === spokenLabel(right).toLowerCase();

/** One thing said in a thread, as the voice model is told it. */
interface Said {
  readonly at: number;
  readonly from: "user" | "agent";
  readonly what?: string;
  readonly text: string;
}

const PLAN_IMPLEMENTATION_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:\n";

/** Something a thread waits on that lets its agent act once the user says yes. */
export type LiveVoiceApproval =
  | { readonly kind: "request"; readonly requestId: RuntimeRequestId; readonly asks: string }
  | { readonly kind: "plan"; readonly planId: PlanId; readonly markdown: string };

export interface LiveVoiceAnswer {
  /** The question's number, from 1. */
  readonly question: number;
  readonly options: ReadonlyArray<string>;
  readonly text: string | undefined;
}

export type LiveVoiceResult = Readonly<Record<string, unknown>>;

export const make = Effect.fn("LiveVoiceThreads.make")(function* (
  threads: ThreadManagementService.ThreadManagementServiceShape,
  liveMode: LiveMode.LiveMode["Service"],
) {
  const random = yield* SecureRandom.SecureRandom;
  const newId = random.uuidV4().pipe(Effect.orDie);
  const newCommandId = newId.pipe(Effect.map((id) => CommandId.make(`live-voice:${id}`)));

  /** A failed action is told to the model in words; the cause goes to the log. */
  const told = <E, R>(action: string, effect: Effect.Effect<LiveVoiceResult, E, R>) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("live voice action failed", { action, cause }).pipe(
          Effect.as<LiveVoiceResult>({ error: "It did not work. Tell the user and move on." }),
        ),
      ),
    );

  const shellOf = (threadId: ThreadId) => threads.getThreadShell(threadId);

  const pendingItem = Effect.fn("LiveVoiceThreads.pendingItem")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: [requestId],
    });
    return records.turnItems.find(
      (item) =>
        (item.type === "user_input_request" || item.type === "approval_request") &&
        item.requestId === requestId,
    );
  });

  /** The approval or plan the thread waits on, or null. */
  const approvalOf = Effect.fn("LiveVoiceThreads.approvalOf")(function* (threadId: ThreadId) {
    const shell = yield* shellOf(threadId);
    if (shell === null) return null;
    const pending = shell.pendingRuntimeRequest;
    if (pending !== null) {
      const item = yield* pendingItem(threadId, pending.id);
      if (item?.type !== "approval_request") return null;
      return {
        kind: "request",
        requestId: pending.id,
        asks: clipStart(
          [item.appName, item.prompt ?? item.reason ?? `A ${item.requestKind} request.`]
            .filter((part) => part !== undefined)
            .join(": "),
          800,
        ),
      } satisfies LiveVoiceApproval;
    }
    if (shell.interactionMode !== "plan" || !shell.hasActionableProposedPlan) return null;
    const { plans } = yield* threads.getThreadRecords(threadId, ["plans"]);
    const plan = plans.findLast(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    );
    if (plan?.kind !== "proposed_plan") return null;
    return { kind: "plan", planId: plan.id, markdown: plan.markdown } satisfies LiveVoiceApproval;
  });

  /**
   * What was said in the thread lately, oldest first. An agent writes short notes while it
   * works, so of each run only its last words are kept, next to what the user wrote and what
   * the agent showed the user. "latest" is the last exchange, enough to present the thread;
   * "full" reaches further back.
   */
  const conversation = Effect.fn("LiveVoiceThreads.conversation")(function* (
    threadId: ThreadId,
    read: "latest" | "full",
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user", "assistant"],
      recentMessageLimit: RECENT_MESSAGES,
    });
    const written = messages.filter((message) => message.text.trim().length > 0);
    const lastOfRun = new Map<string, string>();
    for (const message of written) {
      if (message.role === "assistant" && message.runId !== null) {
        lastOfRun.set(message.runId, message.id);
      }
    }
    const said: Array<Said> = written
      .filter(
        (message) =>
          message.role === "user" ||
          message.runId === null ||
          lastOfRun.get(message.runId) === message.id,
      )
      .map((message) => ({
        at: DateTime.toEpochMillis(message.createdAt),
        from: message.role === "user" ? "user" : "agent",
        ...(message.id.startsWith(ANSWER_MESSAGE_PREFIX)
          ? { what: "The user's answer to a question the agent asked earlier. It is settled." }
          : {}),
        text: message.text.trim(),
      }));
    {
      // What an agent shows the user in full is a tool call, not a message. It is often the
      // report a question follows, so even the latest exchange is not complete without it.
      const runs = [...new Set(written.flatMap((message) => message.runId ?? []))].slice(
        read === "full" ? -2 : -1,
      );
      const { turnItems } =
        runs.length === 0
          ? { turnItems: [] }
          : yield* threads.getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: runs });
      for (const item of turnItems) {
        if (item.type !== "dynamic_tool") continue;
        const shown = shownToUser(item)?.trim();
        if (shown === undefined || shown === "") continue;
        said.push({
          at: DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
          from: "agent",
          what: "A report the agent showed the user.",
          text: shown,
        });
      }
      said.sort((left, right) => left.at - right.at);
    }
    // The newest entries are kept, as many as fit what the model can take in at once.
    const [entries, each, total] = read === "full" ? [10, 3_500, 12_000] : [3, 2_500, 5_000];
    const kept: Array<Omit<Said, "at">> = [];
    let used = 0;
    for (const { at: _at, ...entry } of said.toReversed().slice(0, entries)) {
      const text = clipMiddle(entry.text, each);
      if (kept.length > 0 && used + text.length > total) break;
      used += text.length;
      kept.unshift({ ...entry, text });
    }
    return kept;
  });

  /**
   * What the thread is about and what it waits on, and the approval among it, which the caller
   * records as told to the model.
   */
  const describe = Effect.fn("LiveVoiceThreads.describe")(
    function* (threadId: ThreadId, read: "latest" | "full") {
      const shell = yield* shellOf(threadId);
      if (shell === null) {
        return { detail: { error: "That thread no longer exists." }, approval: null };
      }
      const detail: Record<string, unknown> = {};
      const pending = shell.pendingRuntimeRequest;
      if (pending !== null) {
        const item = yield* pendingItem(threadId, pending.id);
        if (item?.type === "user_input_request") {
          detail.openQuestions = item.questions.map((question, index) => ({
            number: index + 1,
            about: question.header,
            question: question.question,
            options: question.options.map((option) => ({
              label: spokenLabel(option.label),
              ...(RECOMMENDED.test(option.label) ? { recommended: true } : {}),
              // Some agents repeat the label as its description, which says nothing.
              ...(option.description.trim() === "" || sameWords(option.description, option.label)
                ? {}
                : { means: clipStart(option.description.trim(), 600) }),
            })),
            ...(question.multiSelect === true ? { severalAllowed: true } : {}),
            ...(question.allowCustomAnswer === false ? { optionsOnly: true } : {}),
          }));
        } else if (item?.type !== "approval_request") {
          detail.waitsOn = "Something only the user can do on screen.";
        }
      }
      const approval = yield* approvalOf(threadId);
      if (approval?.kind === "request") detail.asksApprovalFor = approval.asks;
      if (approval?.kind === "plan") detail.proposedPlan = clipStart(approval.markdown, 2_500);
      if (shell.status === "failed" && shell.lastError != null) {
        detail.error = clipStart(shell.lastError, 500);
      }
      detail.conversation = yield* conversation(threadId, read);
      return { detail: detail as LiveVoiceResult, approval };
    },
    Effect.catch((cause) =>
      Effect.logWarning("live voice action failed", { action: "describe", cause }).pipe(
        Effect.as({
          detail: { error: "The thread could not be read." } as LiveVoiceResult,
          approval: null,
        }),
      ),
    ),
  );

  const send = (threadId: ThreadId, text: string) =>
    told(
      "send",
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        if (shell === null) return { error: "That thread no longer exists." };
        if (shell.pendingRuntimeRequest?.kind === "user_input") {
          return { error: "This thread waits on a question. Use answer_question." };
        }
        if (shell.pendingRuntimeRequest !== null) {
          return { error: "This thread waits on an approval. Use approve or deny." };
        }
        const result = yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId: yield* newCommandId,
          threadId,
          messageId: MessageId.make(`live-voice:${yield* newId}`),
          text,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        return { sent: true, delivery: result.delivery };
      }),
    );

  const answer = (threadId: ThreadId, given: ReadonlyArray<LiveVoiceAnswer>) =>
    told(
      "answer",
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        const pending = shell?.pendingRuntimeRequest ?? null;
        const item = pending === null ? undefined : yield* pendingItem(threadId, pending.id);
        if (pending === null || item?.type !== "user_input_request") {
          return { error: "This thread has no open question. Use send_message." };
        }
        const answers: Record<string, string | ReadonlyArray<string>> = {};
        let dropped = false;
        for (const [index, question] of item.questions.entries()) {
          const mine = given.find((entry) => entry.question === index + 1);
          const picked = (mine?.options ?? []).flatMap((label) => {
            const option = question.options.find((option) => sameWords(option.label, label));
            return option === undefined ? [] : [option];
          });
          const said = mine?.text?.trim() || undefined;
          const text = question.allowCustomAnswer === false ? undefined : said;
          if (said !== undefined && text === undefined) dropped = true;
          const values = picked.map((option) => option.value ?? option.label);
          // An answer is either options or words. What the user said beyond an option's name
          // is not lost for that: the answer then goes in words and names what they chose.
          const worded =
            text === undefined || picked.length === 0
              ? text
              : picked.every((option) =>
                    text.toLowerCase().includes(spokenLabel(option.label).toLowerCase()),
                  )
                ? text
                : `${picked.map((option) => spokenLabel(option.label)).join(", ")}. ${text}`;
          const value = worded ?? (question.multiSelect ? values : values[0]);
          if (value !== undefined && (typeof value === "string" || value.length > 0)) {
            answers[question.id] = value;
          } else if (question.required !== false) {
            return {
              error: `Question ${index + 1} still needs an answer${
                question.allowCustomAnswer === false ? " from its options" : ""
              }.`,
            };
          }
        }
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: yield* newCommandId,
          threadId,
          requestId: pending.id,
          answers,
          createdBy: "user",
          creationSource: "web",
        });
        return {
          answered: true,
          ...(dropped
            ? {
                notPassedOn:
                  "This question takes only its options, so what the user said beyond them did not reach the agent. Tell the user.",
              }
            : {}),
        };
      }),
    );

  /** Lets the thread's agent go ahead with exactly `approval`. */
  const approve = (threadId: ThreadId, approval: LiveVoiceApproval, forSession: boolean) =>
    told(
      "approve",
      Effect.gen(function* () {
        if (approval.kind === "request") {
          yield* threads.dispatch({
            type: "runtime-request.respond",
            commandId: yield* newCommandId,
            threadId,
            requestId: approval.requestId,
            decision: forSession ? "acceptForSession" : "accept",
            createdBy: "user",
            creationSource: "web",
          });
          return { approved: true };
        }
        yield* threads.dispatch({
          type: "thread.interaction-mode.set",
          commandId: yield* newCommandId,
          threadId,
          interactionMode: "default",
        });
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: yield* newCommandId,
          threadId,
          messageId: MessageId.make(`live-voice:${yield* newId}`),
          text: `${PLAN_IMPLEMENTATION_PROMPT_PREFIX}${approval.markdown}`,
          attachments: [],
          sourcePlanRef: { threadId, planId: approval.planId },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        return { approved: true, started: "The agent is carrying out the plan." };
      }),
    );

  const deny = (threadId: ThreadId, requestId: RuntimeRequestId, reason: string | undefined) =>
    told(
      "deny",
      Effect.gen(function* () {
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: yield* newCommandId,
          threadId,
          requestId,
          decision: "decline",
          ...(reason === undefined ? {} : { feedback: reason }),
          createdBy: "user",
          creationSource: "web",
        });
        return { denied: true };
      }),
    );

  const interrupt = (threadId: ThreadId) =>
    told(
      "interrupt",
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        if (shell === null) return { error: "That thread no longer exists." };
        const result = yield* threads.interruptThread({
          projectId: shell.projectId,
          commandId: yield* newCommandId,
          threadId,
        });
        return result.type === "interrupt_requested"
          ? { stopped: true }
          : { error: "Nothing is running in that thread." };
      }),
    );

  const settle = (threadId: ThreadId) =>
    told(
      "settle",
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        if (shell === null) return { error: "That thread no longer exists." };
        if (shell.pendingRuntimeRequest !== null) {
          return {
            error:
              shell.pendingRuntimeRequest.kind === "user_input"
                ? "It still waits on a question, so it cannot be marked done until the question is answered. Tell the user and ask how to answer it."
                : "It still waits on an approval, so it cannot be marked done until the user approves or denies it. Tell the user and ask which.",
          };
        }
        yield* threads.settleThread({
          threadId,
          commandId: yield* newCommandId,
          byOwnAgent: false,
        });
        return { settled: true };
      }),
    );

  const snooze = (threadId: ThreadId, minutes: number) =>
    told(
      "snooze",
      Effect.gen(function* () {
        const until = DateTime.add(yield* DateTime.now, {
          minutes: Math.min(60 * 24 * 14, Math.max(1, Math.round(minutes))),
        });
        yield* threads.dispatch({
          type: "thread.snooze",
          commandId: yield* newCommandId,
          threadId,
          snoozedUntil: DateTime.formatIso(until),
        });
        return { snoozedUntil: DateTime.formatIso(until) };
      }),
    );

  const setImportance = (threadId: ThreadId, level: LiveModeImportancePreset) =>
    told(
      "setImportance",
      liveMode
        .change({ type: "thread", threadId, importance: LIVE_MODE_IMPORTANCE_PRESETS[level] })
        .pipe(Effect.as<LiveVoiceResult>({ importance: level })),
    );

  return {
    describe,
    approvalOf: (threadId: ThreadId) => approvalOf(threadId).pipe(Effect.orElseSucceed(() => null)),
    send,
    answer,
    approve,
    deny,
    interrupt,
    settle,
    snooze,
    setImportance,
  };
});
export type LiveVoiceThreads = Effect.Success<ReturnType<typeof make>>;
