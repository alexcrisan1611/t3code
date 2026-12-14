// The Gemini Live API over its WebSocket: JSON messages both ways, audio as base64 inside them.
// Only what live mode's voice needs: speech in, speech out, function calls, and resuming a
// session on a new connection, since one connection lasts about ten minutes.
import { LIVE_VOICE_INPUT_SAMPLE_RATE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";

const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MODEL = "models/gemini-4-live";
const INPUT_MIME_TYPE = `audio/pcm;rate=${LIVE_VOICE_INPUT_SAMPLE_RATE}`;

/** A function the model may call. `parameters` is the API's schema form, with upper-case types. */
export interface GeminiLiveFunction {
  readonly name: string;
  readonly description: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

const Transcription = Schema.Struct({ text: Schema.optional(Schema.String) });

const ServerMessage = Schema.Struct({
  setupComplete: Schema.optional(Schema.Unknown),
  serverContent: Schema.optional(
    Schema.Struct({
      modelTurn: Schema.optional(
        Schema.Struct({
          parts: Schema.optional(
            Schema.Array(
              Schema.Struct({
                inlineData: Schema.optional(Schema.Struct({ data: Schema.String })),
              }),
            ),
          ),
        }),
      ),
      turnComplete: Schema.optional(Schema.Boolean),
      interrupted: Schema.optional(Schema.Boolean),
      inputTranscription: Schema.optional(Transcription),
      outputTranscription: Schema.optional(Transcription),
    }),
  ),
  toolCall: Schema.optional(
    Schema.Struct({
      functionCalls: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
          }),
        ),
      ),
    }),
  ),
  toolCallCancellation: Schema.optional(
    Schema.Struct({ ids: Schema.optional(Schema.Array(Schema.String)) }),
  ),
  goAway: Schema.optional(Schema.Unknown),
  sessionResumptionUpdate: Schema.optional(
    Schema.Struct({
      newHandle: Schema.optional(Schema.String),
      resumable: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type GeminiLiveMessage = typeof ServerMessage.Type;

const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerMessage));
const textDecoder = new TextDecoder();

export class GeminiLiveError extends Schema.TaggedError<GeminiLiveError>()("GeminiLiveError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The voice model connection failed: ${this.detail}`;
  }
}

/**
 * Opens a session, or resumes the one `resumeHandle` names, and returns once the model is ready.
 * The connection closes with the scope.
 */
export const connect = Effect.fn("GeminiLive.connect")(function* (input: {
  readonly key: Redacted.Redacted<string>;
  readonly instruction: string;
  readonly functions: ReadonlyArray<GeminiLiveFunction>;
  /** One of the model's voice names. A resumed session keeps the voice it began with. */
  readonly voice: string;
  readonly resumeHandle: string | undefined;
}) {
  const socket = yield* Socket.makeWebSocket(ENDPOINT, {
    openTimeout: "10 seconds",
    headers: { "x-goog-api-key": Redacted.value(input.key) },
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  const failed = (detail: string) => (cause: unknown) => new GeminiLiveError({ detail, cause });
  const writer = yield* socket.writer;
  const reader = yield* socket.reader.pipe(Effect.mapError(failed("it did not open")));
  const send = (message: Readonly<Record<string, unknown>>) =>
    writer.write(JSON.stringify(message)).pipe(Effect.mapError(failed("a message was not sent")));
  // Frames arrive as binary holding JSON. A frame that does not parse is skipped, not fatal.
  const pull = reader.pull.pipe(
    Effect.mapError(failed("it closed")),
    Effect.flatMap((frames) =>
      Effect.forEach(frames, (frame) =>
        decodeMessage(typeof frame === "string" ? frame : textDecoder.decode(frame)).pipe(
          Effect.option,
        ),
      ),
    ),
    Effect.map((messages) =>
      messages.flatMap((message) => (message._tag === "Some" ? [message.value] : [])),
    ),
  );

  yield* send({
    setup: {
      model: MODEL,
      generationConfig: {
        responseModalities: ["AUDIO"],
        // The fastest setting: a voice that answers late feels broken.
        thinkingConfig: { thinkingLevel: "MINIMAL" },
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: input.voice } } },
      },
      systemInstruction: { parts: [{ text: input.instruction }] },
      tools: [
        {
          functionDeclarations: input.functions.map((declaration) => ({
            ...declaration,
            // The model waits for the result before it speaks about it.
            behavior: "BLOCKING",
          })),
        },
      ],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: input.resumeHandle === undefined ? {} : { handle: input.resumeHandle },
      contextWindowCompression: { slidingWindow: {} },
    },
  });
  // Nothing may be sent before the model confirms the setup.
  let ready = false;
  const early: Array<GeminiLiveMessage> = [];
  while (!ready) {
    for (const message of yield* pull) {
      if (message.setupComplete !== undefined) ready = true;
      else early.push(message);
    }
  }

  return {
    /** Messages that arrived with the setup confirmation, to handle before the first pull. */
    early,
    pull,
    sendAudio: (pcm: Uint8Array) =>
      send({
        realtimeInput: {
          audio: { data: Buffer.from(pcm).toString("base64"), mimeType: INPUT_MIME_TYPE },
        },
      }),
    /** The microphone went quiet; the model stops waiting for more audio. */
    sendAudioEnd: send({ realtimeInput: { audioStreamEnd: true } }),
    /** Text the model answers aloud, as if the user had said it. */
    sendText: (text: string) => send({ realtimeInput: { text } }),
    sendFunctionResult: (call: { readonly id: string; readonly name: string }, result: unknown) =>
      send({
        toolResponse: {
          functionResponses: [{ id: call.id, name: call.name, response: { result } }],
        },
      }),
  };
});
export type GeminiLiveConnection = Effect.Success<ReturnType<typeof connect>>;

/** The speech in a message, as raw PCM. */
export function messageAudio(message: GeminiLiveMessage): Array<Uint8Array> {
  return (message.serverContent?.modelTurn?.parts ?? []).flatMap((part) =>
    part.inlineData === undefined
      ? []
      : [new Uint8Array(Buffer.from(part.inlineData.data, "base64"))],
  );
}
