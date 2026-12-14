/**
 * Audio Player Worklet
 */

import { candidateIds } from "./device-lookup.js";

/**
 * Route output to the highest-ranked usable speaker in *prefs*, else leave it
 * on the system default.
 *
 * A device that has gone away must not be fatal here: routing is a preference,
 * and throwing would take the whole player down and kill playback outright.
 * Returns the deviceId actually in use ("" for the system default).
 */
export async function applySinkId(audioContext, prefs) {
  if (!audioContext.setSinkId) return "";
  for (const id of await candidateIds("audiooutput", prefs)) {
    try {
      await audioContext.setSinkId(id);
      return id;
    } catch (err) {
      console.warn("Preferred speaker unusable:", id, err.name, err.message);
    }
  }
  return "";
}

/**
 * Play a short, pleasant two-note verification chime on the preferred output
 * speaker. Works both before Start (via a temporary AudioContext) and during
 * an active session (directly on activeContext.destination, bypassing output
 * mute gain so hardware verification always produces sound).
 */
export async function playSpeakerTestChime(devicePrefs, activeContext = null) {
  const ownsContext = !activeContext;
  const ctx = activeContext || new AudioContext();
  let sinkId = "";
  try {
    if (ownsContext) {
      sinkId = await applySinkId(ctx, devicePrefs);
    }
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const now = ctx.currentTime;
    const notes = [
      { freq: 440, start: 0.0, dur: 0.22, peak: 0.26 },
      { freq: 659.25, start: 0.16, dur: 0.38, peak: 0.28 },
    ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const harmonic = ctx.createOscillator();
      const gain = ctx.createGain();
      const harmonicGain = ctx.createGain();

      osc.type = "sine";
      osc.frequency.setValueAtTime(n.freq, now + n.start);

      harmonic.type = "triangle";
      harmonic.frequency.setValueAtTime(n.freq * 2, now + n.start);
      harmonicGain.gain.setValueAtTime(0.18, now + n.start);

      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(n.peak, now + n.start + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

      osc.connect(gain);
      harmonic.connect(harmonicGain);
      harmonicGain.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now + n.start);
      harmonic.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
      harmonic.stop(now + n.start + n.dur + 0.02);
    }

    await new Promise((resolve) => setTimeout(resolve, 600));
    return { sinkId, state: ctx.state };
  } finally {
    if (ownsContext) {
      await ctx.close().catch(() => {});
    }
  }
}

export async function startAudioPlayerWorklet(devicePrefs) {
  const audioContext = new AudioContext({ sampleRate: 24000 });
  const sinkId = await applySinkId(audioContext, devicePrefs);
  // iOS Safari (and some desktop contexts after setSinkId) can start suspended;
  // resume so playback is audible.
  if (audioContext.state === "suspended") {
    await audioContext.resume();
  }
  const workletURL = new URL('./pcm-player-processor.js', import.meta.url);
  await audioContext.audioWorklet.addModule(workletURL);

  const audioPlayerNode = new AudioWorkletNode(audioContext, 'pcm-player-processor');
  // Output mute rides on a gain node rather than on the worklet, so it can be
  // ramped. Dropping straight to zero on a waveform mid-cycle is an audible
  // click, and the mute is most often reached for while the model is speaking.
  const gainNode = audioContext.createGain();
  audioPlayerNode.connect(gainNode);
  gainNode.connect(audioContext.destination);

  return [audioPlayerNode, audioContext, sinkId, gainNode];
}
