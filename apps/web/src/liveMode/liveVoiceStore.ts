import { LIVE_VOICE_VOICES, LiveVoiceVoice } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";

const CONSENT_KEY = "t3code:live-voice-consent:v1";
const Consent = Schema.Struct({ agreed: Schema.Boolean });
const VOICE_KEY = "t3code:live-voice-voice:v1";
const ChosenVoice = Schema.Struct({ voice: LiveVoiceVoice });

/** What the voice is doing, or null while it is off. */
export type LiveVoicePhase = "connecting" | "listening" | "hearing" | "speaking";

export interface LiveVoiceCaption {
  readonly speaker: "user" | "agent";
  readonly text: string;
}

interface LiveVoiceStore {
  readonly phase: LiveVoicePhase | null;
  readonly muted: boolean;
  readonly caption: LiveVoiceCaption | null;
  /** The user agreed, on this device, that speech and thread content go to the voice model. */
  readonly consented: boolean;
  /** The notice is on screen, waiting for a yes or a no. */
  readonly askingConsent: boolean;
  /** The voice the agent speaks in, remembered on this device. */
  readonly voice: LiveVoiceVoice;
  readonly chooseVoice: (voice: LiveVoiceVoice) => void;
  readonly set: (
    change: Partial<Pick<LiveVoiceStore, "phase" | "muted" | "caption" | "askingConsent">>,
  ) => void;
  readonly consent: () => void;
}

function readConsent(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return getLocalStorageItem(CONSENT_KEY, Consent)?.agreed ?? false;
  } catch {
    return false;
  }
}

function readVoice(): LiveVoiceVoice {
  if (typeof window === "undefined") return LIVE_VOICE_VOICES[0];
  try {
    return getLocalStorageItem(VOICE_KEY, ChosenVoice)?.voice ?? LIVE_VOICE_VOICES[0];
  } catch {
    return LIVE_VOICE_VOICES[0];
  }
}

export const useLiveVoiceStore = create<LiveVoiceStore>((set) => ({
  phase: null,
  muted: false,
  caption: null,
  consented: readConsent(),
  askingConsent: false,
  voice: readVoice(),
  chooseVoice: (voice) => {
    try {
      setLocalStorageItem(VOICE_KEY, { voice }, ChosenVoice);
    } catch {
      // Chosen for this page; the next reload goes back to the stored voice.
    }
    set({ voice });
  },
  set: (change) => set(change),
  consent: () => {
    try {
      setLocalStorageItem(CONSENT_KEY, { agreed: true }, Consent);
    } catch {
      // Agreed for this page; the next reload asks again.
    }
    set({ consented: true, askingConsent: false });
  },
}));
