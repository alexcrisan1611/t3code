import type { LiveQueueSkip } from "@t3tools/client-runtime/state/live-queue";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:live-mode:v1";
const PersistedLiveMode = Schema.Struct({ active: Schema.Boolean });

/** How long the queue waits before it moves the user on, so a keypress can stop it. */
export const LIVE_MODE_COUNTDOWN_MS = 3_000;

export interface LiveModeCountdown {
  /** The thread on screen when the countdown began; leaving it ends the countdown. */
  readonly fromKey: string;
  readonly target: ScopedThreadRef;
  readonly title: string;
  readonly endsAt: number;
}

interface LiveModeStore {
  /** Whether this device is walking the queue. Kept across reloads. */
  readonly active: boolean;
  /** Threads sent to the back in this session. */
  readonly skipped: ReadonlyMap<string, LiveQueueSkip>;
  readonly countdown: LiveModeCountdown | null;
  readonly setActive: (active: boolean) => void;
  readonly skip: (key: string, signature: string) => void;
  readonly setCountdown: (countdown: LiveModeCountdown | null) => void;
}

function readActive(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return getLocalStorageItem(STORAGE_KEY, PersistedLiveMode)?.active ?? false;
  } catch {
    return false;
  }
}

function writeActive(active: boolean): void {
  if (typeof window === "undefined") return;
  try {
    setLocalStorageItem(STORAGE_KEY, { active }, PersistedLiveMode);
  } catch {
    // The choice still holds for this page; only the next reload forgets it.
  }
}

const NO_SKIPS: ReadonlyMap<string, LiveQueueSkip> = new Map();

export const useLiveModeStore = create<LiveModeStore>((set) => ({
  active: readActive(),
  skipped: NO_SKIPS,
  countdown: null,
  setActive: (active) => {
    writeActive(active);
    // A new session starts with nothing skipped.
    set({ active, skipped: NO_SKIPS, countdown: null });
  },
  skip: (key, signature) =>
    set((state) => {
      const skipped = new Map(state.skipped);
      // Deleted first so a thread skipped twice goes to the back again.
      skipped.delete(key);
      const last = Math.max(0, ...Array.from(skipped.values(), (skip) => skip.order));
      skipped.set(key, { signature, order: last + 1 });
      return { skipped };
    }),
  setCountdown: (countdown) => set({ countdown }),
}));
