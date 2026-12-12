import test from "node:test";
import assert from "node:assert/strict";
import {
  TranscriptAccumulator,
  computeRms,
  rmsToMeterLevel,
  smoothMeterLevel,
  describeSessionState,
} from "../app/static/js/audio-diagnostics.js";

const BASE_STATE = {
  wsStatus: "connected",
  audioError: "",
  startingAudio: false,
  audioInitialized: true,
  contextSuspended: false,
  hardwareMicMuted: false,
  pttMode: false,
  isTransmitting: true,
  micRunning: true,
  micMuted: false,
  outputMuted: false,
  isPlayingOutput: false,
  simulMode: false,
  simulSkippedTarget: false,
  sourceName: "Vietnamese (Tiếng Việt)",
  targetName: "English",
};

test("computeRms and rmsToMeterLevel scale silence and speech perceptually", () => {
  assert.equal(computeRms(new Float32Array(0)), 0);
  assert.equal(computeRms(new Float32Array([0, 0, 0, 0])), 0);
  assert.equal(rmsToMeterLevel(0.001), 0); // below noise floor

  const quietSpeech = rmsToMeterLevel(0.015);
  const normalSpeech = rmsToMeterLevel(0.08);
  const loudSpeech = rmsToMeterLevel(0.4);
  assert.ok(quietSpeech > 0.15 && quietSpeech < normalSpeech);
  assert.ok(normalSpeech > 0.5 && normalSpeech < 1);
  assert.equal(loudSpeech, 1);
});

test("smoothMeterLevel attacks faster than it releases", () => {
  const attacked = smoothMeterLevel(0, 0.8);
  const released = smoothMeterLevel(0.8, 0);
  assert.ok(attacked > 0.4); // fast rise
  assert.ok(0.8 - released < 0.25); // gentle decay
  assert.equal(smoothMeterLevel(0.003, 0), 0); // snaps to zero at floor
});

test("describeSessionState explains every reason why the app is silent", () => {
  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, wsStatus: "disconnected" }),
    { tone: "error", text: "Disconnected — retrying in 5s…" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, audioInitialized: false }),
    { tone: "idle", text: "Ready — click Start to begin" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, audioInitialized: false, outputMuted: true }),
    { tone: "idle", text: "Ready — click Start to begin (speaker pre-muted)" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, contextSuspended: true }),
    { tone: "warn", text: "Audio paused by browser — click anywhere to resume" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, hardwareMicMuted: true }),
    { tone: "warn", text: "Microphone is muted by Windows or headset hardware switch" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, micMuted: true, isTransmitting: false }),
    { tone: "idle", text: "Mic off — not listening" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, pttMode: true, isTransmitting: false }),
    { tone: "idle", text: "Push to Talk ready — hold button or Space to speak" }
  );

  assert.deepEqual(
    describeSessionState({ ...BASE_STATE, outputMuted: true }),
    { tone: "warn", text: "Listening — speaker is Sound off (captions only)" }
  );

  assert.deepEqual(
    describeSessionState({
      ...BASE_STATE,
      simulMode: true,
      simulSkippedTarget: true,
      targetName: "Vietnamese (Tiếng Việt)",
    }),
    {
      tone: "info",
      text: "Skipped — speech is already in Vietnamese (Tiếng Việt)",
    }
  );

  assert.deepEqual(describeSessionState(BASE_STATE), {
    tone: "ok",
    text: "Listening — Vietnamese (Tiếng Việt) ⇄ English",
  });
});

test("TranscriptAccumulator preserves multi-clause finished segments and trailing deltas", () => {
  // 1. Multiple finalized sub-segments in one long spoken turn
  const multi = new TranscriptAccumulator();
  multi.feed("Shop OLED thì sử dụng các màn dẻo này.", true);
  multi.feed("Còn hard OLED thì sử dụng chất màn cứng.", true);
  multi.feed("Riêng tần số quét là 120 Hz. Thì còn tùy thuộc vào cái thông số", true);
  multi.feed("của từng loại màn hình thay thế ạ.", true);
  assert.equal(
    multi.value,
    "Shop OLED thì sử dụng các màn dẻo này. Còn hard OLED thì sử dụng chất màn cứng. Riêng tần số quét là 120 Hz. Thì còn tùy thuộc vào cái thông số của từng loại màn hình thay thế ạ."
  );

  // 2. Streamed partials followed by a trailing delta with finished=true
  const delta = new TranscriptAccumulator();
  delta.feed("Riêng tần số quét 120 Hz ", false);
  delta.feed("thì còn tùy thuộc vào thông số", false);
  delta.feed(" của từng loại màn hình thay thế ạ.", true);
  assert.equal(
    delta.value,
    "Riêng tần số quét 120 Hz thì còn tùy thuộc vào thông số của từng loại màn hình thay thế ạ."
  );

  // 3. Streamed partials superseded by a revised full segment (no duplication)
  const revised = new TranscriptAccumulator();
  revised.feed("Shop OLED sử dụng ", false);
  revised.feed("chất màn dẻo", false);
  revised.feed("Soft OLED sử dụng chất nền dẻo.", true);
  revised.feed("Còn Hard OLED sử dụng chất nền cứng.", true);
  assert.equal(
    revised.value,
    "Soft OLED sử dụng chất nền dẻo. Còn Hard OLED sử dụng chất nền cứng."
  );

  // 4. CJK partial replacement
  const cjk = new TranscriptAccumulator();
  cjk.feed("をク", false);
  cjk.feed("バネティ", false);
  cjk.feed("をクバネティスに移行しています。", true);
  assert.equal(cjk.value, "をクバネティスに移行しています。");
});
