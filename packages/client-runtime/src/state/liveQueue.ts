import {
  DEFAULT_LIVE_MODE_IMPORTANCE,
  type EnvironmentId,
  type LiveModeState,
  liveModeThreadImportance,
} from "@t3tools/contracts";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { filterVisibleThreadListThreads } from "./threadList.ts";
import { effectiveSnoozed, hasQueuedTurnStart } from "./threadSettled.ts";
import { hasUnseenCompletion, resolveThreadListRowStatus } from "./threadStatus.ts";

/**
 * Why a thread is in the live queue. All but `backlog` wait on the user: an agent stalled on
 * an approval, a question, a guest's message or a plan, or a run that failed or finished unseen.
 * `backlog` is an idle thread the user has already seen.
 */
export type LiveQueueReason =
  | "approval"
  | "input"
  | "request"
  | "plan"
  | "failed"
  | "done"
  | "backlog";

/** Every reason, in the order the queue ranks them among equals. */
export const LIVE_QUEUE_REASONS = [
  "approval",
  "input",
  "request",
  "plan",
  "failed",
  "done",
  "backlog",
] as const satisfies ReadonlyArray<LiveQueueReason>;

/** A skip holds until the thread waits on something new, which changes its signature. */
export interface LiveQueueSkip {
  readonly signature: string;
  readonly order: number;
}

export interface LiveQueueEntry<T> {
  readonly thread: T;
  readonly key: string;
  readonly reason: LiveQueueReason;
  /** The thread's importance plus its project's, 0 to 2. */
  readonly rank: number;
  readonly waitingSince: number;
  readonly signature: string;
  readonly skipped: boolean;
}

export interface BuildLiveQueueInput<T extends EnvironmentThreadShell> {
  readonly threads: readonly T[];
  readonly environmentId: EnvironmentId;
  readonly state: LiveModeState;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
  readonly skipped?: ReadonlyMap<string, LiveQueueSkip> | undefined;
}

const AGENT_STALLED: ReadonlySet<LiveQueueReason> = new Set([
  "approval",
  "input",
  "request",
  "plan",
]);

function firstTimestampMs(...candidates: ReadonlyArray<string | null | undefined>): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/** Null when the thread is out of the queue: settled, snoozed, archived, working or empty. */
function resolveLiveQueueReason(
  thread: EnvironmentThreadShell,
  now: string,
): LiveQueueReason | null {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (thread.settledOverride === "settled") return null;
  if (effectiveSnoozed(thread, { now })) return null;
  const status = resolveThreadListRowStatus(thread);
  if (status === "approval" || status === "input" || status === "request") return status;
  if (isThreadWorking(thread) || hasQueuedTurnStart(thread, { now })) return null;
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) return "plan";
  if (status === "failed" || status === "limited") return "failed";
  if (hasUnseenCompletion(thread)) return "done";
  // A thread nobody has written in yet has nothing to come back to.
  return thread.latestRun === null && thread.latestUserMessageAt === null ? null : "backlog";
}

function waitingSince(thread: EnvironmentThreadShell, reason: LiveQueueReason): number {
  if (reason === "backlog") {
    return firstTimestampMs(thread.lastVisitedAt, thread.latestRun?.completedAt, thread.createdAt);
  }
  if (reason === "approval" || reason === "input" || reason === "request") {
    return firstTimestampMs(thread.pendingUserInputAt, thread.updatedAt);
  }
  return firstTimestampMs(thread.latestRun?.completedAt, thread.updatedAt);
}

function liveQueueRank(
  state: LiveModeState,
  thread: Pick<EnvironmentThreadShell, "id" | "projectId">,
): number {
  const rank =
    liveModeThreadImportance(state.threads[thread.id]) +
    (state.projects[thread.projectId] ?? DEFAULT_LIVE_MODE_IMPORTANCE);
  return Math.round(rank * 100) / 100;
}

function tier(entry: LiveQueueEntry<unknown>): number {
  if (entry.skipped) return 2;
  return entry.reason === "backlog" ? 1 : 0;
}

/**
 * One environment's threads in the order live mode walks them: those waiting on the user,
 * then the backlog, then the ones skipped this session. Within a tier the most important
 * comes first; among equals a stalled agent beats a finished run, then the longest wait.
 */
export function buildLiveQueue<T extends EnvironmentThreadShell>(
  input: BuildLiveQueueInput<T>,
): ReadonlyArray<LiveQueueEntry<T>> {
  const visible = filterVisibleThreadListThreads(input.threads, {
    environmentId: input.environmentId,
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const skipOrder = new Map<string, number>();
  const entries: LiveQueueEntry<T>[] = [];
  for (const thread of visible) {
    const reason = resolveLiveQueueReason(thread, input.now);
    if (reason === null) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const since = waitingSince(thread, reason);
    const signature = reason === "backlog" ? reason : `${reason}:${since}`;
    const skip = input.skipped?.get(key);
    const skipped = skip !== undefined && skip.signature === signature;
    if (skipped) skipOrder.set(key, skip.order);
    entries.push({
      thread,
      key,
      reason,
      rank: liveQueueRank(input.state, thread),
      waitingSince: since,
      signature,
      skipped,
    });
  }
  return entries.sort((left, right) => {
    const leftTier = tier(left);
    const rightTier = tier(right);
    if (leftTier !== rightTier) return leftTier - rightTier;
    if (leftTier === 2) return (skipOrder.get(left.key) ?? 0) - (skipOrder.get(right.key) ?? 0);
    if (left.rank !== right.rank) return right.rank - left.rank;
    const leftStalled = AGENT_STALLED.has(left.reason);
    if (leftStalled !== AGENT_STALLED.has(right.reason)) return leftStalled ? -1 : 1;
    if (left.waitingSince !== right.waitingSince) return left.waitingSince - right.waitingSince;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
}

/** The queue without the thread on screen, which is what comes after it. */
export function liveQueueAfter<T>(
  queue: ReadonlyArray<LiveQueueEntry<T>>,
  currentKey: string | null,
): ReadonlyArray<LiveQueueEntry<T>> {
  return currentKey === null ? queue : queue.filter((entry) => entry.key !== currentKey);
}
