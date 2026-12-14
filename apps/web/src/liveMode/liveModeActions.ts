import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { liveQueueAfter, type LiveQueueEntry } from "@t3tools/client-runtime/state/live-queue";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { isMacPlatform } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { liveModeStateAtom, readLiveQueue } from "./liveModeState";
import { LIVE_MODE_COUNTDOWN_MS, useLiveModeStore } from "./liveModeStore";

/** What the mounted sidebar lends live mode: where the user is, and how to move them. */
interface LiveModeNavigator {
  readonly currentKey: () => string | null;
  readonly navigate: (threadRef: ScopedThreadRef) => void;
}

let navigator: LiveModeNavigator | null = null;
/** Lent by the voice session, which this module cannot import: it imports this one. */
let muteHandler: (() => void) | null = null;

export function registerLiveModeMuteHandler(handler: () => void): void {
  muteHandler = handler;
}

let countdownTimer: ReturnType<typeof setTimeout> | undefined;

export function registerLiveModeNavigator(next: LiveModeNavigator): () => void {
  navigator = next;
  return () => {
    if (navigator === next) navigator = null;
  };
}

function toRef(entry: LiveQueueEntry<EnvironmentThreadShell>): ScopedThreadRef {
  return scopeThreadRef(entry.thread.environmentId, entry.thread.id);
}

function nextEntry(currentKey: string | null): LiveQueueEntry<EnvironmentThreadShell> | null {
  const queue = readLiveQueue();
  return queue === null ? null : (liveQueueAfter(queue, currentKey)[0] ?? null);
}

export function cancelLiveModeCountdown(): void {
  clearTimeout(countdownTimer);
  countdownTimer = undefined;
  const store = useLiveModeStore.getState();
  if (store.countdown !== null) store.setCountdown(null);
}

/** Waits, then moves on from the thread on screen, unless the user stays or leaves first. */
export function startLiveModeCountdown(fromKey: string): void {
  cancelLiveModeCountdown();
  const entry = nextEntry(fromKey);
  if (entry === null) return;
  useLiveModeStore.getState().setCountdown({
    fromKey,
    target: toRef(entry),
    title: entry.thread.title,
    endsAt: Date.now() + LIVE_MODE_COUNTDOWN_MS,
  });
  countdownTimer = setTimeout(() => {
    countdownTimer = undefined;
    useLiveModeStore.getState().setCountdown(null);
    if (navigator === null || navigator.currentKey() !== fromKey) return;
    // The queue can change during the wait, so the move goes to what is next now.
    const next = nextEntry(fromKey);
    if (next !== null) navigator.navigate(toRef(next));
  }, LIVE_MODE_COUNTDOWN_MS);
}

/** The thread on screen, as a scoped key. Null with no sidebar mounted or no thread open. */
export function liveModeCurrentKey(): string | null {
  return navigator?.currentKey() ?? null;
}

export function liveModeOpen(threadRef: ScopedThreadRef): void {
  cancelLiveModeCountdown();
  navigator?.navigate(threadRef);
}

export function liveModeNext(): void {
  cancelLiveModeCountdown();
  if (navigator === null) return;
  const entry = nextEntry(navigator.currentKey());
  if (entry !== null) navigator.navigate(toRef(entry));
}

/** Sends the thread on screen to the back of the queue for this session and moves on. */
export function liveModeSkip(): void {
  cancelLiveModeCountdown();
  if (navigator === null) return;
  const currentKey = navigator.currentKey();
  const current = readLiveQueue()?.find((entry) => entry.key === currentKey);
  if (current !== undefined) useLiveModeStore.getState().skip(current.key, current.signature);
  liveModeNext();
}

function liveModeAvailable(): boolean {
  return appAtomRegistry.get(liveModeStateAtom)?.enabled === true;
}

/** Where a walk through the queue begins. */
export function liveModeGoToTop(): void {
  cancelLiveModeCountdown();
  const top = readLiveQueue()?.[0];
  if (navigator === null || top === undefined) return;
  if (top.key !== navigator.currentKey()) navigator.navigate(toRef(top));
}

export function setLiveModeActive(active: boolean): void {
  cancelLiveModeCountdown();
  if (active && !liveModeAvailable()) return;
  useLiveModeStore.getState().setActive(active);
  if (active) liveModeGoToTop();
}

function toggleLiveMode(): void {
  setLiveModeActive(!useLiveModeStore.getState().active);
}

/**
 * Where a settle, snooze or send-and-next goes from `currentKey` while this device walks the
 * queue, best first. Null when it does not, and the sidebar's own order decides.
 */
export function liveModeNextThreadRefs(
  currentKey: string,
  excludedKeys?: ReadonlySet<string>,
): ScopedThreadRef[] | null {
  const queue = readLiveQueue();
  if (queue === null) return null;
  return liveQueueAfter(queue, currentKey)
    .filter((entry) => !excludedKeys?.has(entry.key))
    .map(toRef);
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT")
  );
}

export const LIVE_MODE_SHORTCUTS = {
  toggle: { code: "KeyL", key: "L" },
  next: { code: "Period", key: "." },
  skip: { code: "Comma", key: "," },
  mute: { code: "KeyM", key: "M" },
} as const;

/** How a live-mode shortcut reads on this platform, such as Ctrl+Alt+L. */
export function liveModeShortcutLabel(action: keyof typeof LIVE_MODE_SHORTCUTS): string {
  const { key } = LIVE_MODE_SHORTCUTS[action];
  return isMacPlatform(globalThis.navigator?.platform ?? "") ? `⌥⌘${key}` : `Ctrl+Alt+${key}`;
}

function onKeyDown(event: KeyboardEvent): void {
  if (useLiveModeStore.getState().countdown !== null) {
    if (event.key === "Escape") {
      // Claimed here so the same press does not also stop the agent that just started.
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelLiveModeCountdown();
      return;
    }
    // Typing says the user is staying; the key itself goes on to the field.
    if (
      event.key.length === 1 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      isEditable(event.target)
    ) {
      cancelLiveModeCountdown();
    }
  }
  if (event.repeat || !event.altKey || event.shiftKey) return;
  const mac = isMacPlatform(globalThis.navigator?.platform ?? "");
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
  const action = (Object.keys(LIVE_MODE_SHORTCUTS) as Array<keyof typeof LIVE_MODE_SHORTCUTS>).find(
    (candidate) => LIVE_MODE_SHORTCUTS[candidate].code === event.code,
  );
  if (action === undefined || !liveModeAvailable()) return;
  if (action !== "toggle" && !useLiveModeStore.getState().active) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (action === "toggle") toggleLiveMode();
  else if (action === "next") liveModeNext();
  else if (action === "skip") liveModeSkip();
  else muteHandler?.();
}

/**
 * Listens from app start, ahead of every component's own listener: the chat's Escape stops a
 * running agent, and a countdown's Escape must reach live mode first.
 */
export function installLiveModeKeys(): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
