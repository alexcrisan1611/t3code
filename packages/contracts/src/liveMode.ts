import * as Schema from "effect/Schema";

import { ProjectId, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** How much a thread or a project matters to its owner, from 0 (least) to 1 (most). */
export const LiveModeImportance = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);
export type LiveModeImportance = typeof LiveModeImportance.Type;

/** What the user picks; the AI rates anywhere on the scale. */
export const LIVE_MODE_IMPORTANCE_PRESETS = { low: 0.25, normal: 0.5, high: 0.75 } as const;
export type LiveModeImportancePreset = keyof typeof LIVE_MODE_IMPORTANCE_PRESETS;

/** Unrated threads and projects sit here, so the queue works before anything is rated. */
export const DEFAULT_LIVE_MODE_IMPORTANCE = LIVE_MODE_IMPORTANCE_PRESETS.normal;

export const LiveModeThreadImportance = Schema.Struct({
  /** The user's own rating. It always wins and the AI never overwrites it. */
  user: Schema.optional(LiveModeImportance),
  ai: Schema.optional(LiveModeImportance),
  /** The finished run the AI rating was made after, so one run is rated once. */
  aiRunId: Schema.optional(RunId),
});
export type LiveModeThreadImportance = typeof LiveModeThreadImportance.Type;

export const LiveModeState = Schema.Struct({
  /** Beta switch for this environment. Off: no thread is rated and clients hide live mode. */
  enabled: Schema.Boolean,
  threads: Schema.Record(ThreadId, LiveModeThreadImportance),
  projects: Schema.Record(ProjectId, LiveModeImportance),
});
export type LiveModeState = typeof LiveModeState.Type;

export const EMPTY_LIVE_MODE_STATE: LiveModeState = { enabled: false, threads: {}, projects: {} };

/** The first update of a subscription is the snapshot; the rest say what changed. */
export const LiveModeUpdate = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), state: LiveModeState }),
  Schema.Struct({ type: Schema.Literal("enabled"), enabled: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("thread"),
    threadId: ThreadId,
    importance: Schema.NullOr(LiveModeThreadImportance),
  }),
  Schema.Struct({
    type: Schema.Literal("project"),
    projectId: ProjectId,
    importance: Schema.NullOr(LiveModeImportance),
  }),
]);
export type LiveModeUpdate = typeof LiveModeUpdate.Type;

/** A null importance clears the user's rating: the thread falls back to the AI's, a project to the default. */
export const LiveModeChange = Schema.Union([
  Schema.Struct({ type: Schema.Literal("enabled"), enabled: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("thread"),
    threadId: ThreadId,
    importance: Schema.NullOr(LiveModeImportance),
  }),
  Schema.Struct({
    type: Schema.Literal("project"),
    projectId: ProjectId,
    importance: Schema.NullOr(LiveModeImportance),
  }),
]);
export type LiveModeChange = typeof LiveModeChange.Type;

export class LiveModeError extends Schema.TaggedError<LiveModeError>()("LiveModeError", {
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Live mode could not save: ${this.detail}`;
  }
}

export function applyLiveModeUpdate(
  state: LiveModeState | undefined,
  update: LiveModeUpdate,
): LiveModeState {
  if (update.type === "snapshot") return update.state;
  const current = state ?? EMPTY_LIVE_MODE_STATE;
  if (update.type === "enabled") return { ...current, enabled: update.enabled };
  if (update.type === "thread") {
    const { [update.threadId]: _removed, ...threads } = current.threads;
    return {
      ...current,
      threads:
        update.importance === null ? threads : { ...threads, [update.threadId]: update.importance },
    };
  }
  const { [update.projectId]: _removed, ...projects } = current.projects;
  return {
    ...current,
    projects:
      update.importance === null
        ? projects
        : { ...projects, [update.projectId]: update.importance },
  };
}

/** The user's rating, else the AI's, else the default. */
export function liveModeThreadImportance(
  importance: LiveModeThreadImportance | undefined,
): LiveModeImportance {
  return importance?.user ?? importance?.ai ?? DEFAULT_LIVE_MODE_IMPORTANCE;
}

/** The preset a stored value reads as in menus, or null when the AI put it between presets. */
export function liveModeImportancePreset(
  value: number | undefined,
): LiveModeImportancePreset | null {
  if (value === undefined) return null;
  for (const preset of ["low", "normal", "high"] as const) {
    if (Math.abs(LIVE_MODE_IMPORTANCE_PRESETS[preset] - value) < 0.005) return preset;
  }
  return null;
}
