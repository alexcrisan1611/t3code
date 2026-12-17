// Live mode's voice: one socket from the browser, one session with the voice model. Microphone
// audio comes up and only what the speech gate hears as speech goes on to the model. The model's
// speech goes back down; its function calls act on threads here or ask the browser to move.
import {
  AuthOrchestrationOperateScope,
  LIVE_MODE_IMPORTANCE_PRESETS,
  LIVE_VOICE_MAX_CHUNK_BYTES,
  LIVE_VOICE_MAX_COMMAND_BYTES,
  LIVE_VOICE_PATH,
  LIVE_VOICE_VOICES,
  LiveVoiceCommand,
  type LiveModeImportancePreset,
  type LiveVoiceEndReason,
  type LiveVoiceEvent,
  type LiveVoiceScreen,
  type LiveVoiceThread,
  type LiveVoiceVoice,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GeminiLive from "./GeminiLive.ts";
import * as LiveMode from "./LiveMode.ts";
import * as LiveVoiceThreads from "./LiveVoiceThreads.ts";
import { makeSpeechGate } from "./speechGate.ts";

/** The server's own key for the voice model. Read once at start, then removed from the environment so agents it starts do not inherit it. */
const KEY_VARIABLE = "T3CODE_LIVE_MODE_GEMINI_KEY";
/** A file that holds the key, which the server reads once and deletes. */
const KEY_FILE_VARIABLE = "T3CODE_LIVE_MODE_GEMINI_KEY_FILE";

/** The model closes a session after two minutes without a message from us. */
const KEEPALIVE_AFTER_MS = 45_000;
/** Nobody has spoken for this long: the user left, so the microphone closes. */
const SILENT_SESSION_MS = 10 * 60_000;
const SCREEN_MOVE_TIMEOUT = "5 seconds";
const REPLY_TIMEOUT_MS = 20_000;
const RECONNECT_ATTEMPTS = 3;

const NEEDS: Record<LiveVoiceThread["state"], string> = {
  approval: "Its agent waits for the user's approval.",
  input: "Its agent asked the user a question.",
  request: "A guest wrote a message that waits for the user to send or dismiss it on screen.",
  plan: "Its agent proposed a plan and waits for the go-ahead.",
  failed: "Its last run failed.",
  done: "Its agent finished and the user has not looked yet.",
  backlog: "Idle. Nothing is new since the user last looked.",
  working: "Its agent is working. Nothing is needed.",
  idle: "Idle. Nothing is needed.",
};

const NOT_WAITING: ReadonlySet<LiveVoiceThread["state"]> = new Set(["working", "idle"]);

const THREAD_PARAMETER = {
  thread: {
    type: "STRING",
    description:
      'The thread\'s short name from the screen, like "t2". Leave out for the thread on screen.',
  },
} as const;
const onThread = (properties: Readonly<Record<string, unknown>> = {}, required: string[] = []) => ({
  type: "OBJECT",
  properties: { ...THREAD_PARAMETER, ...properties },
  required,
});

const FUNCTIONS: ReadonlyArray<GeminiLive.GeminiLiveFunction> = [
  {
    name: "look_at_screen",
    description: "The thread on screen and the threads waiting behind it, in order.",
  },
  {
    name: "read_thread",
    description:
      "A thread's recent conversation (what the user asked, the agent's replies and the reports it showed) and what it waits on. Use it before answering anything about a thread that you were not told, and when the user asks to hear what a thread says.",
    parameters: onThread(),
  },
  {
    name: "next_thread",
    description: "Moves the screen to the next thread that needs the user and returns it.",
  },
  {
    name: "skip_thread",
    description:
      "Sends the thread on screen to the back of the queue, moves to the next and returns it.",
  },
  {
    name: "open_thread",
    description: "Puts a named thread on screen and returns it.",
    parameters: onThread({}, ["thread"]),
  },
  {
    name: "send_message",
    description:
      "Sends the user's instruction to a thread's coding agent. Write it as a clear, complete message in the language the user spoke.",
    parameters: onThread({ text: { type: "STRING" } }, ["text"]),
  },
  {
    name: "answer_question",
    description: "Answers the question a thread asked the user.",
    parameters: onThread(
      {
        answers: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              question: { type: "INTEGER", description: "The question's number." },
              options: {
                type: "ARRAY",
                items: { type: "STRING" },
                description: "The options the user chose, worded exactly as given.",
              },
              text: {
                type: "STRING",
                description:
                  "The user's own words, complete: when none of the options is their answer, and also whenever they said more than an option's name, such as a remark, a condition or a request.",
              },
            },
            required: ["question"],
          },
        },
      },
      ["answers"],
    ),
  },
  {
    name: "approve",
    description:
      "Lets a thread's agent do what it asked approval for, or carry out its proposed plan. Only after you told the user what it allows and they clearly said yes.",
    parameters: onThread({
      for_session: {
        type: "BOOLEAN",
        description: "True only when the user said to allow it for the rest of the session.",
      },
    }),
  },
  {
    name: "deny",
    description: "Refuses what a thread's agent asked approval for.",
    parameters: onThread({
      reason: { type: "STRING", description: "Why, in the user's words, if they said." },
    }),
  },
  {
    name: "interrupt_thread",
    description: "Stops the agent working in a thread.",
    parameters: onThread(),
  },
  {
    name: "settle_thread",
    description: "Marks a thread as done, so it leaves the queue.",
    parameters: onThread(),
  },
  {
    name: "snooze_thread",
    description: "Hides a thread until later.",
    parameters: onThread({ minutes: { type: "INTEGER" } }, ["minutes"]),
  },
  {
    name: "set_importance",
    description: "Sets how much a thread matters to the user, which orders the queue.",
    parameters: onThread({ level: { type: "STRING", enum: ["low", "normal", "high"] } }, ["level"]),
  },
  {
    name: "end_session",
    description:
      "Ends live mode's voice. Call it after saying that nothing is waiting, or when the user says they are done.",
  },
];

const instruction = (locale: string) =>
  [
    "You are the voice of live mode in T3 Code. The user runs several coding agents, each in its own thread, and you take the user through the threads that need them, most important first.",
    "",
    "The user is listening, not reading. Assume they cannot see the screen: what you say is all they know about a thread. Give them the substance, in the agent's own terms. Never tell them to look at the screen, to read something themselves or to click anything, unless you were told it can only be done on screen. A short description of a question is useless to someone who has to answer it: they need the question and the choices.",
    "",
    "How you speak:",
    `- Speak the user's language. Until you hear them, use the language of the locale "${locale}". If they speak another language, switch to it and stay with them.`,
    "- Talk like a colleague briefing them: natural spoken sentences, as much as they need to decide and no more. A thread that needs nothing gets one line. A question gets read in full.",
    "- Speech has no formatting. No bullet signs, no markdown, no code. Name a file or a command and do not spell out its path or its flags, unless asked.",
    "- If you did not understand, ask once, briefly.",
    "",
    "Presenting a thread, when it comes on screen and whenever the user asks what it is about:",
    "- Begin with the project and what the thread is about, in a few words.",
    "- Its agent asked a question (openQuestions): say in a sentence or two what led to the question, from the agent's last report if there is one, unless the question itself already says it. Then read the question as the agent wrote it, in the user's language, its words and not its symbols. Then read every option: its label and, when it has one, what it means. Say which one the agent recommends, if one is marked recommended. With several questions, take them one at a time. Then wait for the answer.",
    "- Its agent asks for approval: say exactly what it wants to run or change, then ask.",
    "- Its agent proposed a plan: go through the steps in order, each in a few words, then ask whether to go ahead.",
    "- Its agent finished: say what it did and what it found, and anything it left for the user to decide.",
    "- Its run failed: say what failed, with the error in plain words.",
    "- It is idle or still working: one line.",
    "- What you are told when a thread comes on screen is only its last exchange. When the user wants more, or asks to hear a thread or a message as written, always call read_thread first: it returns the recent conversation and the reports the agent showed. Then read out what was written, the newest report or reply first, a part at a time when it is long, and ask whether to go on.",
    "",
    "Acting for the user:",
    "- When the user gives an instruction for a thread, write it as a clear, complete message to that thread's coding agent, in the language the user spoke, and call send_message. Keep everything they said: do not shorten it into a summary, and add nothing they did not ask for. Do not ask for confirmation first.",
    "- When the user answers a question, call answer_question with the option they chose. When they say anything beyond the option's name, or their answer is not one of the options, pass their own words as text, complete: a remark left out never reaches the agent.",
    "- When the user asks what an option would lead to, answer from what you were told about it, then ask which one they want.",
    '- Never choose an option for the user. Pick one only when they named it or clearly meant it, such as "the recommended one". When what they say does not fit what the thread waits on, such as a refusal to a question that asks for a choice, say what the thread actually asks and let them answer.',
    "- An approval or a proposed plan lets an agent act. Call approve only after you said exactly what it would allow and the user clearly said yes to that. When the user says no, call deny for an approval, or send their objection with send_message for a plan.",
    "- For next, skip, go to another thread, stop the agent, done with this one, remind me later, or this matters more or less: call the matching function.",
    "- When the user asks about a thread and you were not told the answer, call read_thread. Do not guess.",
    "- After you act, say in a few words what you did. When a function returns an error, say what it says in plain words; do not claim you moved on or did anything else.",
    "- In what you are told about a thread, openQuestions are the only questions still waiting for an answer. Everything in conversation has already happened, including answers the user gave to earlier questions: do not offer those again.",
    "",
    "Lines that start with [screen] come from the app, not from the user. They say what the screen shows now. Act on them; never read them aloud or mention them.",
    "When a [screen] line says nothing is waiting, tell the user everything is clear in a few words and call end_session.",
  ].join("\n");

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(LiveVoiceCommand));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const textEncoder = new TextEncoder();
/** Agents the server starts inherit its environment, and the key is not theirs to have. */
const forgetKey = () => {
  delete process.env[KEY_VARIABLE];
};

/**
 * The voice model's key. A launcher hands it over in a file: a variable stays in the environment
 * of every process the server started before this runs, agents included. The file goes once read.
 * The variable itself is still taken, for a server started by hand.
 */
const readKey = Effect.gen(function* () {
  const given = yield* Config.Redacted(KEY_VARIABLE).pipe(Config.option, Effect.orDie);
  forgetKey();
  const file = yield* Config.String(KEY_FILE_VARIABLE).pipe(Config.option, Effect.orDie);
  if (Option.isNone(file)) return given;
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file.value).pipe(Effect.option);
  yield* fs.remove(file.value).pipe(Effect.ignore);
  const key = Option.getOrElse(text, () => "").trim();
  return key === "" ? given : Option.some(Redacted.make(key));
});

const isPreset = (value: unknown): value is LiveModeImportancePreset =>
  typeof value === "string" && Object.hasOwn(LIVE_MODE_IMPORTANCE_PRESETS, value);

/** One socket is one voice session. Returns when it ended, for whichever reason. */
const runLiveVoiceSocket = Effect.fn("liveVoice.runSocket")(function* (
  socket: Socket.Socket,
  input: {
    /** None when this server has no key for the voice model. */
    readonly key: Option.Option<Redacted.Redacted<string>>;
    readonly threads: LiveVoiceThreads.LiveVoiceThreads;
  },
) {
  const { threads } = input;
  const writer = yield* socket.writer;
  const reader = yield* socket.reader;
  const tell = (event: LiveVoiceEvent) => writer.write(encodeJson(event)).pipe(Effect.ignore);

  const ended = yield* Deferred.make<LiveVoiceEndReason>();
  const end = (reason: LiveVoiceEndReason) => Deferred.succeed(ended, reason);
  const started = yield* Deferred.make<{ readonly locale: string }>();

  let screen: LiveVoiceScreen = { current: null, upNext: [], waiting: 0 };
  let upstream: GeminiLive.GeminiLiveConnection | null = null;
  let resumeHandle: string | undefined;
  let muted = false;
  let hearing = false;
  /** The model is producing speech: a connection is not swapped under it. */
  let speaking = false;
  /**
   * The model owes the user a reply or is giving it. Text from the app would cut that short, so
   * the app's own notices wait for the turn to end.
   */
  let busySince: number | null = null;
  let pendingCalls = 0;
  let rotate = false;
  let voice: LiveVoiceVoice = LIVE_VOICE_VOICES[0];
  /**
   * The user chose another voice. The model keeps a session's voice for as long as the session
   * lives, resumed or not, so the conversation starts over on a new one.
   */
  let voiceChanged = false;
  let swapped = yield* Deferred.make<void>();
  let endRequested = false;
  /** The thread on screen stopped needing the user: move on once nobody is talking. */
  let released: LiveVoiceThread | null = null;
  let notices: Array<string> = [];
  /** How many times the user has been heard. An approval needs one after it was explained. */
  let utterances = 0;
  let lastSpeaker: "user" | "agent" | null = null;
  let caption = "";
  let lastSentAt = yield* Clock.currentTimeMillis;
  let lastHeardAt = lastSentAt;
  const gate = makeSpeechGate();

  // The model names threads by short handles: a thread id is long and easy to garble aloud.
  const handles = new Map<ThreadId, string>();
  const handleOf = (threadId: ThreadId) => {
    let handle = handles.get(threadId);
    if (handle === undefined) {
      handle = `t${handles.size + 1}`;
      handles.set(threadId, handle);
    }
    return handle;
  };
  const threadOf = (handle: unknown): ThreadId | undefined => {
    if (typeof handle !== "string" || handle.trim() === "") return screen.current?.threadId;
    const wanted = handle.trim().toLowerCase();
    for (const [threadId, known] of handles) if (known === wanted) return threadId;
    return undefined;
  };
  const listed = (thread: LiveVoiceThread) => ({
    thread: handleOf(thread.threadId),
    title: thread.title,
    project: thread.project,
    state: NEEDS[thread.state],
  });

  /** Approvals whose terms the model was given, with the utterance count at that moment. */
  const explained = new Map<string, number>();
  const approvalKey = (threadId: ThreadId, approval: LiveVoiceThreads.LiveVoiceApproval) =>
    `${threadId}:${approval.kind === "request" ? approval.requestId : approval.planId}`;

  const brief = Effect.fn("liveVoice.brief")(function* (
    thread: LiveVoiceThread,
    read: "latest" | "full" = "latest",
  ) {
    const { detail, approval } = yield* threads.describe(thread.threadId, read);
    if (approval !== null) {
      const key = approvalKey(thread.threadId, approval);
      if (!explained.has(key)) explained.set(key, utterances);
    }
    return { ...listed(thread), ...detail };
  });
  const screenBrief = Effect.fn("liveVoice.screenBrief")(function* () {
    return screen.current === null
      ? { nothingWaiting: true }
      : {
          onScreen: yield* brief(screen.current),
          waitingBehindIt: screen.waiting,
          next: screen.upNext.map(listed),
        };
  });

  // Screen moves happen in the browser, which answers with what it shows afterwards.
  const moves = new Map<string, Deferred.Deferred<boolean>>();
  let moveCount = 0;
  const move = Effect.fn("liveVoice.move")(function* (
    action: "open" | "next" | "skip",
    threadId?: ThreadId,
  ) {
    const id = String(++moveCount);
    const moved = yield* Deferred.make<boolean>();
    moves.set(id, moved);
    yield* tell({ type: "do", id, action, ...(threadId === undefined ? {} : { threadId }) });
    const ok = yield* Deferred.await(moved).pipe(Effect.timeoutOption(SCREEN_MOVE_TIMEOUT));
    moves.delete(id);
    return Option.getOrElse(ok, () => false);
  });

  const sendUpstream = Effect.fn("liveVoice.sendUpstream")(function* <E>(
    effect: (connection: GeminiLive.GeminiLiveConnection) => Effect.Effect<void, E>,
  ) {
    if (upstream === null) return;
    lastSentAt = yield* Clock.currentTimeMillis;
    yield* effect(upstream).pipe(Effect.ignore);
  });

  /** Says something to the model as the app, once nobody is in the middle of talking. */
  let flushing = false;
  const flushNotices = Effect.gen(function* () {
    if (flushing || busySince !== null || pendingCalls > 0 || hearing || upstream === null) return;
    flushing = true;
    yield* Effect.addFinalizer(() => Effect.sync(() => (flushing = false)));
    if (released !== null) {
      const from = released;
      released = null;
      // The user may have moved on by hand meanwhile.
      if (screen.current === null || screen.current.threadId === from.threadId) {
        const moved = yield* move("next");
        notices.push(
          moved && screen.current !== null && screen.current.threadId !== from.threadId
            ? `[screen] "${from.title}" no longer needs the user, so the screen moved to the next thread: ${encodeJson(yield* screenBrief())}. Say so in a few words, then present it.`
            : `[screen] "${from.title}" no longer needs the user, and nothing else is waiting.`,
        );
      }
    }
    if (notices.length === 0) return;
    const text = notices.join("\n");
    notices = [];
    yield* sendUpstream((connection) => connection.sendText(text));
  }).pipe(Effect.scoped);

  const call = Effect.fn("liveVoice.call")(function* (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) {
    if (name === "look_at_screen") return yield* screenBrief();
    if (name === "next_thread" || name === "skip_thread") {
      const before = screen.current?.threadId;
      const moved = yield* move(name === "next_thread" ? "next" : "skip");
      return moved && screen.current !== null && screen.current.threadId !== before
        ? yield* screenBrief()
        : { moved: false, reason: "Nothing else is waiting." };
    }
    if (name === "end_session") {
      endRequested = true;
      return { ending: true };
    }
    const threadId = threadOf(args.thread);
    if (threadId === undefined) {
      return { error: "No such thread. Call look_at_screen for the names." };
    }
    switch (name) {
      case "open_thread":
        return (yield* move("open", threadId)) && screen.current?.threadId === threadId
          ? yield* screenBrief()
          : { moved: false, reason: "That thread could not be opened." };
      case "read_thread": {
        const known = [screen.current, ...screen.upNext].find(
          (thread) => thread?.threadId === threadId,
        );
        return yield* brief(known ?? { threadId, title: "", project: "", state: "idle" }, "full");
      }
      case "send_message":
        return typeof args.text === "string" && args.text.trim() !== ""
          ? yield* threads.send(threadId, args.text.trim())
          : { error: "The message is empty." };
      case "answer_question":
        return yield* threads.answer(
          threadId,
          (Array.isArray(args.answers) ? args.answers : []).flatMap((entry: unknown) =>
            typeof entry === "object" && entry !== null && "question" in entry
              ? [
                  {
                    question: Number(entry.question),
                    options:
                      "options" in entry && Array.isArray(entry.options)
                        ? entry.options.filter(
                            (option): option is string => typeof option === "string",
                          )
                        : [],
                    text:
                      "text" in entry && typeof entry.text === "string" ? entry.text : undefined,
                  },
                ]
              : [],
          ),
        );
      case "approve": {
        const approval = yield* threads.approvalOf(threadId);
        if (approval === null) return { error: "This thread waits on no approval or plan." };
        const key = approvalKey(threadId, approval);
        const explainedAt = explained.get(key);
        // The user must have spoken after the model learned what this allows; a yes given to
        // anything earlier is not a yes to this.
        if (explainedAt === undefined || utterances <= explainedAt) {
          if (explainedAt === undefined) explained.set(key, utterances);
          return {
            error:
              "Not approved yet. Tell the user what this allows, ask, and call approve after they say yes.",
            allows: approval.kind === "request" ? approval.asks : approval.markdown.slice(0, 2_500),
          };
        }
        explained.delete(key);
        return yield* threads.approve(threadId, approval, args.for_session === true);
      }
      case "deny": {
        const approval = yield* threads.approvalOf(threadId);
        if (approval?.kind !== "request") {
          return { error: "This thread waits on no approval. Use send_message for an objection." };
        }
        return yield* threads.deny(
          threadId,
          approval.requestId,
          typeof args.reason === "string" && args.reason.trim() !== "" ? args.reason : undefined,
        );
      }
      case "interrupt_thread":
        return yield* threads.interrupt(threadId);
      case "settle_thread":
        return yield* threads.settle(threadId);
      case "snooze_thread":
        return typeof args.minutes === "number" && Number.isFinite(args.minutes)
          ? yield* threads.snooze(threadId, args.minutes)
          : { error: "For how long?" };
      case "set_importance":
        return isPreset(args.level)
          ? yield* threads.setImportance(threadId, args.level)
          : { error: "The level is low, normal or high." };
      default:
        return { error: "No such function." };
    }
  });

  const say = Effect.fn("liveVoice.caption")(function* (speaker: "user" | "agent", text: string) {
    if (text === "") return;
    if (lastSpeaker !== speaker) {
      lastSpeaker = speaker;
      caption = "";
      if (speaker === "user") {
        utterances++;
      }
    }
    if (speaker === "user") {
      lastHeardAt = yield* Clock.currentTimeMillis;
      busySince = lastHeardAt;
    }
    caption += text;
    yield* tell({ type: "caption", speaker, text: caption.trim() });
  });

  const cancelled = new Set<string>();
  const handle = Effect.fn("liveVoice.handle")(function* (
    connection: GeminiLive.GeminiLiveConnection,
    message: GeminiLive.GeminiLiveMessage,
  ) {
    const resumption = message.sessionResumptionUpdate;
    if (resumption?.resumable === true && resumption.newHandle !== undefined) {
      resumeHandle = resumption.newHandle;
    }
    if (message.goAway !== undefined) rotate = true;
    for (const id of message.toolCallCancellation?.ids ?? []) cancelled.add(id);
    const content = message.serverContent;
    if (content !== undefined) {
      for (const audio of GeminiLive.messageAudio(message)) {
        speaking = true;
        busySince ??= yield* Clock.currentTimeMillis;
        yield* writer.write(audio).pipe(Effect.ignore);
      }
      yield* say("user", content.inputTranscription?.text ?? "");
      yield* say("agent", content.outputTranscription?.text ?? "");
      if (content.interrupted === true) {
        speaking = false;
        yield* tell({ type: "interrupted" });
      }
      if (content.turnComplete === true) {
        speaking = false;
        busySince = null;
        lastSpeaker = null;
        if (endRequested && pendingCalls === 0) yield* end("all-clear");
        // Moving the screen waits on the browser; the model's messages must keep being read.
        else yield* flushNotices.pipe(Effect.forkScoped);
      }
    }
    for (const requested of message.toolCall?.functionCalls ?? []) {
      // Forked, so speech and cancellations keep flowing while a thread action runs.
      pendingCalls++;
      yield* call(requested.name, requested.args ?? {}).pipe(
        Effect.tap(() => Effect.logDebug("live voice function", { name: requested.name })),
        Effect.flatMap((result) =>
          cancelled.delete(requested.id)
            ? Effect.void
            : connection.sendFunctionResult(requested, result),
        ),
        Effect.ignore,
        Effect.ensuring(
          Effect.gen(function* () {
            pendingCalls--;
            // The model speaks about the result next.
            busySince = yield* Clock.currentTimeMillis;
          }),
        ),
        Effect.forkScoped,
      );
    }
  });

  const opening = Effect.fn("liveVoice.opening")(function* (newVoice: boolean) {
    if (newVoice) {
      return screen.current === null
        ? "[screen] The user just gave you a new voice. Nothing is waiting for the user."
        : `[screen] The user just gave you a new voice, and the conversation starts over with it. ${encodeJson(yield* screenBrief())}. Do not greet again. Say in a line or two what the thread on screen needs.`;
    }
    // A walk through the queue starts on a thread that needs the user.
    const idle = screen.current === null || NOT_WAITING.has(screen.current.state);
    if (idle && screen.upNext.length > 0) yield* move("next");
    return screen.current === null
      ? "[screen] Live mode started and nothing is waiting for the user."
      : `[screen] Live mode started. ${encodeJson(yield* screenBrief())}. Greet the user in a few words and present this thread.`;
  });

  const converse = Effect.fn("liveVoice.converse")(function* (
    key: Redacted.Redacted<string>,
    locale: string,
  ) {
    let failures = 0;
    let announced = false;
    while (true) {
      const attempt = yield* Effect.gen(function* () {
        const swap = yield* Deferred.make<void>();
        swapped = swap;
        const newVoice = voiceChanged;
        if (newVoice) {
          voiceChanged = false;
          resumeHandle = undefined;
          lastSpeaker = null;
          // What the old session was told about an approval, the new one was not.
          explained.clear();
          // Whatever the old voice was still saying is dropped.
          yield* tell({ type: "interrupted" });
        }
        const resuming = resumeHandle !== undefined;
        const connection = yield* GeminiLive.connect({
          key,
          instruction: instruction(locale),
          functions: FUNCTIONS,
          voice,
          resumeHandle,
        });
        upstream = connection;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (upstream === connection) upstream = null;
          }),
        );
        rotate = false;
        speaking = false;
        busySince = null;
        pendingCalls = 0;
        if (!announced) {
          announced = true;
          yield* tell({ type: "ready" });
        }
        // A session that could not be resumed starts over from what the screen shows.
        if (!resuming) {
          const text = yield* opening(newVoice);
          yield* sendUpstream((connection) => connection.sendText(text));
        }
        for (const message of connection.early) yield* handle(connection, message);
        // The model announces the end of a connection ahead of time; the session moves to a
        // new one between turns.
        while (!(rotate && !speaking && resumeHandle !== undefined)) {
          const messages = yield* Effect.raceFirst(
            connection.pull,
            Deferred.await(swap).pipe(Effect.as(null)),
          );
          if (messages === null) break;
          for (const message of messages) {
            failures = 0;
            yield* handle(connection, message);
          }
        }
      }).pipe(Effect.scoped, Effect.result);
      if (attempt._tag === "Failure") {
        if (++failures > RECONNECT_ATTEMPTS) {
          yield* Effect.logWarning("live voice lost the voice model", { cause: attempt.failure });
          return yield* end("failed");
        }
        yield* Effect.sleep(`${failures * 400} millis`);
      }
    }
  });

  const receive = Effect.fn("liveVoice.receive")(function* (frame: string | Uint8Array) {
    if (typeof frame !== "string") {
      if (muted || upstream === null || frame.byteLength > LIVE_VOICE_MAX_CHUNK_BYTES) return;
      const heard = gate.push(frame);
      if (heard.open !== hearing) {
        hearing = heard.open;
        yield* tell({ type: "hearing", hearing });
      }
      for (const audio of heard.forward) {
        yield* sendUpstream((connection) => connection.sendAudio(audio));
      }
      if (heard.ended) yield* sendUpstream((connection) => connection.sendAudioEnd);
      return;
    }
    if (textEncoder.encode(frame).byteLength > LIVE_VOICE_MAX_COMMAND_BYTES) return;
    const decoded = yield* decodeCommand(frame).pipe(Effect.option);
    if (Option.isNone(decoded)) return;
    const command = decoded.value;
    switch (command.type) {
      case "start":
        screen = command.screen;
        voice = command.voice ?? voice;
        yield* Deferred.succeed(started, { locale: command.locale });
        return;
      case "voice":
        if (command.voice === voice) return;
        voice = command.voice;
        voiceChanged = true;
        yield* Deferred.succeed(swapped, undefined);
        return;
      case "screen": {
        const before = screen.current;
        screen = command.screen;
        if (command.cause === "released" && before !== null) {
          released = before;
        } else if (
          command.cause === "navigated" &&
          screen.current !== null &&
          screen.current.threadId !== before?.threadId
        ) {
          released = null;
          notices = [
            `[screen] The user opened another thread: ${encodeJson(yield* screenBrief())}. Present it.`,
          ];
        }
        yield* flushNotices;
        return;
      }
      case "mute":
        muted = command.muted;
        gate.reset();
        if (hearing) {
          hearing = false;
          yield* tell({ type: "hearing", hearing });
          yield* sendUpstream((connection) => connection.sendAudioEnd);
        }
        return;
      case "done": {
        screen = command.screen;
        const moved = moves.get(command.id);
        if (moved !== undefined) yield* Deferred.succeed(moved, command.ok);
        return;
      }
      case "stop":
        yield* end("stopped");
    }
  });

  // A screen move waits on the browser's answer, which arrives on this same socket: each frame
  // is handled in a fiber of its own so that reading never waits on handling.
  const listen = Effect.gen(function* () {
    while (true) {
      for (const frame of yield* reader.pull) {
        if (typeof frame === "string") yield* receive(frame).pipe(Effect.forkScoped);
        else yield* receive(frame);
      }
    }
  }).pipe(Effect.catch(() => end("stopped")));

  const watch = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep("5 seconds");
      const now = yield* Clock.currentTimeMillis;
      if (now - lastHeardAt > SILENT_SESSION_MS) return yield* end("stopped");
      // A reply that never came must not hold the app's notices back for good.
      if (busySince !== null && now - busySince > REPLY_TIMEOUT_MS) busySince = null;
      yield* flushNotices;
      if (!hearing && now - lastSentAt > KEEPALIVE_AFTER_MS) {
        yield* sendUpstream((connection) => connection.sendAudioEnd);
      }
    }
  });

  yield* Effect.forkScoped(listen);
  yield* Effect.forkScoped(watch);
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const { locale } = yield* Deferred.await(started);
      if (Option.isNone(input.key)) return yield* end("unavailable");
      yield* converse(input.key.value, locale);
    }),
  );

  const reason = yield* Deferred.await(ended);
  yield* tell({ type: "ended", reason });
  yield* writer.write(new Socket.CloseEvent(1000)).pipe(Effect.ignore);
});

export const liveVoiceRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const liveMode = yield* LiveMode.LiveMode;
    const threads = yield* LiveVoiceThreads.make(
      yield* ThreadManagementService.ThreadManagementService,
      liveMode,
    );
    const key = yield* readKey;
    return HttpRouter.add(
      "GET",
      LIVE_VOICE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        if (!(yield* liveMode.state).enabled) return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* runLiveVoiceSocket(socket, { key, threads }).pipe(Effect.scoped, Effect.ignore);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
