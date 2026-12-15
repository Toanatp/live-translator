/**
 * 48 kHz RNNoise WebAssembly AudioWorklet processor with 3:1 decimation to 16 kHz.
 * Processes 480-sample (10 ms) frames in-place through RNNoise and emits clean
 * 160-sample (10 ms @ 16 kHz) Float32Array chunks compatible with audio-recorder.js.
 */

import createRNNWasmModule from "../vendor/rnnoise.js";

const FRAME_SIZE_48K = 480; // 10 ms at 48 kHz
const FRAME_SIZE_16K = 160; // 10 ms at 16 kHz

class RNNoiseRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this._mod = null;
    this._state = 0;
    this._pcmPtr = 0;
    this._ready = false;
    this._destroyed = false;

    this._inBuf = new Float32Array(FRAME_SIZE_48K);
    this._inLen = 0;

    this.port.onmessage = (event) => {
      if (event.data && event.data.command === "destroy") {
        this._cleanup();
      }
    };

    const wasmBinary = options && options.processorOptions && options.processorOptions.wasmBinary;
    if (wasmBinary) {
      this._initWasm(wasmBinary);
    }
  }

  async _initWasm(wasmBinary) {
    try {
      const mod = await createRNNWasmModule({ wasmBinary: new Uint8Array(wasmBinary) });
      if (this._destroyed) return;
      const state = mod._rnnoise_create();
      const pcmPtr = mod._malloc(FRAME_SIZE_48K * 4);
      this._mod = mod;
      this._state = state;
      this._pcmPtr = pcmPtr;
      this._ready = true;
    } catch (err) {
      console.warn("RNNoise WASM init failed inside AudioWorklet, passing through:", err);
    }
  }

  _cleanup() {
    this._destroyed = true;
    this._ready = false;
    if (this._mod) {
      if (this._pcmPtr) {
        this._mod._free(this._pcmPtr);
        this._pcmPtr = 0;
      }
      if (this._state) {
        this._mod._rnnoise_destroy(this._state);
        this._state = 0;
      }
      this._mod = null;
    }
  }

  _processFrame48k() {
    const out16k = new Float32Array(FRAME_SIZE_16K);
    if (this._ready && this._mod && this._state && this._pcmPtr) {
      const heapOffset = this._pcmPtr >> 2;
      const heap = this._mod.HEAPF32;
      for (let i = 0; i < FRAME_SIZE_48K; i++) {
        heap[heapOffset + i] = this._inBuf[i] * 32768.0;
      }
      this._mod._rnnoise_process_frame(this._state, this._pcmPtr, this._pcmPtr);
      // 3:1 boxcar anti-alias decimation (48 kHz -> 16 kHz)
      const invScale = 1 / (3 * 32768.0);
      for (let j = 0; j < FRAME_SIZE_16K; j++) {
        const k = heapOffset + j * 3;
        let sample = (heap[k] + heap[k + 1] + heap[k + 2]) * invScale;
        if (sample > 1) sample = 1;
        else if (sample < -1) sample = -1;
        out16k[j] = sample;
      }
    } else {
      // Fallback passthrough while WASM finishes compiling (~2-5 ms)
      const inv3 = 1 / 3;
      for (let j = 0; j < FRAME_SIZE_16K; j++) {
        const k = j * 3;
        out16k[j] = (this._inBuf[k] + this._inBuf[k + 1] + this._inBuf[k + 2]) * inv3;
      }
    }
    this.port.postMessage(out16k, [out16k.buffer]);
  }

  process(inputs) {
    if (this._destroyed) return false;
    if (inputs.length > 0 && inputs[0].length > 0) {
      const channel = inputs[0][0];
      let offset = 0;
      while (offset < channel.length) {
        const take = Math.min(FRAME_SIZE_48K - this._inLen, channel.length - offset);
        this._inBuf.set(channel.subarray(offset, offset + take), this._inLen);
        this._inLen += take;
        offset += take;
        if (this._inLen === FRAME_SIZE_48K) {
          this._processFrame48k();
          this._inLen = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("rnnoise-recorder-processor", RNNoiseRecorderProcessor);
