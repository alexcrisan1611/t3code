// Decides which microphone audio is speech, so that only speech leaves this machine for the voice
// model. Energy against a tracked noise floor: enough for a desk microphone, and the model's own
// detector still filters what gets through.
import { LIVE_VOICE_INPUT_SAMPLE_RATE } from "@t3tools/contracts";

const FRAME_SAMPLES = LIVE_VOICE_INPUT_SAMPLE_RATE / 50; // 20 ms
const BYTES_PER_MS = (LIVE_VOICE_INPUT_SAMPLE_RATE * 2) / 1000;
/** Audio kept from before speech was detected, so first words are not clipped. */
const PREROLL_MS = 500;
/** Speech this long opens the gate; shorter bursts are clicks and key presses. */
const ONSET_FRAMES = 3;
/** Quiet this long closes it: longer than a pause for thought in the middle of a sentence. */
const HANGOVER_FRAMES = 45;
/** Speech must be this many times louder than the room. */
const FLOOR_RATIO = 3.5;
const MIN_THRESHOLD = 0.012;
const MAX_FLOOR = 0.05;

export interface SpeechGateResult {
  /** Audio to pass on, oldest first. Empty while nobody speaks. */
  readonly forward: ReadonlyArray<Uint8Array>;
  /** The gate just closed: the utterance is over. */
  readonly ended: boolean;
  readonly open: boolean;
}

/** Feed it 16 kHz 16-bit mono PCM in arrival order. */
export function makeSpeechGate() {
  let floor = 0.004;
  let open = false;
  let voicedRun = 0;
  let quietRun = 0;
  let preroll: Array<Uint8Array> = [];
  let prerollBytes = 0;

  const reset = () => {
    open = false;
    voicedRun = 0;
    quietRun = 0;
    preroll = [];
    prerollBytes = 0;
  };

  return {
    reset,
    push(chunk: Uint8Array): SpeechGateResult {
      const view = new DataView(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength - (chunk.byteLength % 2),
      );
      const samples = view.byteLength / 2;
      let opened = false;
      for (let start = 0; start < samples; start += FRAME_SAMPLES) {
        const end = Math.min(samples, start + FRAME_SAMPLES);
        let energy = 0;
        for (let index = start; index < end; index++) {
          const sample = view.getInt16(index * 2, true) / 32_768;
          energy += sample * sample;
        }
        const level = Math.sqrt(energy / Math.max(1, end - start));
        const voiced = level > Math.max(MIN_THRESHOLD, floor * FLOOR_RATIO);
        if (voiced) {
          voicedRun++;
          quietRun = 0;
          if (!open && voicedRun >= ONSET_FRAMES) {
            open = true;
            opened = true;
          }
        } else {
          voicedRun = 0;
          quietRun++;
          // The room is only measured while nobody speaks, so a long sentence cannot raise it.
          if (!open) floor = Math.min(MAX_FLOOR, floor * 0.95 + level * 0.05);
        }
      }
      if (open) {
        const forward = opened ? [...preroll, chunk] : [chunk];
        if (opened) {
          preroll = [];
          prerollBytes = 0;
        }
        if (quietRun < HANGOVER_FRAMES) return { forward, ended: false, open: true };
        reset();
        return { forward, ended: true, open: false };
      }
      preroll.push(chunk);
      prerollBytes += chunk.byteLength;
      while (
        preroll.length > 1 &&
        prerollBytes - preroll[0]!.byteLength >= PREROLL_MS * BYTES_PER_MS
      ) {
        prerollBytes -= preroll.shift()!.byteLength;
      }
      return { forward: [], ended: false, open: false };
    },
  };
}
