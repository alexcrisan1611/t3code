// Live mode's voice on this device: the microphone goes up to the T3 server, the agent's speech
// comes back and is played, and the screen is kept in step with what the agent says.
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { liveQueueAfter } from "@t3tools/client-runtime/state/live-queue";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { getEnvironmentSpeechStreamUrl } from "@t3tools/client-runtime/voice-input";
import {
  LIVE_VOICE_PATH,
  type LiveVoiceCommand,
  LiveVoiceEvent,
  type LiveVoiceScreen,
  type LiveVoiceThread,
  type LiveVoiceVoice,
} from "@t3tools/contracts";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { getLocale, getMessages, type M, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import workletUrl from "../speech/pcmWorklet.ts?worker&url";
import { requestMicrophone } from "../speech/requestMicrophone";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { readProject, readThreadShell } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readPreparedConnection } from "../state/session";
import {
  liveModeCurrentKey,
  liveModeGoToTop,
  liveModeNext,
  liveModeOpen,
  liveModeSkip,
  registerLiveModeMuteHandler,
  setLiveModeActive,
} from "./liveModeActions";
import { readLiveQueue } from "./liveModeState";
import { useLiveModeStore } from "./liveModeStore";
import { createLiveVoicePlayer } from "./liveVoicePlayer";
import { useLiveVoiceStore } from "./liveVoiceStore";

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(LiveVoiceEvent));
/** How long a move the agent asked for may take to show on screen. */
const MOVE_TIMEOUT_MS = 1_500;

/** An error toast from outside React, in the language on screen. */
function warn(title: Parameters<M>[0], description?: Parameters<M>[0]): void {
  void getMessages().then((m) =>
    toastManager.add({
      type: "error",
      title: m(title),
      ...(description === undefined ? {} : { description: m(description) }),
    }),
  );
}

interface Session {
  readonly abort: AbortController;
  readonly player: ReturnType<typeof createLiveVoicePlayer>;
  socket: WebSocket | null;
  stream: MediaStream | null;
  capture: AudioContext | null;
  worklet: AudioWorkletNode | null;
  /** The server has its session with the voice model. */
  ready: boolean;
  hearing: boolean;
  speaking: boolean;
  /** How loud the microphone was in its latest piece of audio, and when that was. */
  microphone: { loudness: number; at: number };
  /** The agent is moving the screen, so the move is not also reported as the user's. */
  moving: boolean;
  reportedKey: string | null;
}

let session: Session | null = null;

function describe(
  thread: EnvironmentThreadShell,
  state: LiveVoiceThread["state"],
): LiveVoiceThread {
  const project = readProject(scopeProjectRef(thread.environmentId, thread.projectId));
  return {
    threadId: thread.id,
    title: thread.title.slice(0, 300),
    project: (project?.title ?? "").slice(0, 300),
    state,
  };
}

function readScreen(): LiveVoiceScreen {
  const queue = readLiveQueue() ?? [];
  const currentKey = liveModeCurrentKey();
  const entry = queue.find((candidate) => candidate.key === currentKey);
  const ref = currentKey === null ? null : parseScopedThreadKey(currentKey);
  // The voice walks the primary environment; a thread of another one is not its to talk about.
  const shell =
    entry?.thread ??
    (ref !== null && ref.environmentId === appAtomRegistry.get(primaryEnvironmentIdAtom)
      ? readThreadShell(ref)
      : null);
  const after = liveQueueAfter(queue, currentKey);
  return {
    current:
      shell === null
        ? null
        : describe(shell, entry?.reason ?? (isThreadWorking(shell) ? "working" : "idle")),
    upNext: after.slice(0, 12).map((next) => describe(next.thread, next.reason)),
    waiting: after.length,
  };
}

function send(current: Session, command: LiveVoiceCommand): void {
  if (current.socket?.readyState === WebSocket.OPEN) current.socket.send(JSON.stringify(command));
}

function publishPhase(current: Session): void {
  if (session !== current) return;
  useLiveVoiceStore.getState().set({
    phase: !current.ready
      ? "connecting"
      : current.speaking
        ? "speaking"
        : current.hearing
          ? "hearing"
          : "listening",
  });
}

function close(current: Session): void {
  if (session !== current) return;
  session = null;
  useLiveVoiceStore.getState().set({ phase: null, muted: false, caption: null });
  current.abort.abort();
  current.socket?.close();
  current.worklet?.disconnect();
  current.worklet?.port.close();
  current.stream?.getTracks().forEach((track) => track.stop());
  void current.capture?.close();
  current.player.close();
}

/** Moves the screen as the agent asked, then tells it what the screen shows. */
function move(current: Session, event: Extract<LiveVoiceEvent, { type: "do" }>): void {
  const before = liveModeCurrentKey();
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const target =
    event.action === "open" && event.threadId !== undefined && environmentId !== null
      ? scopeThreadRef(environmentId, event.threadId)
      : null;
  const targetKey = target === null ? null : scopedThreadKey(target);
  if (target === null && liveQueueAfter(readLiveQueue() ?? [], before).length === 0) {
    send(current, { type: "done", id: event.id, ok: false, screen: readScreen() });
    return;
  }
  current.moving = true;
  if (event.action === "next") liveModeNext();
  else if (event.action === "skip") liveModeSkip();
  else if (target !== null) liveModeOpen(target);
  const deadline = performance.now() + MOVE_TIMEOUT_MS;
  const settle = () => {
    if (session !== current) return;
    const key = liveModeCurrentKey();
    const arrived = targetKey === null ? key !== before : key === targetKey;
    if (!arrived && performance.now() < deadline) {
      setTimeout(settle, 50);
      return;
    }
    current.moving = false;
    current.reportedKey = key;
    send(current, { type: "done", id: event.id, ok: arrived, screen: readScreen() });
  };
  settle();
}

function receive(current: Session, event: LiveVoiceEvent): void {
  switch (event.type) {
    case "ready":
      current.ready = true;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      current.worklet?.port.postMessage("start");
      publishPhase(current);
      return;
    case "hearing":
      current.hearing = event.hearing;
      publishPhase(current);
      return;
    case "interrupted":
      current.player.flush();
      return;
    case "caption":
      useLiveVoiceStore.getState().set({ caption: { speaker: event.speaker, text: event.text } });
      return;
    case "do":
      move(current, event);
      return;
    case "ended":
      if (event.reason === "unavailable") {
        warn(
          msg("Voice is not set up on this server."),
          msg("Start the server with a Gemini API key to talk through the queue."),
        );
      } else if (event.reason === "failed") {
        warn(msg("Voice lost its connection and stopped."));
      }
      // The agent's last words are still playing when it says it is done.
      void (event.reason === "all-clear" ? current.player.drained() : Promise.resolve()).then(() =>
        close(current),
      );
  }
}

/** Turns the voice on, asking first on a device that has not agreed to what it sends. */
export async function startLiveVoice(): Promise<void> {
  if (session !== null) return;
  const store = useLiveVoiceStore.getState();
  if (!store.consented) {
    store.set({ askingConsent: true });
    return;
  }
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const prepared = environmentId === null ? null : readPreparedConnection(environmentId);
  if (prepared === null) return;
  // The walk starts with the open thread when it waits on the user, else at the top of the
  // queue, as starting live mode does.
  if (!useLiveModeStore.getState().active) setLiveModeActive(true);
  else {
    const key = liveModeCurrentKey();
    if (!(readLiveQueue() ?? []).some((entry) => entry.key === key)) liveModeGoToTop();
  }

  const current: Session = {
    abort: new AbortController(),
    player: createLiveVoicePlayer((playing) => {
      current.speaking = playing;
      publishPhase(current);
    }),
    socket: null,
    stream: null,
    capture: null,
    worklet: null,
    ready: false,
    hearing: false,
    speaking: false,
    microphone: { loudness: 0, at: 0 },
    moving: false,
    reportedKey: liveModeCurrentKey(),
  };
  session = current;
  store.set({ phase: "connecting", muted: false, caption: null });
  const { signal } = current.abort;
  try {
    // Started inside the click, which is what lets a browser play sound.
    void current.player.resume();
    current.stream = await requestMicrophone(await chooseRecordingMicrophone(), signal);
    signal.throwIfAborted();
    const capture = new AudioContext();
    current.capture = capture;
    await capture.audioWorklet.addModule(workletUrl);
    const worklet = new AudioWorkletNode(capture, "t3-pcm-capture", { channelCount: 1 });
    current.worklet = worklet;
    worklet.port.onmessage = ({ data }: MessageEvent<Float32Array | number | "stopped">) => {
      if (!(data instanceof Float32Array) || !current.ready) return;
      if (useLiveVoiceStore.getState().muted) return;
      let sum = 0;
      for (const sample of data) sum += sample * sample;
      current.microphone = {
        loudness: Math.sqrt(sum / Math.max(1, data.length)),
        at: performance.now(),
      };
      if (current.socket?.readyState === WebSocket.OPEN) {
        current.socket.send(encodeSpeechPcm16(data));
      }
    };
    capture.createMediaStreamSource(current.stream).connect(worklet);
    // The processor emits silence, which keeps the graph running without playing the microphone.
    worklet.connect(capture.destination);
    await capture.resume();
    const url = await runEnvironmentSpeech(
      getEnvironmentSpeechStreamUrl(prepared, LIVE_VOICE_PATH),
      { signal },
    );
    signal.throwIfAborted();
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    current.socket = socket;
    socket.addEventListener("open", () => {
      current.reportedKey = liveModeCurrentKey();
      send(current, {
        type: "start",
        screen: readScreen(),
        locale: getLocale(),
        voice: useLiveVoiceStore.getState().voice,
      });
    });
    socket.addEventListener("message", ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (session !== current) return;
      if (typeof data !== "string") {
        current.player.enqueue(data);
        return;
      }
      const event = decodeEvent(data);
      if (Option.isSome(event)) receive(current, event.value);
    });
    socket.addEventListener("close", () => {
      if (session !== current) return;
      // A close the server announced has already been handled by its `ended` event.
      void current.player.drained().then(() => close(current));
    });
  } catch {
    if (session !== current) return;
    close(current);
    warn(msg("Couldn't start voice. Check the microphone."));
  }
}

export function stopLiveVoice(): void {
  if (session === null) return;
  send(session, { type: "stop" });
  close(session);
}

export function toggleLiveVoiceMute(): void {
  if (session === null) return;
  const muted = !useLiveVoiceStore.getState().muted;
  useLiveVoiceStore.getState().set({ muted });
  send(session, { type: "mute", muted });
}

/** Gives the agent another voice, now if it is talking and from the next session on. */
export function chooseLiveVoice(voice: LiveVoiceVoice): void {
  const store = useLiveVoiceStore.getState();
  if (store.voice === voice) return;
  store.chooseVoice(voice);
  if (session !== null) {
    store.set({ caption: null });
    send(session, { type: "voice", voice });
  }
}

/** Loudness as the eye expects it: quiet speech already shows, and loud speech still has room. */
const shown = (loudness: number) => Math.min(1, (Math.max(0, loudness - 0.01) / 0.26) ** 0.7);

/** How loud the microphone and the agent's voice are right now, each from 0 to 1. */
export function readLiveVoiceLevels(): { readonly microphone: number; readonly speaker: number } {
  const current = session;
  if (current === null) return { microphone: 0, speaker: 0 };
  // A microphone that stopped sending (muted, closed) is silent, not stuck at its last level.
  const fresh = performance.now() - current.microphone.at < 200;
  return {
    // A microphone is quieter than the agent's voice, which is recorded at full level.
    microphone: fresh ? shown(current.microphone.loudness * 1.8) : 0,
    speaker: shown(current.player.loudness()),
  };
}

/** True while the voice hands threads over by speaking, which replaces the countdown. */
export function liveVoiceOn(): boolean {
  return session !== null;
}

/**
 * Tells the agent what the screen shows now: the user moved, the thread on screen stopped
 * needing them, or the queue behind it changed.
 */
export function reportLiveVoiceScreen(cause: "navigated" | "released" | "queue"): void {
  const current = session;
  if (current === null || !current.ready) return;
  const key = liveModeCurrentKey();
  if (cause === "navigated" && (current.moving || key === current.reportedKey)) return;
  current.reportedKey = key;
  send(current, { type: "screen", screen: readScreen(), cause });
}

registerLiveModeMuteHandler(toggleLiveVoiceMute);

// Leaving live mode ends its voice.
useLiveModeStore.subscribe((state) => {
  if (!state.active) stopLiveVoice();
});
