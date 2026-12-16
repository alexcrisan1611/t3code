import { useAtomValue } from "@effect/atom-react";
import { buildLiveQueue, type LiveQueueEntry } from "@t3tools/client-runtime/state/live-queue";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentId,
  type LiveModeChange,
  type LiveModeState,
  liveModeThreadImportance,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { useNowMinute } from "../hooks/useNowMinute";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readDelegatedUnderParent, useDelegatedUnderParent } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { useLiveModeStore } from "./liveModeStore";

export type LiveQueue = ReadonlyArray<LiveQueueEntry<EnvironmentThreadShell>>;

const NO_ENTRIES: LiveQueue = Object.freeze([]);
const NO_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(Object.freeze([])).pipe(
  Atom.withLabel("web-live-mode:no-threads"),
);

/**
 * Live mode's state on the primary environment: null until it loads, and for good on a server
 * that has no live mode. A live session walks one environment, and this is the one.
 */
export const liveModeStateAtom = Atom.make((get): LiveModeState | null => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  return AsyncResult.getOrElse(
    get(serverEnvironment.liveMode({ environmentId, input: {} })),
    () => null,
  );
}).pipe(Atom.withLabel("web-live-mode:state"));

export function useLiveModeState(): LiveModeState | null {
  return useAtomValue(liveModeStateAtom);
}

export interface LiveQueueView {
  /** The Labs switch is on, so rating and the queue are offered. */
  readonly available: boolean;
  /** This device is walking the queue. */
  readonly active: boolean;
  readonly queue: LiveQueue;
}

export function useLiveQueue(): LiveQueueView {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const state = useLiveModeState();
  const available = state?.enabled === true;
  const active = useLiveModeStore((store) => store.active) && available;
  const skipped = useLiveModeStore((store) => store.skipped);
  const threads = useAtomValue(
    active ? environmentThreadShells.quietThreadShellsAtom : NO_THREADS_ATOM,
  );
  const delegatedUnderParent = useDelegatedUnderParent();
  const now = useNowMinute();
  const queue =
    active && environmentId !== null && state !== null
      ? buildLiveQueue({ threads, environmentId, state, now, delegatedUnderParent, skipped })
      : NO_ENTRIES;
  return { available, active, queue };
}

/** The queue as it stands now, for handlers; null while this device is not walking it. */
export function readLiveQueue(): LiveQueue | null {
  const store = useLiveModeStore.getState();
  if (!store.active) return null;
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const state = appAtomRegistry.get(liveModeStateAtom);
  if (environmentId === null || state === null || !state.enabled) return null;
  return buildLiveQueue({
    threads: appAtomRegistry.get(environmentThreadShells.visibleThreadShellsAtom),
    environmentId,
    state,
    now: new Date().toISOString(),
    delegatedUnderParent: readDelegatedUnderParent(),
    skipped: store.skipped,
  });
}

/** How a thread stands apart from the ordinary, which is all a list row marks. */
type LiveModeStanding = "high" | "low";

function liveModeStanding(importance: number): LiveModeStanding | null {
  if (importance >= 0.65) return "high";
  if (importance <= 0.35) return "low";
  return null;
}

const threadStandingAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  return Atom.make((get): LiveModeStanding | null => {
    const state = get(liveModeStateAtom);
    if (state === null || !state.enabled) return null;
    if (get(primaryEnvironmentIdAtom) !== environmentId) return null;
    const importance = state.threads[threadId];
    return importance === undefined ? null : liveModeStanding(liveModeThreadImportance(importance));
  }).pipe(Atom.withLabel(`web-live-mode:thread-standing:${key}`));
});

export function useLiveModeThreadStanding(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): LiveModeStanding | null {
  return useAtomValue(threadStandingAtom(JSON.stringify([environmentId, threadId])));
}

/** Null when the environment has no live mode to rate threads for. */
export function readLiveModeState(environmentId: EnvironmentId): LiveModeState | null {
  if (appAtomRegistry.get(primaryEnvironmentIdAtom) !== environmentId) return null;
  const state = appAtomRegistry.get(liveModeStateAtom);
  return state?.enabled === true ? state : null;
}

export function changeLiveMode(change: LiveModeChange): void {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return;
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.changeLiveMode,
    { environmentId, input: change },
    { label: "live mode change" },
  ).then(async (result) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const m = await getMessages();
    toastManager.add({ type: "error", title: m(msg("Couldn't save. Try again.")) });
  });
}
