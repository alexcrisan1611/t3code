import {
  isListedThreadLineage,
  liveModeThreadImportance,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { formatThreadTitleContext } from "@t3tools/provider-core/server/threadTitleContext";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as LiveMode from "./LiveMode.ts";

/**
 * What the model is told to judge by. Fixed on purpose: the owner corrects a thread by rating it,
 * not by tuning this.
 */
function buildImportancePrompt(input: {
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly conversation: string;
  readonly previous: number | undefined;
}): string {
  return [
    "You order one developer's queue of coding-agent threads. Rate how important this thread is to that developer right now, as a number from 0.00 (can wait indefinitely) to 1.00 (drop everything).",
    "",
    "Score higher for: something broken in production or for real users, security or data-loss risk, work that blocks other work or other people, a stated deadline, a release or a customer waiting.",
    "Score lower for: experiments and exploration, questions asked out of curiosity, chores, cosmetic polish, refactors nobody is waiting for, work the developer called optional.",
    "Routine feature work with no urgency sits near 0.50. Use the whole scale and two decimals; do not default to 0.50 when the thread gives a reason to go higher or lower.",
    "Judge the work the developer asked for, not how the agent's last run went.",
    "",
    `Project: ${input.projectTitle}`,
    `Thread title: ${input.threadTitle}`,
    ...(input.previous === undefined ? [] : [`Your previous rating: ${input.previous.toFixed(2)}`]),
    "",
    "Conversation so far:",
    input.conversation,
    "",
    'Reply with the number only, for example 0.65. If you are asked for a JSON object with a "transcription" field, put only that number in the field.',
  ].join("\n");
}

/** The first number on the scale in the model's reply, or null when it gave none. */
function parseImportance(reply: string): number | null {
  const match = /(?<![\d.])(?:0?\.\d+|[01](?:\.\d+)?)(?![\d.])/u.exec(reply);
  if (match === null) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/**
 * Rates a thread's importance after each of its runs ends, while live mode is on: one model call
 * per run, through the model that also writes thread titles. A thread never rated before is
 * also rated the first time it asks the user something, since that is when the queue first has
 * to place it.
 */
export const make = Effect.gen(function* () {
  const liveMode = yield* LiveMode.LiveMode;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  const rate = Effect.fn("LiveModeRater.rate")(
    // `runId` is the run that just ended, or null when the thread only began to wait on the user.
    function* (threadId: ThreadId, runId: RunId | null) {
      const state = yield* liveMode.state;
      const current = state.threads[threadId];
      // The user's rating wins, so rating a thread they rated would only spend a model call.
      if (!state.enabled || current?.user !== undefined) return;
      if (runId === null ? current?.ai !== undefined : current?.aiRunId === runId) return;
      const records = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
      });
      const thread = records.thread;
      if (
        !isListedThreadLineage(thread.lineage) ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null
      )
        return;
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return;
      const context = formatThreadTitleContext(
        records.messages.filter((message) => !message.streaming),
      );
      if (context.message.length === 0) return;
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
      ).settings;
      // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
      const worktreePath = thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      // The one text operation that takes a free prompt; its reply field carries the number.
      const generated = yield* textGeneration.generateTranscriptionPostProcessing({
        cwd: worktreeExists ? worktreePath : project.value.workspaceRoot,
        prompt: buildImportancePrompt({
          projectTitle: project.value.title,
          threadTitle: thread.title,
          conversation: context.message,
          previous: current?.ai,
        }),
        modelSelection: settings.textGenerationModelSelection,
      });
      const importance = parseImportance(generated.transcription);
      if (importance === null) {
        return yield* Effect.logWarning("live mode rating had no number", { threadId, runId });
      }
      yield* liveMode.rateThread({ threadId, runId, importance });
      yield* Effect.logDebug("live mode rated thread", {
        threadId,
        runId,
        importance,
        effective: liveModeThreadImportance({ ai: importance }),
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("live mode rating skipped", { threadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("LiveModeRater.start")(function* () {
    // Keyed by thread. A run's state is reported more than once, so a rating already under way
    // is left to finish instead of being started again.
    const ratings = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) => {
        const runId =
          event.type === "run.updated" &&
          (event.payload.status === "completed" || event.payload.status === "failed")
            ? event.payload.id
            : null;
        const asksUser =
          event.type === "runtime-request.updated" &&
          event.payload.status === "pending" &&
          event.payload.kind !== "dynamic_tool_call" &&
          event.payload.kind !== "auth_refresh";
        return runId !== null || asksUser
          ? FiberMap.run(ratings, event.threadId, rate(event.threadId, runId), {
              onlyIfMissing: true,
            })
          : Effect.void;
      }),
    );
  });
  return { start };
});
