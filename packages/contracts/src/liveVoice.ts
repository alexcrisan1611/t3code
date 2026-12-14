// Live mode's voice session. The browser holds one socket to its T3 server: microphone audio goes
// up as binary frames, the agent's speech comes down as binary frames, and both sides exchange
// the JSON messages below as text frames. The server holds the session with the voice model.
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

export const LIVE_VOICE_PATH = "/ws/live-voice";
/** Microphone audio: 16-bit little-endian mono PCM. */
export const LIVE_VOICE_INPUT_SAMPLE_RATE = 16_000;
/** The agent's speech: 16-bit little-endian mono PCM. */
export const LIVE_VOICE_OUTPUT_SAMPLE_RATE = 24_000;
/** One second of microphone audio; clients send a tenth of that at a time. */
export const LIVE_VOICE_MAX_CHUNK_BYTES = LIVE_VOICE_INPUT_SAMPLE_RATE * 2;
export const LIVE_VOICE_MAX_COMMAND_BYTES = 64 * 1024;

const Title = Schema.String.check(Schema.isMaxLength(300));

/** The voices the agent can speak in, by the model's names for them. The first is the default. */
export const LIVE_VOICE_VOICES = [
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Aoede",
  "Algenib",
  "Achernar",
  "Sulafat",
] as const;
export const LiveVoiceVoice = Schema.Literals(LIVE_VOICE_VOICES);
export type LiveVoiceVoice = typeof LiveVoiceVoice.Type;

/** A thread as the live queue shows it. `working` and `idle` are threads outside the queue. */
export const LiveVoiceThread = Schema.Struct({
  threadId: ThreadId,
  title: Title,
  project: Title,
  state: Schema.Literals([
    "approval",
    "input",
    "request",
    "plan",
    "failed",
    "done",
    "backlog",
    "working",
    "idle",
  ]),
});
export type LiveVoiceThread = typeof LiveVoiceThread.Type;

/** What the user sees: the thread on screen and the queue behind it, in order. */
export const LiveVoiceScreen = Schema.Struct({
  current: Schema.NullOr(LiveVoiceThread),
  upNext: Schema.Array(LiveVoiceThread).check(Schema.isMaxLength(12)),
  /** How many threads wait behind the one on screen, including those past `upNext`. */
  waiting: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type LiveVoiceScreen = typeof LiveVoiceScreen.Type;

export const LiveVoiceCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("start"),
    screen: LiveVoiceScreen,
    /** The interface language, spoken until the user is heard in another. */
    locale: Schema.String.check(Schema.isMaxLength(35)),
    voice: Schema.optional(LiveVoiceVoice),
  }),
  Schema.Struct({
    type: Schema.Literal("screen"),
    screen: LiveVoiceScreen,
    /**
     * Why it changed: the user moved by hand, the thread on screen stopped needing them, or the
     * queue behind it changed.
     */
    cause: Schema.Literals(["navigated", "released", "queue"]),
  }),
  Schema.Struct({ type: Schema.Literal("mute"), muted: Schema.Boolean }),
  /** Speak in another voice from now on. The agent starts its conversation over to do so. */
  Schema.Struct({ type: Schema.Literal("voice"), voice: LiveVoiceVoice }),
  /** The answer to a `do` event: whether the screen moved, and what it shows now. */
  Schema.Struct({
    type: Schema.Literal("done"),
    id: Schema.String.check(Schema.isMaxLength(64)),
    ok: Schema.Boolean,
    screen: LiveVoiceScreen,
  }),
  Schema.Struct({ type: Schema.Literal("stop") }),
]);
export type LiveVoiceCommand = typeof LiveVoiceCommand.Type;

export const LiveVoiceEndReason = Schema.Literals([
  "all-clear",
  "stopped",
  "unavailable",
  "failed",
]);
export type LiveVoiceEndReason = typeof LiveVoiceEndReason.Type;

export const LiveVoiceEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  /** Whether the server hears speech in the microphone audio right now. */
  Schema.Struct({ type: Schema.Literal("hearing"), hearing: Schema.Boolean }),
  /** The user spoke over the agent: drop the speech not played yet. */
  Schema.Struct({ type: Schema.Literal("interrupted") }),
  Schema.Struct({
    type: Schema.Literal("caption"),
    speaker: Schema.Literals(["user", "agent"]),
    text: Schema.String,
  }),
  /** Move the screen; answer with a `done` command carrying the same id. */
  Schema.Struct({
    type: Schema.Literal("do"),
    id: Schema.String,
    action: Schema.Literals(["open", "next", "skip"]),
    threadId: Schema.optional(ThreadId),
  }),
  Schema.Struct({ type: Schema.Literal("ended"), reason: LiveVoiceEndReason }),
]);
export type LiveVoiceEvent = typeof LiveVoiceEvent.Type;
