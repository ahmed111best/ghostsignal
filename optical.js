/* ChromaPulse — silent 4-color screen-to-camera transport for GhostSignal.
   One byte per frame: four 2-bit symbols in a 2x2 grid.
   00 red · 01 green · 10 blue · 11 yellow. A black/white clock bar flips
   every byte, so repeated bytes still produce a detectable edge. */
'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ChromaPulse = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  const COLORS = [
    { bits: 0, name: 'red', hex: '#ef4444', rgb: [239, 68, 68] },
    { bits: 1, name: 'green', hex: '#22c55e', rgb: [34, 197, 94] },
    { bits: 2, name: 'blue', hex: '#3b82f6', rgb: [59, 130, 246] },
    { bits: 3, name: 'yellow', hex: '#eab308', rgb: [234, 179, 8] },
  ];
  const CALIBRATION_MS = 600;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function byteToSymbols(byte) {
    return [(byte >> 6) & 3, (byte >> 4) & 3, (byte >> 2) & 3, byte & 3];
  }
  function symbolsToByte(symbols) {
    if (!symbols || symbols.length !== 4) throw new Error('A ChromaPulse frame needs exactly 4 symbols.');
    return ((symbols[0] & 3) << 6) | ((symbols[1] & 3) << 4) | ((symbols[2] & 3) << 2) | (symbols[3] & 3);
  }
  function colorDistance(a, b) {
    // Weighted RGB distance tracks human/camera sensitivity better than plain Euclidean.
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt(0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
  }
  function classifyColor(rgb, references = COLORS.map((c) => c.rgb)) {
    const ranked = references
      .map((ref, bits) => ({ bits, distance: colorDistance(rgb, ref) }))
      .sort((a, b) => a.distance - b.distance);
    const confidence = ranked[1].distance === 0 ? 1 : Math.max(0, Math.min(1, 1 - ranked[0].distance / ranked[1].distance));
    return { bits: ranked[0].bits, distance: ranked[0].distance, confidence };
  }
  function expectedPacketLength(bytes) {
    // GhostSignal v2 header is 25 bytes; byte 24 is ciphertext length, then CRC-8.
    if (!bytes || bytes.length < 25) return null;
    const len = bytes[24];
    if (len < 17 || len > 180) return -1;
    return 25 + len + 1;
  }

  class Transmitter {
    constructor({ clockEl, cellEls, statusEl, progressEl }) {
      this.clockEl = clockEl; this.cellEls = [...cellEls];
      this.statusEl = statusEl; this.progressEl = progressEl;
      this.cancelled = false; this.busy = false;
    }
    setStatus(text) { if (this.statusEl) this.statusEl.textContent = text; }
    setProgress(done, total) {
      if (this.progressEl) this.progressEl.style.width = `${total ? Math.round(done / total * 100) : 0}%`;
    }
    paint(clockWhite, symbols) {
      this.clockEl.style.background = clockWhite ? '#ffffff' : '#000000';
      this.clockEl.dataset.state = clockWhite ? 'white' : 'black';
      symbols.forEach((bits, i) => { this.cellEls[i].style.background = COLORS[bits].hex; });
    }
    cancel() { this.cancelled = true; }
    async transmit(bytes, { frameMs = 150, repeats = 1, onProgress } = {}) {
      if (this.busy) throw new Error('Optical transmitter is already busy.');
      this.busy = true; this.cancelled = false;
      const totalFrames = bytes.length * repeats;
      let done = 0;
      try {
        for (let pass = 0; pass < repeats; pass++) {
          this.setStatus(`CALIBRATING · pass ${pass + 1}/${repeats}`);
          this.paint(true, [0, 1, 2, 3]); // fixed reference positions
          await sleep(CALIBRATION_MS);
          for (let i = 0; i < bytes.length; i++) {
            if (this.cancelled) throw new Error('Optical transmission cancelled.');
            this.paint(i % 2 === 1, byteToSymbols(bytes[i])); // first byte: black clock
            done++;
            this.setProgress(done, totalFrames);
            this.setStatus(`TRANSMITTING ${i + 1}/${bytes.length} bytes · pass ${pass + 1}/${repeats}`);
            onProgress?.({ done, total: totalFrames, byteIndex: i, pass });
            await sleep(frameMs);
          }
          this.paint(true, [3, 3, 3, 3]);
          await sleep(Math.max(220, frameMs));
        }
        this.setStatus('LIGHT PULSE COMPLETE ✓');
        return true;
      } finally {
        this.busy = false;
        setTimeout(() => this.setProgress(0, 1), 900);
      }
    }
  }

  class Receiver {
    constructor({ videoEl, canvasEl, onPacket, onStatus, onProgress }) {
      this.video = videoEl; this.canvas = canvasEl;
      this.ctx = canvasEl.getContext('2d', { willReadFrequently: true });
      this.onPacket = onPacket; this.onStatus = onStatus; this.onProgress = onProgress;
      this.stream = null; this.running = false; this.raf = 0;
      this.references = COLORS.map((c) => [...c.rgb]);
      this.calibrated = false; this.calibrationSamples = [];
      this.lastClock = null; this.clockCandidate = null; this.clockStable = 0;
      this.lastEdgeAt = 0; this.bytes = []; this.expected = null;
      this.confidences = [];
    }
    status(text, locked = this.calibrated) { this.onStatus?.(text, locked); }
    async start() {
      if (this.running) return;
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      this.video.srcObject = this.stream;
      await this.video.play();
      this.running = true; this.resetPacket(); this.calibrated = false; this.calibrationSamples = [];
      this.status('CAMERA ON · align the white box', false);
      this.loop();
    }
    stop() {
      this.running = false;
      cancelAnimationFrame(this.raf);
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null; this.video.srcObject = null;
      this.status('CAMERA OFF', false);
    }
    async setTorch(on) {
      const track = this.stream?.getVideoTracks()[0];
      if (!track?.getCapabilities?.().torch) throw new Error('Torch is not available on this camera/browser.');
      await track.applyConstraints({ advanced: [{ torch: on }] });
    }
    resetPacket() {
      this.bytes = []; this.expected = null; this.confidences = [];
      this.lastClock = null; this.clockCandidate = null; this.clockStable = 0;
      this.onProgress?.(0, null, 0);
    }
    sampleGuide() {
      const v = this.video;
      if (!v.videoWidth) return null;
      const size = Math.min(v.videoWidth, v.videoHeight) * 0.86;
      const sx = (v.videoWidth - size) / 2, sy = (v.videoHeight - size) / 2;
      const W = this.canvas.width, H = this.canvas.height;
      this.ctx.drawImage(v, sx, sy, size, size, 0, 0, W, H);
      const sample = (fx, fy) => {
        const r = Math.max(3, Math.round(W * 0.035));
        const x = Math.round(fx * W), y = Math.round(fy * H);
        const data = this.ctx.getImageData(x - r, y - r, r * 2, r * 2).data;
        let R = 0, G = 0, B = 0, n = 0;
        for (let i = 0; i < data.length; i += 16) { R += data[i]; G += data[i + 1]; B += data[i + 2]; n++; }
        return [R / n, G / n, B / n];
      };
      return {
        clock: sample(0.5, 0.09),
        cells: [sample(0.25, 0.39), sample(0.75, 0.39), sample(0.25, 0.79), sample(0.75, 0.79)],
      };
    }
    tryCalibrate(frame) {
      const ideal = COLORS.map((c) => c.rgb);
      const matches = frame.cells.map((rgb, i) => classifyColor(rgb, ideal).bits === i);
      const clockWhite = luminance(frame.clock) > 150;
      if (!clockWhite || matches.filter(Boolean).length < 4) {
        this.calibrationSamples = [];
        return false;
      }
      this.calibrationSamples.push(frame.cells);
      if (this.calibrationSamples.length >= 5) {
        this.references = [0, 1, 2, 3].map((cell) => [0, 1, 2].map((channel) => {
          const values = this.calibrationSamples.map((s) => s[cell][channel]).sort((a, b) => a - b);
          return values[Math.floor(values.length / 2)];
        }));
        this.calibrated = true;
        this.status('CALIBRATION LOCKED ✓ · receiving', true);
        return true;
      }
      this.status(`CALIBRATING ${this.calibrationSamples.length}/5`, false);
      return false;
    }
    acceptByte(byte, confidence) {
      if (this.bytes.length === 0 && byte !== 0x47) return; // wait for GhostSignal magic
      if (this.bytes.length === 1 && byte !== 0x02) { this.resetPacket(); return; }
      this.bytes.push(byte); this.confidences.push(confidence);
      if (this.bytes.length === 25) {
        this.expected = expectedPacketLength(this.bytes);
        if (this.expected < 0) { this.status('INVALID LENGTH · resyncing', true); this.resetPacket(); return; }
      }
      const avg = this.confidences.reduce((a, b) => a + b, 0) / this.confidences.length;
      this.onProgress?.(this.bytes.length, this.expected, avg);
      this.status(`RECEIVING ${this.bytes.length}${this.expected ? '/' + this.expected : ''} bytes`, true);
      if (this.expected && this.bytes.length >= this.expected) {
        const packet = new Uint8Array(this.bytes.slice(0, this.expected));
        this.resetPacket();
        this.calibrated = false; this.calibrationSamples = [];
        this.onPacket?.(packet, avg);
      }
    }
    loop() {
      if (!this.running) return;
      const frame = this.sampleGuide();
      if (frame) {
        if (!this.calibrated) {
          this.tryCalibrate(frame);
        } else {
          const lum = luminance(frame.clock);
          const clock = lum > 145 ? 'white' : lum < 110 ? 'black' : null;
          if (clock && clock === this.clockCandidate) this.clockStable++;
          else { this.clockCandidate = clock; this.clockStable = clock ? 1 : 0; }
          const now = performance.now();
          if (clock && this.clockStable >= 2 && clock !== this.lastClock && now - this.lastEdgeAt >= 85) {
            const isFirst = this.lastClock === null;
            this.lastClock = clock; this.lastEdgeAt = now;
            // Calibration ends on white; first data byte is black. Ignore a
            // leading white frame if the camera started mid-calibration.
            if (!(isFirst && clock === 'white')) {
              const classified = frame.cells.map((rgb) => classifyColor(rgb, this.references));
              const confidence = classified.reduce((sum, c) => sum + c.confidence, 0) / 4;
              this.acceptByte(symbolsToByte(classified.map((c) => c.bits)), confidence);
            }
          }
        }
      }
      this.raf = requestAnimationFrame(() => this.loop());
    }
  }
  function luminance(rgb) { return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]; }

  return { COLORS, CALIBRATION_MS, byteToSymbols, symbolsToByte, classifyColor, colorDistance, expectedPacketLength, Transmitter, Receiver };
});
