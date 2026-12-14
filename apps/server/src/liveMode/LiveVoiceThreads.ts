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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as LiveMode from "./LiveMode.ts";

/** The model summarises aloud, so it is given the end of a long text, where the outcome is. */
const clipEnd = (text: string, max: number) =>
  text.length <= max ? text : `…${text.slice(text.length - max)}`;
const clipStart = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}…`;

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
   * What the thread is about and what it waits on, short enough to say in a line, and the
   * approval among it, which the caller records as told to the model.
   */
  const describe = Effect.fn("LiveVoiceThreads.describe")(
    function* (threadId: ThreadId, messages: number) {
      const shell = yield* shellOf(threadId);
      if (shell === null) {
        return { detail: { error: "That thread no longer exists." }, approval: null };
      }
      const detail: Record<string, unknown> = {};
      const pending = shell.pendingRuntimeRequest;
      if (pending !== null) {
        const item = yield* pendingItem(threadId, pending.id);
        if (item?.type === "user_input_request") {
          detail.questions = item.questions.map((question, index) => ({
            number: index + 1,
            question: question.question,
            options: question.options.map((option) => option.label),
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
      const records = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: messages,
      });
      detail.lastMessages = records.messages
        .filter((message) => message.text.trim().length > 0)
        .map((message) => ({
          from: message.role === "user" ? "user" : "agent",
          text: clipEnd(message.text.trim(), 1_500),
        }));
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
        for (const [index, question] of item.questions.entries()) {
          const mine = given.find((entry) => entry.question === index + 1);
          const picked = (mine?.options ?? []).flatMap((label) => {
            const option = question.options.find(
              (option) => option.label.toLowerCase() === label.trim().toLowerCase(),
            );
            return option === undefined ? [] : [option.value ?? option.label];
          });
          const text =
            question.allowCustomAnswer === false ? undefined : mine?.text?.trim() || undefined;
          const value = question.multiSelect
            ? picked.length > 0
              ? picked
              : text
            : (picked[0] ?? text);
          if (value !== undefined) answers[question.id] = value;
          else if (question.required !== false) {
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
        return { answered: true };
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
