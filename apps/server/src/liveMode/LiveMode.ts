// Live mode's ratings: how much each thread and project matters to the owner. Kept in a file of
// its own beside the database, with no migration, so a build without live mode opens the same home.
import {
  EMPTY_LIVE_MODE_STATE,
  type LiveModeChange,
  LiveModeError,
  LiveModeState,
  type LiveModeUpdate,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";

export class LiveMode extends Context.Service<
  LiveMode,
  {
    readonly state: Effect.Effect<LiveModeState>;
    /** The snapshot first, then each change. */
    readonly updates: Stream.Stream<LiveModeUpdate>;
    readonly change: (change: LiveModeChange) => Effect.Effect<void, LiveModeError>;
    /**
     * Records the AI's rating of a thread after `runId`, or with null while its run still waits
     * on the user, so the run's end rates it again. The user's own rating is left alone.
     */
    readonly rateThread: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly importance: number;
    }) => Effect.Effect<void, LiveModeError>;
  }
>()("t3/liveMode/LiveMode") {}

const StoredState = Schema.fromJsonString(LiveModeState);
const decodeStored = Schema.decodeEffect(StoredState);
const encodeStored = Schema.encodeEffect(StoredState);

/** Two decimals, inside the scale. */
const roundImportance = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;

function applyChange(
  state: LiveModeState,
  change: LiveModeChange,
): { readonly state: LiveModeState; readonly update: LiveModeUpdate } {
  if (change.type === "enabled") {
    return { state: { ...state, enabled: change.enabled }, update: change };
  }
  if (change.type === "project") {
    const { [change.projectId]: _removed, ...projects } = state.projects;
    const importance = change.importance === null ? null : roundImportance(change.importance);
    return {
      state: {
        ...state,
        projects: importance === null ? projects : { ...projects, [change.projectId]: importance },
      },
      update: { type: "project", projectId: change.projectId, importance },
    };
  }
  const { [change.threadId]: current, ...threads } = state.threads;
  const { user: _user, ...rest } = current ?? {};
  const next =
    change.importance === null ? rest : { ...rest, user: roundImportance(change.importance) };
  const importance = Object.keys(next).length === 0 ? null : next;
  return {
    state: {
      ...state,
      threads: importance === null ? threads : { ...threads, [change.threadId]: importance },
    },
    update: { type: "thread", threadId: change.threadId, importance },
  };
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const filePath = path.join(config.stateDir, "live-mode.json");

  const stored = yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodeStored),
    Effect.catch((cause) =>
      // A missing file is a home that never used live mode. An unreadable one starts empty rather
      // than stopping the server: ratings are rebuilt as runs finish.
      (cause._tag === "PlatformError" && cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("live mode ratings could not be read; starting empty", { cause })
      ).pipe(Effect.as(EMPTY_LIVE_MODE_STATE)),
    ),
  );
  const stateRef = yield* Ref.make<LiveModeState>(stored);
  const updates = yield* PubSub.unbounded<LiveModeUpdate>();
  // One writer at a time, so the file always holds the latest state.
  const writes = yield* Semaphore.make(1);

  const commit = (
    decide: (
      state: LiveModeState,
    ) => { readonly state: LiveModeState; readonly update: LiveModeUpdate } | null,
  ) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const decided = decide(yield* Ref.get(stateRef));
        if (decided === null) return;
        yield* encodeStored(decided.state).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.mapError(
            (cause) => new LiveModeError({ detail: "the ratings file was not written", cause }),
          ),
        );
        yield* Ref.set(stateRef, decided.state);
        yield* PubSub.publish(updates, decided.update);
      }),
    );

  return LiveMode.of({
    state: Ref.get(stateRef),
    updates: Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change made meanwhile is not lost.
        const subscription = yield* PubSub.subscribe(updates);
        const state = yield* Ref.get(stateRef);
        return Stream.concat(
          Stream.make<Array<LiveModeUpdate>>({ type: "snapshot", state }),
          Stream.fromSubscription(subscription),
        );
      }),
    ),
    change: Effect.fn("LiveMode.change")(function (change) {
      return commit((state) => applyChange(state, change));
    }),
    rateThread: Effect.fn("LiveMode.rateThread")(function (input) {
      return commit((state) => {
        const importance = {
          ...state.threads[input.threadId],
          ai: roundImportance(input.importance),
          ...(input.runId === null ? {} : { aiRunId: input.runId }),
        };
        return {
          state: { ...state, threads: { ...state.threads, [input.threadId]: importance } },
          update: { type: "thread", threadId: input.threadId, importance },
        };
      });
    }),
  });
});

export const layer = Layer.effect(LiveMode, make);
