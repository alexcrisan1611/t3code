import type { ProviderDriverKind } from "@t3tools/contracts";
import type { CSSProperties } from "react";

import { providerLogoColor } from "../components/chat/ProviderInstanceIcon";
import { readLiveVoiceLevels } from "./liveVoice";
import { type LiveVoicePhase, useLiveVoiceStore } from "./liveVoiceStore";

const EDGES = ["top", "bottom", "start", "end"] as const;

/** How bright the light is before any sound, per state. */
const REST: Record<LiveVoicePhase | "muted", number> = {
  connecting: 0.3,
  listening: 0.46,
  hearing: 0.66,
  speaking: 0.66,
  muted: 0.2,
};

/**
 * Makes the light follow the voice: a little brighter and a little further out while someone
 * talks. The light never leaves the card's edge: its brightness changes, and the soft lights
 * on the edges grow from where they sit (see `--live-voice-swell` in the styles).
 */
function followVoice(node: HTMLDivElement) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;
  let last = performance.now();
  let level = 0;
  let glow = REST.connecting;
  const rest = () => {
    node.style.opacity = "";
    node.style.removeProperty("--live-voice-swell");
  };
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    const elapsed = Math.min(64, now - last);
    last = now;
    const { phase, muted } = useLiveVoiceStore.getState();
    if (reduced.matches || phase === null) {
      rest();
      return;
    }
    const levels = readLiveVoiceLevels();
    const heard =
      muted || phase === "connecting"
        ? 0
        : phase === "speaking"
          ? levels.speaker
          : // While nobody talks the microphone still shows, faintly, that it is open.
            levels.microphone * (phase === "hearing" ? 1 : 0.35);
    // Slow enough to follow a phrase and not each syllable, which would flicker.
    level += (heard - level) * (1 - Math.exp(-elapsed / (heard > level ? 160 : 520)));
    const base = REST[muted ? "muted" : phase];
    glow += (base + (1 - base) * 0.7 * level - glow) * (1 - Math.exp(-elapsed / 200));
    node.style.opacity = glow.toFixed(3);
    node.style.setProperty("--live-voice-swell", level.toFixed(3));
  };
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    rest();
  };
}

function Tone(props: { readonly tone: "listen" | "speak" }) {
  return (
    <div className="live-voice-glow-tone" data-tone={props.tone}>
      <span className="live-voice-glow-shade" />
      {EDGES.map((edge) => (
        <span key={edge} className="live-voice-glow-blob" data-edge={edge} />
      ))}
    </div>
  );
}

/**
 * The light around the composer while live mode's voice is on: blue while it listens, the colour
 * of the thread's provider while the agent speaks, dim while the microphone is muted. It drifts
 * slowly and pulses with whoever is talking. Goes inside the composer's card.
 */
export function LiveVoiceGlow(props: { readonly driverKind: ProviderDriverKind }) {
  const phase = useLiveVoiceStore((store) => store.phase);
  const muted = useLiveVoiceStore((store) => store.muted);
  const on = phase !== null;
  // A logo that is black or white by theme has no colour of its own; the styles choose for it.
  const logo = providerLogoColor(props.driverKind);
  return (
    <div
      aria-hidden
      className="live-voice-glow"
      data-phase={phase === null ? "off" : muted ? "muted" : phase}
      data-agent={logo === null ? "plain" : "logo"}
      style={logo === null ? undefined : ({ "--live-voice-agent": logo } as CSSProperties)}
    >
      <span className="live-voice-glow-line" data-tone="listen" />
      <span className="live-voice-glow-line" data-tone="speak" />
      <div className="live-voice-glow-ring">
        <div className="live-voice-glow-level" ref={on ? followVoice : undefined}>
          <Tone tone="listen" />
          <Tone tone="speak" />
        </div>
      </div>
    </div>
  );
}
