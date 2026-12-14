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
  // Everything played passes through here, which is where the loudness shown on screen is read.
  const meter = context.createAnalyser();
  meter.fftSize = 512;
  meter.connect(context.destination);
  const recent = new Float32Array(meter.fftSize);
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
    /** How loud the speaker is right now, as the root mean square of the last few milliseconds. */
    loudness() {
      if (!playing) return 0;
      meter.getFloatTimeDomainData(recent);
      let sum = 0;
      for (const sample of recent) sum += sample * sample;
      return Math.sqrt(sum / recent.length);
    },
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
      source.connect(meter);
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
