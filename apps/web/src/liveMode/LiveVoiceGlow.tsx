import type { ProviderDriverKind } from "@t3tools/contracts";
import type { CSSProperties } from "react";

import { providerLogoColor } from "../components/chat/ProviderInstanceIcon";
import { useLiveVoiceStore } from "./liveVoiceStore";

/**
 * The light around the composer while live mode's voice is on: blue while it listens, the colour
 * of the thread's provider while the agent speaks, dim while the microphone is muted. Goes
 * inside the composer's card, which gives it its shape.
 */
export function LiveVoiceGlow(props: { readonly driverKind: ProviderDriverKind }) {
  const phase = useLiveVoiceStore((store) => store.phase);
  const muted = useLiveVoiceStore((store) => store.muted);
  if (phase === null) return null;
  return (
    <div
      aria-hidden
      className="live-voice-glow"
      data-phase={muted ? "muted" : phase}
      style={
        {
          // A logo that is black or white by theme has no colour of its own: it glows in the
          // text colour, thinned so that black on a light theme stays a glow and not a shadow.
          "--live-voice-agent":
            providerLogoColor(props.driverKind) ??
            "color-mix(in oklab, var(--foreground) 45%, transparent)",
        } as CSSProperties
      }
    >
      <span className="live-voice-glow-listen" />
      <span className="live-voice-glow-speak" />
    </div>
  );
}
