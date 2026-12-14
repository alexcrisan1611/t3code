import { LIVE_VOICE_OUTPUT_SAMPLE_RATE } from "@t3tools/contracts";

/**
 * Plays the agent's speech as it arrives: each piece starts where the one before ends, so the
 * sentence has no gaps. `onPlaying` says when the speaker starts and when it falls silent.
 */
export function createLiveVoicePlayer(onPlaying: (playing: boolean) => void) {
  const context = new AudioContext({
    sampleRate: LIVE_VOICE_OUTPUT_SAMPLE_RATE,
    latencyHint: "interactive",
  });
  const scheduled = new Set<AudioBufferSourceNode>();
  let nextAt = 0;
  let playing = false;
  let waiting: Array<() => void> = [];

  const setPlaying = (next: boolean) => {
    if (playing !== next) {
      playing = next;
      onPlaying(next);
    }
    if (!next) {
      for (const resolve of waiting) resolve();
      waiting = [];
    }
  };

  return {
    resume: () => context.resume(),
    /** 16-bit little-endian mono PCM. */
    enqueue(pcm: ArrayBuffer) {
      const samples = new Int16Array(pcm, 0, pcm.byteLength >> 1);
      if (samples.length === 0) return;
      const buffer = context.createBuffer(1, samples.length, LIVE_VOICE_OUTPUT_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let index = 0; index < samples.length; index++)
        channel[index] = samples[index]! / 32_768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      // A short lead absorbs network jitter at the start of a sentence.
      const startAt = Math.max(context.currentTime + 0.05, nextAt);
      nextAt = startAt + buffer.duration;
      scheduled.add(source);
      source.addEventListener("ended", () => {
        scheduled.delete(source);
        if (scheduled.size === 0) setPlaying(false);
      });
      source.start(startAt);
      setPlaying(true);
    },
    /** Drops what has not been played: the user spoke over the agent. */
    flush() {
      const dropped = [...scheduled];
      scheduled.clear();
      nextAt = 0;
      for (const source of dropped) source.stop();
      setPlaying(false);
    },
    /** Resolves once everything received has been played. */
    drained: () =>
      playing ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve(),
    close() {
      scheduled.clear();
      setPlaying(false);
      void context.close();
    },
  };
}
