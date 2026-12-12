/**
 * Audio diagnostics helpers: perceptual mic level metering, session silence
 * state resolution, and pure math utilities (importable in Node unit tests).
 */

const NOISE_FLOOR_RMS = 0.0025;
const MIN_DB = -52;
const MAX_DB = -10;
const ATTACK_ALPHA = 0.55;
const RELEASE_ALPHA = 0.18;

/**
 * Compute root-mean-square amplitude of a Float32 PCM buffer.
 */
export function computeRms(samples) {
  if (!samples || !samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Convert linear RMS [0..1] to a perceptual UI meter level [0..1].
 * Speech typically sits around -42 dBFS to -12 dBFS; linear mapping barely
 * moves on normal speech, whereas dB mapping makes quiet vs normal speech clear.
 */
export function rmsToMeterLevel(rms) {
  if (!rms || rms < NOISE_FLOOR_RMS) return 0;
  const db = 20 * Math.log10(Math.max(rms, 1e-5));
  if (db <= MIN_DB) return 0;
  if (db >= MAX_DB) return 1;
  return (db - MIN_DB) / (MAX_DB - MIN_DB);
}

/**
 * Asymmetric envelope follower: snappy attack on syllables, smooth release.
 */
export function smoothMeterLevel(previous, target) {
  const alpha = target > previous ? ATTACK_ALPHA : RELEASE_ALPHA;
  const next = previous + (target - previous) * alpha;
  return next < 0.005 ? 0 : Math.min(1, next);
}

const _CJK_CHAR =
  /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u4e00-\u9faf\uff00-\uffef]/;

function _needsSpaceBetween(left, right) {
  if (!left || !right) return false;
  if (/\s$/.test(left) || /^\s/.test(right)) return false;
  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  if (_CJK_CHAR.test(lastChar) || _CJK_CHAR.test(firstChar)) return false;
  if (/^[.,!?;:)\]}»”’]/.test(right)) return false;
  return true;
}

function _joinSegments(left, right) {
  if (!left) return right || "";
  if (!right) return left;
  return _needsSpaceBetween(left, right) ? `${left} ${right}` : `${left}${right}`;
}

function _isSupersedingSegment(partial, finishedText) {
  const p = partial.trim().toLowerCase();
  const f = finishedText.trim().toLowerCase();
  if (!p || !f) return false;
  if (f.startsWith(p)) return true;
  if (f.length < p.length * 0.6) return false;
  const n = p.length >= 6 ? 3 : 2;
  if (p.length < n) return f.includes(p);
  let total = 0;
  let hits = 0;
  for (let i = 0; i <= p.length - n; i++) {
    total++;
    if (f.includes(p.slice(i, i + n))) hits++;
  }
  return total > 0 && hits / total >= 0.55;
}

/**
 * Stitch append-only partial chunks and finalized sub-segments across a spoken
 * turn without locking out trailing clauses that arrive after an intermediate
 * `finished: true` event.
 */
export class TranscriptAccumulator {
  constructor() {
    this.committed = "";
    this.partial = "";
  }

  feed(text, isFinished = false) {
    if (!text) return this.value;
    if (!isFinished) {
      this.partial += text;
      return this.value;
    }
    if (!this.partial) {
      this.committed = _joinSegments(this.committed, text);
    } else if (_isSupersedingSegment(this.partial, text)) {
      this.committed = _joinSegments(this.committed, text);
      this.partial = "";
    } else {
      this.committed = _joinSegments(this.committed, this.partial + text);
      this.partial = "";
    }
    return this.value;
  }

  get value() {
    return this.committed + this.partial;
  }

  reset() {
    this.committed = "";
    this.partial = "";
  }
}

/**
 * Resolve a clear, single-line human explanation of the current session state,
 * prioritizing any reason why the app is currently silent.
 *
 * Returns { tone: "ok" | "idle" | "warn" | "error" | "info", text: string }.
 */
export function describeSessionState(state) {
  const {
    wsStatus,
    audioError,
    startingAudio,
    audioInitialized,
    contextSuspended,
    hardwareMicMuted,
    pttMode,
    isTransmitting,
    micRunning,
    micMuted,
    outputMuted,
    isPlayingOutput,
    simulMode,
    simulSkippedTarget,
    sourceName,
    targetName,
  } = state;

  if (wsStatus === "disconnected") {
    return { tone: "error", text: "Disconnected — retrying in 5s…" };
  }
  if (wsStatus === "connecting") {
    return { tone: "warn", text: "Connecting to server…" };
  }
  if (audioError) {
    return { tone: "error", text: `Audio error — ${audioError}` };
  }
  if (startingAudio) {
    return { tone: "warn", text: "Starting microphone…" };
  }
  if (!audioInitialized) {
    return {
      tone: "idle",
      text: outputMuted
        ? "Ready — click Start to begin (speaker pre-muted)"
        : "Ready — click Start to begin",
    };
  }
  if (contextSuspended) {
    return {
      tone: "warn",
      text: "Audio paused by browser — click anywhere to resume",
    };
  }
  if (hardwareMicMuted) {
    return {
      tone: "warn",
      text: "Microphone is muted by Windows or headset hardware switch",
    };
  }
  if (pttMode) {
    if (isTransmitting) {
      return {
        tone: outputMuted ? "warn" : "ok",
        text: outputMuted
          ? "Listening (Push to Talk) — speaker is Sound off"
          : "Listening (Push to Talk)…",
      };
    }
    return {
      tone: "idle",
      text: "Push to Talk ready — hold button or Space to speak",
    };
  }
  if (micRunning && micMuted) {
    return {
      tone: "idle",
      text: "Mic off — not listening",
    };
  }
  if (simulMode && simulSkippedTarget) {
    return {
      tone: "info",
      text: `Skipped — speech is already in ${targetName || "target language"}`,
    };
  }
  if (isPlayingOutput) {
    return {
      tone: "ok",
      text: "Playing translation…",
    };
  }
  if (outputMuted) {
    return {
      tone: "warn",
      text: "Listening — speaker is Sound off (captions only)",
    };
  }
  if (simulMode) {
    return {
      tone: "ok",
      text: `Listening — translating into ${targetName || "target"}`,
    };
  }
  return {
    tone: "ok",
    text:
      sourceName && targetName
        ? `Listening — ${sourceName} ⇄ ${targetName}`
        : "Listening",
  };
}

/**
 * Live microphone level monitor backed by Web Audio AnalyserNode.
 * Calls `onUpdate({ level, hardwareMuted, label })` on animation frames.
 */
export class MicLevelMonitor {
  constructor(onUpdate) {
    this._onUpdate = onUpdate;
    this._ctx = null;
    this._ownsCtx = false;
    this._stream = null;
    this._ownsStream = false;
    this._source = null;
    this._analyser = null;
    this._buf = null;
    this._rafId = null;
    this._smoothed = 0;
    this._track = null;
    this._onTrackState = () => this._emit();
  }

  attach(stream, existingContext = null, { ownsStream = false } = {}) {
    this.detach();
    if (!stream) return;

    const track = stream.getAudioTracks()[0] || null;
    const ctx = existingContext || new AudioContext();
    const ownsCtx = !existingContext;

    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.3;
    source.connect(analyser);

    this._ctx = ctx;
    this._ownsCtx = ownsCtx;
    this._stream = stream;
    this._ownsStream = ownsStream;
    this._source = source;
    this._analyser = analyser;
    this._buf = new Float32Array(analyser.fftSize);
    this._smoothed = 0;
    this._track = track;

    if (track) {
      track.addEventListener("mute", this._onTrackState);
      track.addEventListener("unmute", this._onTrackState);
      track.addEventListener("ended", this._onTrackState);
    }

    const tick = () => {
      if (!this._analyser) return;
      if (this._isHardwareMuted() || this._ctx.state !== "running") {
        this._smoothed = smoothMeterLevel(this._smoothed, 0);
      } else {
        this._analyser.getFloatTimeDomainData(this._buf);
        const rms = computeRms(this._buf);
        const target = rmsToMeterLevel(rms);
        this._smoothed = smoothMeterLevel(this._smoothed, target);
      }
      this._emit();
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _isHardwareMuted() {
    if (!this._track) return false;
    return (
      this._track.muted === true ||
      !this._track.enabled ||
      this._track.readyState === "ended"
    );
  }

  _emit() {
    if (!this._onUpdate) return;
    this._onUpdate({
      level: this._smoothed,
      hardwareMuted: this._isHardwareMuted(),
      label: (this._track && this._track.label) || "",
    });
  }

  detach() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._track) {
      this._track.removeEventListener("mute", this._onTrackState);
      this._track.removeEventListener("unmute", this._onTrackState);
      this._track.removeEventListener("ended", this._onTrackState);
      this._track = null;
    }
    if (this._source) {
      try {
        this._source.disconnect();
      } catch {}
      this._source = null;
    }
    this._analyser = null;
    this._buf = null;
    if (this._ownsStream && this._stream) {
      this._stream.getTracks().forEach((t) => t.stop());
    }
    this._stream = null;
    this._ownsStream = false;
    if (this._ownsCtx && this._ctx) {
      this._ctx.close().catch(() => {});
    }
    this._ctx = null;
    this._ownsCtx = false;
    this._smoothed = 0;
    this._emit();
  }
}
