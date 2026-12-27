/* ============================================================================
   GhostSignal — acoustic emergency messenger (binary FSK over Web Audio)
   ----------------------------------------------------------------------------
   Protocol
     Preamble : 1600 Hz for 360 ms        (locks receiver timing)
     Bit 0    : 1200 Hz                    Bit 1 : 2000 Hz
     Bit time : 120 ms (Normal) or 180 ms (Slow / Noisy Room)
     Packet   : [1B message ID][1B TTL/hops][1B payload length <= 48]
                [UTF-8 payload][1B CRC-8]
   Everything runs locally. The optional cloud bridge only uploads messages
   that were already received and CRC-verified acoustically.
   ============================================================================ */
'use strict';

/* ------------------------------- constants ------------------------------- */
const FREQ_0 = 1200, FREQ_PREAMBLE = 1600, FREQ_1 = 2000;
const PREAMBLE_MS = 360;
const MAX_PAYLOAD = 48;              // UTF-8 bytes, not characters
const DEFAULT_TTL = 1;               // allows exactly one mesh relay hop
const RELAY_DELAY_MS = 800;
const QUEUE_KEY = 'ghostsignal_queue_v1';
const LOG_KEY = 'ghostsignal_log_v1';

/* ============================ packet layer =============================== */
/** CRC-8 (poly 0x07, init 0x00) over a Uint8Array. Small enough to explain. */
function crc8(bytes) {
  let crc = 0x00;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

/** Build [ID][TTL][LEN][payload][CRC-8]. Throws if payload > 48 bytes. */
function encodePacket(messageId, ttl, text) {
  const payload = new TextEncoder().encode(text);
  if (payload.length === 0) throw new Error('Message is empty.');
  if (payload.length > MAX_PAYLOAD) {
    throw new Error(`Message is ${payload.length} bytes; max is ${MAX_PAYLOAD} UTF-8 bytes.`);
  }
  const packet = new Uint8Array(3 + payload.length + 1);
  packet[0] = messageId & 0xff;
  packet[1] = ttl & 0xff;
  packet[2] = payload.length;
  packet.set(payload, 3);
  packet[packet.length - 1] = crc8(packet.subarray(0, packet.length - 1));
  return packet;
}

/** Verify CRC-8 and decode. Returns {ok, messageId, ttl, text} or {ok:false, reason}. */
function decodePacket(packet) {
  if (!packet || packet.length < 5) return { ok: false, reason: 'packet too short' };
  const [messageId, ttl, length] = packet;
  if (length > MAX_PAYLOAD) return { ok: false, reason: `invalid length ${length}` };
  if (packet.length !== 3 + length + 1) return { ok: false, reason: 'length mismatch' };
  const expected = packet[packet.length - 1];
  const actual = crc8(packet.subarray(0, packet.length - 1));
  if (actual !== expected) {
    return { ok: false, reason: `CRC-8 mismatch (got 0x${actual.toString(16)}, expected 0x${expected.toString(16)})`, messageId, ttl };
  }
  const text = new TextDecoder('utf-8', { fatal: false })
    .decode(packet.subarray(3, 3 + length));
  return { ok: true, messageId, ttl, text };
}

/** Bytes -> bits, MSB first (the order tones are played / sampled). */
function bytesToBits(bytes) {
  const bits = [];
  for (const byte of bytes) for (let i = 7; i >= 0; i--) bits.push((byte >> i) & 1);
  return bits;
}
function bitsToBytes(bits) {
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  bits.forEach((bit, i) => { if (bit) bytes[Math.floor(i / 8)] |= 1 << (7 - (i % 8)); });
  return bytes;
}

/* ================= encrypted ChromaPulse packet (v2) =====================
   [0x47][0x02][messageId][TTL][recipientTag 8B][AES-GCM IV 12B]
   [ciphertext length][AES-GCM ciphertext+tag][CRC-8]
   The optical layer transports these bytes unchanged, so Friends matching
   and DTN carry/forward work independently of screen/camera timing. */
const PACKET_MAGIC = 0x47, PACKET_VERSION = 0x02, ENCRYPTED_HEADER_BYTES = 25;
const BROADCAST_SECRET = 'ghostsignal-public-broadcast-v2';
const subtleCrypto = () => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto AES-GCM needs HTTPS or localhost.');
  return subtle;
};
const bytesToHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const hexToBytes = (hex) => new Uint8Array((hex.match(/../g) || []).map((h) => parseInt(h, 16)));
async function recipientTagForSecret(secret) {
  const digest = await subtleCrypto().digest('SHA-256', new TextEncoder().encode('GhostSignal recipient:' + String(secret).trim()));
  return new Uint8Array(digest).slice(0, 8);
}
async function aesKeyForSecret(secret) {
  const material = await subtleCrypto().importKey('raw', new TextEncoder().encode(String(secret).trim()), 'PBKDF2', false, ['deriveKey']);
  return subtleCrypto().deriveKey(
    { name: 'PBKDF2', salt: new TextEncoder().encode('GhostSignal-ChromaPulse-v2'), iterations: 100000, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encodeEncryptedPacket({ messageId, ttl, secret, text, sender = '' }) {
  const plain = new TextEncoder().encode(JSON.stringify({ text, sender, ts: Date.now() }));
  if (!text || new TextEncoder().encode(text).length > MAX_PAYLOAD) throw new Error(`Message must be 1..${MAX_PAYLOAD} UTF-8 bytes.`);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKeyForSecret(secret);
  const cipher = new Uint8Array(await subtleCrypto().encrypt({ name: 'AES-GCM', iv }, key, plain));
  if (cipher.length > 255) throw new Error('Encrypted packet is too large.');
  const packet = new Uint8Array(ENCRYPTED_HEADER_BYTES + cipher.length + 1);
  packet.set([PACKET_MAGIC, PACKET_VERSION, messageId & 0xff, ttl & 0xff], 0);
  packet.set(await recipientTagForSecret(secret), 4);
  packet.set(iv, 12);
  packet[24] = cipher.length;
  packet.set(cipher, ENCRYPTED_HEADER_BYTES);
  packet[packet.length - 1] = crc8(packet.subarray(0, packet.length - 1));
  return packet;
}
function parseEncryptedPacket(packet) {
  if (!packet || packet.length < ENCRYPTED_HEADER_BYTES + 17) return { ok: false, reason: 'packet too short' };
  if (packet[0] !== PACKET_MAGIC || packet[1] !== PACKET_VERSION) return { ok: false, reason: 'not a GhostSignal v2 packet' };
  const cipherLength = packet[24];
  if (packet.length !== ENCRYPTED_HEADER_BYTES + cipherLength + 1) return { ok: false, reason: 'length mismatch' };
  const actual = crc8(packet.subarray(0, packet.length - 1));
  if (actual !== packet[packet.length - 1]) return { ok: false, reason: 'CRC-8 mismatch' };
  return {
    ok: true, messageId: packet[2], ttl: packet[3],
    recipientTag: packet.slice(4, 12), recipientTagHex: bytesToHex(packet.slice(4, 12)),
    iv: packet.slice(12, 24), ciphertext: packet.slice(25, 25 + cipherLength),
  };
}
async function decryptEncryptedPacket(packet, secret) {
  const parsed = parseEncryptedPacket(packet);
  if (!parsed.ok) return parsed;
  const expectedTag = bytesToHex(await recipientTagForSecret(secret));
  if (expectedTag !== parsed.recipientTagHex) return { ...parsed, ok: false, reason: 'recipient tag mismatch' };
  try {
    const key = await aesKeyForSecret(secret);
    const plain = await subtleCrypto().decrypt({ name: 'AES-GCM', iv: parsed.iv }, key, parsed.ciphertext);
    const payload = JSON.parse(new TextDecoder().decode(plain));
    return { ok: true, ...parsed, text: payload.text, sender: payload.sender || '', ts: payload.ts };
  } catch {
    return { ...parsed, ok: false, reason: 'AES-GCM authentication failed' };
  }
}
function packetFingerprint(packet) {
  return `${packet[2]}:${bytesToHex(packet.slice(4, 12))}:${bytesToHex(packet.slice(12, 24))}`;
}

/* Allow Node unit tests to import the pure packet layer (no DOM needed). */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    crc8, encodePacket, decodePacket, bytesToBits, bitsToBytes, MAX_PAYLOAD,
    encodeEncryptedPacket, parseEncryptedPacket, decryptEncryptedPacket,
    recipientTagForSecret, packetFingerprint, BROADCAST_SECRET,
  };
}

/* ============================ browser app ================================ */
if (typeof document !== 'undefined') {
  const $ = (id) => document.getElementById(id);
  const els = {
    input: $('msgInput'), counter: $('byteCounter'), byteFill: $('byteBarFill'),
    eta: $('etaLabel'), send: $('sendBtn'), txState: $('txState'), txFill: $('txProgressFill'),
    bitRate: $('bitRate'), volume: $('volume'), listen: $('listenBtn'), rxState: $('rxState'),
    spectrum: $('spectrum'), relay: $('relayToggle'), bridge: $('bridgeToggle'),
    serverUrl: $('serverUrl'), feed: $('feedList'), log: $('logList'), console: $('eventConsole'),
    badgeNet: $('badgeNet'), badgeMic: $('badgeMic'), badgeBridge: $('badgeBridge'), badgeRelay: $('badgeRelay'),
    signalQ: $('signalQuality'), channelQ: $('channelQuality'), lock: $('lockState'),
    queueState: $('queueState'),
    statRx: $('statRx'), statTx: $('statTx'), statRelay: $('statRelay'), statCrc: $('statCrc'),
    recipient: $('recipientSelect'), frameSpeed: $('frameSpeed'), repeatCount: $('repeatCount'),
    opticalSend: $('opticalSendBtn'), opticalCancel: $('opticalCancelBtn'),
    opticalStatus: $('opticalTxStatus'), camera: $('cameraBtn'), cameraVideo: $('cameraVideo'),
    opticalCanvas: $('opticalCanvas'), calibrationPill: $('calibrationPill'),
    opticalProgress: $('opticalProgress'), opticalConfidence: $('opticalConfidence'),
    identityName: $('identityName'), identitySecret: $('identitySecret'),
    friendName: $('friendName'), friendSecret: $('friendSecret'), friendsList: $('friendsList'),
    dtnList: $('dtnList'), dtnState: $('dtnState'),
  };

  const state = {
    audioCtx: null, analyser: null, micStream: null, listening: false,
    transmitting: false, seenIds: new Set(),       // mesh de-duplication
    stats: { rx: 0, tx: 0, relay: 0, crc: 0 },
    levels: { f0: 0, fp: 0, f1: 0 },               // 0..255 analyser energy
    lastMessage: '', feedItems: new Map(),          // messageId -> feed record
    eventSource: null,
  };

  /* ------------------------------ utilities ------------------------------ */
  const nowTime = () => new Date().toLocaleTimeString([], { hour12: false });
  function logEvent(message) {
    const line = `[${nowTime()}] ${message}`;
    els.console.textContent = (line + '\n' + els.console.textContent).slice(0, 6000);
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function updateStats() {
    els.statRx.textContent = state.stats.rx; els.statTx.textContent = state.stats.tx;
    els.statRelay.textContent = state.stats.relay; els.statCrc.textContent = state.stats.crc;
  }
  function addLog(kind, title, meta) {
    els.log.querySelector('.empty')?.remove();
    const li = document.createElement('li');
    li.className = kind;
    li.innerHTML = `<div class="msg-text">${escapeHtml(title)}</div><div class="meta">${meta}</div>`;
    els.log.prepend(li);
    while (els.log.children.length > 60) els.log.lastChild.remove();
  }

  /* ------------------------------ transmit ------------------------------- */
  function ensureAudio() {
    if (!state.audioCtx) {
      state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
    return state.audioCtx;
  }

  /**
   * Play one tone with a 5 ms attack/release gain ramp (no speaker clicks).
   * Tones are scheduled back-to-back on the AudioContext clock, so timing
   * stays sample-accurate even if the UI thread hiccups.
   */
  function scheduleTone(ctx, destination, freq, startAt, durationSec, peakGain) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const ramp = 0.005; // 5 ms
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(Math.max(peakGain, 0.0002), startAt + ramp);
    gain.gain.setValueAtTime(Math.max(peakGain, 0.0002), startAt + durationSec - ramp);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec);
    osc.connect(gain).connect(destination);
    osc.start(startAt);
    osc.stop(startAt + durationSec + 0.02);
  }

  async function transmitPacket(packet, label) {
    if (state.transmitting) { logEvent('TX busy — wait for the current packet.'); return false; }
    const ctx = ensureAudio();
    const bitMs = Number(els.bitRate.value);
    const peak = Number(els.volume.value) / 100 * 0.9;
    const bits = bytesToBits(packet);
    const totalMs = PREAMBLE_MS + bits.length * bitMs;

    state.transmitting = true;
    els.send.disabled = true;
    els.txState.textContent = 'TRANSMITTING'; els.txState.className = 'chip busy';
    logEvent(`TX ${label}: ID=${packet[0]} TTL=${packet[1]} ${bits.length} bits @ ${bitMs} ms`);

    const master = ctx.createGain(); master.gain.value = 1; master.connect(ctx.destination);
    let t = ctx.currentTime + 0.06;
    scheduleTone(ctx, master, FREQ_PREAMBLE, t, PREAMBLE_MS / 1000, peak);
    t += PREAMBLE_MS / 1000;
    for (const bit of bits) {
      scheduleTone(ctx, master, bit ? FREQ_1 : FREQ_0, t, bitMs / 1000, peak);
      t += bitMs / 1000;
    }

    const started = performance.now();
    const tick = () => {
      const pct = Math.min(100, (performance.now() - started) / totalMs * 100);
      els.txFill.style.width = pct + '%';
      if (pct < 100) requestAnimationFrame(tick);
    };
    tick();
    await new Promise((r) => setTimeout(r, totalMs + 120));

    els.txFill.style.width = '0%';
    els.txState.textContent = 'IDLE'; els.txState.className = 'chip';
    els.send.disabled = false;
    state.transmitting = false;
    return true;
  }

  async function sendMessage() {
    const text = els.input.value.trim();
    if (!text) { logEvent('Nothing to send — type a message first.'); return; }
    const messageId = Math.floor(Math.random() * 256);
    let packet;
    try { packet = encodePacket(messageId, DEFAULT_TTL, text); }
    catch (err) { logEvent('⚠ ' + err.message); return; }
    state.seenIds.add(messageId); // never relay/log our own transmission
    if (await transmitPacket(packet, `"${text}"`)) {
      state.stats.tx++; updateStats();
      state.lastMessage = text;
      addLog('tx', text, `<span class="tag">SENT</span><span>${nowTime()}</span><span>ID ${messageId}</span><span>TTL ${DEFAULT_TTL}</span>`);
    }
  }

  /* ------------------------------- receive ------------------------------- */
  /** Peak analyser energy (0..255) in the bins around a target frequency. */
  function bandEnergy(freqData, sampleRate, fftSize, targetHz) {
    const binWidth = sampleRate / fftSize;
    const center = Math.round(targetHz / binWidth);
    let peak = 0;
    for (let b = center - 1; b <= center + 1; b++) {
      if (b >= 0 && b < freqData.length) peak = Math.max(peak, freqData[b]);
    }
    return peak;
  }

  async function startListening() {
    if (state.listening) return stopListening();
    try {
      const ctx = ensureAudio();
      // Raw audio is essential: echo/noise processing would eat pure tones.
      state.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const source = ctx.createMediaStreamSource(state.micStream);
      state.analyser = ctx.createAnalyser();
      state.analyser.fftSize = 2048;
      state.analyser.smoothingTimeConstant = 0.25;
      source.connect(state.analyser);
      state.listening = true;
      els.listen.textContent = '⏹ STOP LISTENING';
      els.listen.classList.add('listening');
      els.rxState.textContent = 'LISTENING'; els.rxState.className = 'chip live';
      els.badgeMic.textContent = '● MIC ON'; els.badgeMic.className = 'badge on';
      logEvent('Microphone on (raw audio). Searching for 1600 Hz preamble…');
      receiverLoop();
    } catch (err) {
      logEvent('⚠ Microphone blocked: ' + err.message + ' (HTTPS or localhost required)');
      els.rxState.textContent = 'MIC BLOCKED';
    }
  }

  function stopListening() {
    state.listening = false;
    state.micStream?.getTracks().forEach((t) => t.stop());
    state.micStream = null; state.analyser = null;
    els.listen.textContent = '🎙️ START LISTENING';
    els.listen.classList.remove('listening');
    els.rxState.textContent = 'NOT LISTENING'; els.rxState.className = 'chip';
    els.badgeMic.textContent = 'MIC OFF'; els.badgeMic.className = 'badge';
    els.lock.textContent = 'SEARCHING';
    logEvent('Microphone off.');
  }

  /**
   * Receiver state machine, polled every 8 ms:
   *   SEARCH  — wait for a strong, dominant 1600 Hz preamble (>= 180 ms).
   *   SYNC    — preamble ends when a bit tone takes over; that edge is t0.
   *   SAMPLE  — read each bit at the CENTER of its window (most stable).
   *   DECODE  — after the 3-byte header we know the payload length, sample
   *             the rest, then verify CRC-8 before showing anything.
   */
  function receiverLoop() {
    const freqData = new Uint8Array(state.analyser.frequencyBinCount);
    let phase = 'search';            // search | preamble | bits
    let preambleStart = 0, bitStart = 0, bits = [], totalBits = 24, weakBits = 0;

    const timer = setInterval(() => {
      if (!state.listening || !state.analyser) { clearInterval(timer); return; }
      const ctx = state.audioCtx;
      state.analyser.getByteFrequencyData(freqData);
      const e0 = bandEnergy(freqData, ctx.sampleRate, 2048, FREQ_0);
      const ep = bandEnergy(freqData, ctx.sampleRate, 2048, FREQ_PREAMBLE);
      const e1 = bandEnergy(freqData, ctx.sampleRate, 2048, FREQ_1);
      state.levels = { f0: e0, fp: ep, f1: e1 };
      drawSpectrum();

      const strongest = Math.max(e0, ep, e1);
      els.signalQ.textContent = strongest < 45 ? 'WEAK' : strongest < 110 ? 'OK' : 'STRONG';
      const sorted = [e0, ep, e1].sort((a, b) => b - a);
      els.channelQ.textContent = sorted[0] > 45 && sorted[0] > sorted[1] * 1.35 ? 'CLEAN' : 'NOISY';

      const now = performance.now();
      const bitMs = Number(els.bitRate.value);
      const preambleDominant = ep > 70 && ep > e0 * 1.18 && ep > e1 * 1.18;

      if (phase === 'search') {
        if (preambleDominant) { phase = 'preamble'; preambleStart = now; els.lock.textContent = 'PREAMBLE…'; }
        return;
      }

      if (phase === 'preamble') {
        if (preambleDominant) return;                       // still locking
        if (now - preambleStart < 180) { phase = 'search'; els.lock.textContent = 'SEARCHING'; return; }
        // Preamble just ended -> first bit window starts now.
        phase = 'bits'; bitStart = now; bits = []; totalBits = 24; weakBits = 0;
        els.lock.textContent = 'LOCKED ✓';
        logEvent('Preamble locked. Sampling bits at window centers…');
        return;
      }

      if (phase === 'bits') {
        const index = bits.length;
        const centerAt = bitStart + index * bitMs + bitMs / 2;
        if (now < centerAt) return;
        if (now > centerAt + bitMs) { // fell badly behind (tab throttled)
          logEvent('⚠ Lost sync (tab throttled?). Packet dropped.');
          phase = 'search'; els.lock.textContent = 'SEARCHING'; return;
        }
        bits.push(e1 >= e0 ? 1 : 0);
        if (Math.max(e0, e1) < 45) weakBits++;

        if (bits.length === 24) {                            // header complete
          const header = bitsToBytes(bits);
          if (header[2] > MAX_PAYLOAD) {
            logEvent(`⚠ Invalid payload length ${header[2]} — noise, resyncing.`);
            phase = 'search'; els.lock.textContent = 'SEARCHING'; return;
          }
          totalBits = (3 + header[2] + 1) * 8;
        }
        if (bits.length >= totalBits) {
          const packet = bitsToBytes(bits.slice(0, totalBits));
          phase = 'search'; els.lock.textContent = 'SEARCHING';
          handleReceivedPacket(packet, weakBits);
        }
      }
    }, 8);
  }

  function drawSpectrum() {
    const canvas = els.spectrum, g = canvas.getContext('2d');
    const { width: W, height: H } = canvas;
    g.clearRect(0, 0, W, H);
    const bars = [
      { label: '1200', value: state.levels.f0, color: '#22d3ee' },
      { label: '1600', value: state.levels.fp, color: '#fbbf24' },
      { label: '2000', value: state.levels.f1, color: '#34d399' },
    ];
    const barW = W / 5;
    bars.forEach((bar, i) => {
      const x = barW * (i * 1.5 + 0.55);
      const h = Math.max(3, (bar.value / 255) * (H - 46));
      g.fillStyle = '#16263d'; g.fillRect(x, 12, barW, H - 46);
      g.fillStyle = bar.color;
      g.shadowColor = bar.color; g.shadowBlur = bar.value > 70 ? 22 : 0;
      g.fillRect(x, H - 34 - h, barW, h);
      g.shadowBlur = 0;
      g.fillStyle = '#f2f7ff'; g.font = 'bold 17px system-ui'; g.textAlign = 'center';
      g.fillText(bar.label + ' Hz', x + barW / 2, H - 10);
      g.fillText(String(Math.round(bar.value)), x + barW / 2, H - 42 - h);
    });
    // Detection threshold line (energy 70).
    const y = H - 34 - (70 / 255) * (H - 46);
    g.strokeStyle = 'rgba(251,77,109,.8)'; g.setLineDash([6, 5]);
    g.beginPath(); g.moveTo(8, y); g.lineTo(W - 8, y); g.stroke(); g.setLineDash([]);
  }

  /* ------------------------- received -> actions ------------------------- */
  async function handleReceivedPacket(packet, weakBits) {
    const result = decodePacket(packet);
    if (!result.ok) {
      state.stats.crc++; updateStats();
      addLog('error', '⚠ Corrupted packet — CRC-8 failed',
        `<span class="tag">CRC ERROR</span><span>${nowTime()}</span><span>${escapeHtml(result.reason)}</span><span>Move closer / quieter room / Slow mode</span>`);
      logEvent('CRC-8 failed: ' + result.reason);
      return;
    }

    const { messageId, ttl, text } = result;
    const duplicate = state.seenIds.has(messageId);
    state.seenIds.add(messageId);
    state.stats.rx++; updateStats();
    state.lastMessage = text;
    addLog('rx', text,
      `<span class="tag">RECEIVED ✓ CRC OK</span><span>${nowTime()}</span><span>ID ${messageId}</span>` +
      `<span>TTL/hops left ${ttl}</span>${duplicate ? '<span>duplicate (not relayed)</span>' : ''}` +
      `${weakBits ? `<span>${weakBits} weak bits</span>` : ''}`);
    logEvent(`RX "${text}" ID=${messageId} TTL=${ttl}${duplicate ? ' (duplicate)' : ''}`);

    // Visual + haptic alert so a rescue phone in a pocket still notices.
    const flash = $('alertFlash');
    flash.classList.remove('flash'); void flash.offsetWidth; flash.classList.add('flash');
    navigator.vibrate?.([120, 60, 120]);

    // 1) Cloud bridge / store-and-forward queue.
    if (els.bridge.checked) {
      await uploadOrQueue({ messageId, ttl, hops: ttl, text, receivedAt: new Date().toISOString(), source: 'acoustic' });
    }

    // 2) Mesh relay: once only, TTL decremented, after a short guard delay.
    if (els.relay.checked && !duplicate && ttl > 0) {
      logEvent(`Relaying ID=${messageId} in ${RELAY_DELAY_MS} ms with TTL ${ttl - 1}…`);
      setTimeout(async () => {
        if (await transmitPacket(encodePacket(messageId, ttl - 1, text), `relay "${text}"`)) {
          state.stats.relay++; updateStats();
          addLog('relay', text, `<span class="tag">RELAYED</span><span>${nowTime()}</span><span>ID ${messageId}</span><span>TTL ${ttl - 1}</span>`);
        }
      }, RELAY_DELAY_MS);
    }
  }

  /* --------------------- bridge: queue + upload + SSE -------------------- */
  const loadQueue = () => { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch { return []; } };
  const saveQueue = (q) => { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); renderQueueState(); };
  function renderQueueState() {
    const n = loadQueue().length;
    els.queueState.textContent = n ? `QUEUE ${n} PENDING` : 'QUEUE 0';
    els.queueState.className = 'chip' + (n ? ' busy' : '');
  }
  function serverBase() {
    const typed = els.serverUrl.value.trim().replace(/\/+$/, '');
    if (typed) return typed;
    return location.protocol.startsWith('http') ? location.origin : '';
  }

  function renderFeed() {
    const items = [...state.feedItems.values()]
      .sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt)).slice(0, 40);
    if (!items.length) {
      els.feed.innerHTML = '<li class="empty">No server messages yet. Receive one acoustically with the bridge on.</li>';
      return;
    }
    els.feed.innerHTML = items.map((m) => `
      <li class="${m.synced ? '' : 'pending'}">
        <div class="msg-text">${escapeHtml(m.text)}</div>
        <div class="meta">
          <span class="tag ${m.synced ? 'synced' : 'pending'}">${m.synced ? 'SYNCED ✓' : 'PENDING SYNC'}</span>
          <span>ID ${m.messageId}</span><span>hops/TTL ${m.ttl}</span>
          <span>${new Date(m.receivedAt).toLocaleTimeString([], { hour12: false })}</span>
        </div>
      </li>`).join('');
  }
  function upsertFeed(record, synced) {
    const existing = state.feedItems.get(record.messageId);
    state.feedItems.set(record.messageId, { ...existing, ...record, synced: synced || existing?.synced });
    renderFeed();
  }

  async function postToServer(record) {
    const base = serverBase();
    if (!base) throw new Error('no server URL');
    const res = await fetch(base + '/api/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record),
    });
    if (!res.ok) throw new Error('server HTTP ' + res.status);
    return res.json(); // {stored:true} or {stored:false, duplicate:true}
  }

  async function uploadOrQueue(record) {
    upsertFeed(record, false);
    if (!navigator.onLine) {
      const q = loadQueue();
      if (!q.some((m) => m.messageId === record.messageId)) { q.push(record); saveQueue(q); }
      logEvent(`Offline — ID=${record.messageId} saved to store-and-forward queue.`);
      return;
    }
    try {
      const reply = await postToServer(record);
      upsertFeed(record, true);
      logEvent(reply.duplicate
        ? `Server already had ID=${record.messageId} (duplicate dropped).`
        : `Uploaded ID=${record.messageId} to cloud bridge ✓`);
    } catch (err) {
      const q = loadQueue();
      if (!q.some((m) => m.messageId === record.messageId)) { q.push(record); saveQueue(q); }
      logEvent(`Upload failed (${err.message}) — queued for auto-sync.`);
    }
  }

  /** Flush the offline queue. Called on 'online', on a timer, and manually. */
  async function flushQueue() {
    if (!els.bridge.checked || !navigator.onLine) return;
    let queue = loadQueue();
    if (!queue.length) { renderQueueState(); return; }
    logEvent(`Network back — syncing ${queue.length} queued message(s)…`);
    for (const record of [...queue]) {
      try {
        await postToServer(record);
        queue = queue.filter((m) => m.messageId !== record.messageId);
        saveQueue(queue);
        upsertFeed(record, true);
        logEvent(`Synced queued ID=${record.messageId} ✓`);
      } catch (err) {
        logEvent(`Sync paused (${err.message}); ${queue.length} still pending.`);
        break;
      }
    }
    renderQueueState();
  }

  function setBridge(on) {
    els.badgeBridge.textContent = on ? '● BRIDGE ON' : 'BRIDGE OFF';
    els.badgeBridge.className = 'badge' + (on ? ' on' : '');
    state.eventSource?.close(); state.eventSource = null;
    if (!on) { logEvent('Cloud bridge off. Acoustic mode still works fully offline.'); return; }
    const base = serverBase();
    if (!base) { logEvent('⚠ Set a Server URL first (or serve this page from the Node server).'); return; }
    logEvent('Bridge on → ' + base);
    // Restore any queued items into the feed as PENDING SYNC.
    loadQueue().forEach((m) => upsertFeed(m, false));
    flushQueue();
    // Initial snapshot, then live updates over Server-Sent Events.
    fetch(base + '/api/messages').then((r) => r.json())
      .then((list) => { list.forEach((m) => upsertFeed(m, true)); logEvent(`Feed loaded: ${list.length} message(s).`); })
      .catch((err) => logEvent('Feed load failed: ' + err.message));
    state.eventSource = new EventSource(base + '/api/events');
    state.eventSource.addEventListener('message', (event) => {
      try { upsertFeed(JSON.parse(event.data), true); } catch { /* ignore keep-alive */ }
    });
    state.eventSource.onerror = () => logEvent('SSE connection interrupted — browser will auto-reconnect.');
  }

  /* ------------------------------ UI wiring ------------------------------ */
  function refreshCounter() {
    const bytes = new TextEncoder().encode(els.input.value.trim()).length;
    els.counter.textContent = `${bytes} / ${MAX_PAYLOAD} bytes`;
    els.counter.className = bytes > MAX_PAYLOAD ? 'over' : '';
    els.byteFill.style.width = Math.min(100, bytes / MAX_PAYLOAD * 100) + '%';
    els.byteFill.className = bytes > MAX_PAYLOAD ? 'over' : '';
    const encryptedBytes = 25 + bytes + 64; // JSON envelope + AES-GCM tag estimate
    const opticalSec = (600 + encryptedBytes * Number(els.frameSpeed?.value || 150)) *
      Number(els.repeatCount?.value || 1) / 1000;
    els.eta.textContent = `≈ ${opticalSec.toFixed(1)} s light pulse`;
    els.send.disabled = bytes === 0 || bytes > MAX_PAYLOAD || state.transmitting;
    if (els.opticalSend) els.opticalSend.disabled = els.send.disabled;
  }
  els.input.addEventListener('input', refreshCounter);
  els.bitRate.addEventListener('change', () => {
    refreshCounter();
    logEvent(`Bit duration set to ${els.bitRate.value} ms — sender AND receiver must match.`);
  });
  document.querySelectorAll('[data-preset]').forEach((btn) =>
    btn.addEventListener('click', () => { els.input.value = btn.dataset.preset; refreshCounter(); els.input.focus(); }));
  els.send.addEventListener('click', sendMessage);
  els.listen.addEventListener('click', startListening);
  els.relay.addEventListener('change', () => {
    els.badgeRelay.textContent = els.relay.checked ? '● RELAY ON' : 'RELAY OFF';
    els.badgeRelay.className = 'badge' + (els.relay.checked ? ' warn' : '');
    logEvent('Auto-Relay ' + (els.relay.checked ? 'ON (1 hop, duplicates suppressed).' : 'OFF.'));
  });
  els.bridge.addEventListener('change', () => setBridge(els.bridge.checked));
  els.serverUrl.addEventListener('change', () => { if (els.bridge.checked) setBridge(true); });
  $('syncBtn').addEventListener('click', flushQueue);
  $('clearLogBtn').addEventListener('click', () => {
    els.log.innerHTML = '<li class="empty">Log cleared.</li>'; els.console.textContent = '';
  });
  $('copyBtn').addEventListener('click', async () => {
    if (!state.lastMessage) return logEvent('No message to copy yet.');
    await navigator.clipboard?.writeText(state.lastMessage);
    logEvent('Copied last message to clipboard.');
  });
  $('exportBtn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify([...state.feedItems.values()], null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'ghostsignal-messages.json'; a.click();
    URL.revokeObjectURL(a.href);
  });
  $('presentBtn').addEventListener('click', () => document.body.classList.toggle('presenting'));

  /* Speaker+mic self-test: play each protocol tone, watch the analyser. */
  $('selfTestBtn').addEventListener('click', async () => {
    const out = $('selfTestResult');
    if (!state.listening) { out.textContent = 'Start Listening first, then run the self-test.'; return; }
    const ctx = ensureAudio();
    const results = [];
    for (const [name, freq, key] of [['1200 Hz', FREQ_0, 'f0'], ['1600 Hz', FREQ_PREAMBLE, 'fp'], ['2000 Hz', FREQ_1, 'f1']]) {
      scheduleTone(ctx, ctx.destination, freq, ctx.currentTime + 0.05, 0.45, 0.6);
      await new Promise((r) => setTimeout(r, 300));
      results.push(`${name}: ${state.levels[key] > 70 ? 'heard ✓' : 'NOT heard ✗'} (${Math.round(state.levels[key])})`);
      await new Promise((r) => setTimeout(r, 250));
    }
    out.textContent = 'Self-test → ' + results.join(' · ');
    logEvent('Self-test: ' + results.join(' · '));
  });

  /* Network status + automatic store-and-forward sync. */
  function refreshNetBadge() {
    els.badgeNet.textContent = navigator.onLine ? '● ONLINE' : '✈ OFFLINE / AIRPLANE';
    els.badgeNet.className = 'badge ' + (navigator.onLine ? 'on' : 'warn');
  }
  window.addEventListener('online', () => { refreshNetBadge(); logEvent('Network returned.'); flushQueue(); });
  window.addEventListener('offline', () => { refreshNetBadge(); logEvent('Network lost — acoustic mode unaffected, queue armed.'); });
  setInterval(flushQueue, 5000); // belt-and-braces if 'online' is missed

  /* Default server URL: same origin when served by server.js / Render. */
  if (location.protocol.startsWith('http')) els.serverUrl.value = location.origin;

  /* ================= Friends, DTN queue, ChromaPulse optical ============== */
  const IDENTITY_KEY = 'ghostsignal_identity_v2';
  const FRIENDS_KEY = 'ghostsignal_friends_v2';
  const DTN_KEY = 'ghostsignal_dtn_queue_v2';
  const randomCode = () => 'GS-' + [...crypto.getRandomValues(new Uint8Array(9))]
    .map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('').replace(/(.{4})(.{4})(.{4}).*/, '$1-$2-$3');
  const loadJson = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
  const saveJson = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  const bytesToBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
  const base64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  let identity = loadJson(IDENTITY_KEY, null);
  if (!identity?.secret) {
    identity = { name: '', secret: randomCode() };
    saveJson(IDENTITY_KEY, identity);
  }
  let friends = loadJson(FRIENDS_KEY, []);
  let dtnQueue = loadJson(DTN_KEY, []).filter((item) => item.expiresAt > Date.now());

  async function renderFriends() {
    els.identityName.value = identity.name || '';
    els.identitySecret.value = identity.secret;
    const selected = els.recipient.value;
    els.recipient.innerHTML = '<option value="broadcast">Broadcast — anyone with GhostSignal</option>' +
      friends.map((f) => `<option value="${f.id}">🔐 ${escapeHtml(f.name)}</option>`).join('');
    els.recipient.value = [...els.recipient.options].some((o) => o.value === selected) ? selected : 'broadcast';
    if (!friends.length) {
      els.friendsList.innerHTML = '<li class="empty">No friends yet. Exchange codes in person, then add each other.</li>';
      return;
    }
    const rows = [];
    for (const friend of friends) {
      const tag = bytesToHex(await recipientTagForSecret(friend.secret)).slice(0, 8);
      rows.push(`<li><div class="msg-text">${escapeHtml(friend.name)}</div>
        <div class="meta"><span class="tag">TAG ${tag}</span><span>AES-GCM ready</span>
        <span class="mini-actions"><button type="button" data-remove-friend="${friend.id}">Remove</button></span></div></li>`);
    }
    els.friendsList.innerHTML = rows.join('');
    els.friendsList.querySelectorAll('[data-remove-friend]').forEach((btn) => btn.addEventListener('click', async () => {
      friends = friends.filter((f) => f.id !== btn.dataset.removeFriend);
      saveJson(FRIENDS_KEY, friends); await renderFriends(); logEvent('Friend removed.');
    }));
  }

  function renderDtn() {
    dtnQueue = dtnQueue.filter((item) => item.expiresAt > Date.now());
    saveJson(DTN_KEY, dtnQueue);
    els.dtnState.textContent = `${dtnQueue.length} CARRIED`;
    els.dtnState.className = 'chip' + (dtnQueue.length ? ' busy' : '');
    els.dtnList.innerHTML = dtnQueue.length ? dtnQueue.map((item) => {
      const packet = base64ToBytes(item.packet);
      const parsed = parseEncryptedPacket(packet);
      return `<li><div class="msg-text">Encrypted packet #${parsed.messageId}</div>
        <div class="meta"><span class="tag pending">CARRYING</span><span>TTL ${parsed.ttl}</span>
        <span>tag ${parsed.recipientTagHex.slice(0, 8)}</span><span>${packet.length} bytes</span>
        <span>expires ${new Date(item.expiresAt).toLocaleDateString()}</span></div></li>`;
    }).join('') : '<li class="empty">No carried packets. Valid optical packets for other people land here.</li>';
  }

  function enqueueDtn(packet) {
    const fingerprint = packetFingerprint(packet);
    if (dtnQueue.some((item) => item.fingerprint === fingerprint)) return false;
    dtnQueue.push({
      fingerprint, packet: bytesToBase64(packet), receivedAt: Date.now(),
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, attempts: 0,
    });
    renderDtn();
    return true;
  }

  const opticalTx = new ChromaPulse.Transmitter({
    clockEl: $('opticalClock'),
    cellEls: [$('cell0'), $('cell1'), $('cell2'), $('cell3')],
    statusEl: els.opticalStatus,
    progressEl: els.txFill,
  });
  let wakeLock = null;

  async function transmitOpticalPacket(packet, label) {
    if (state.transmitting) { logEvent('Optical TX busy — wait or cancel.'); return false; }
    state.transmitting = true;
    els.opticalSend.disabled = true; els.send.disabled = true;
    els.txState.textContent = 'LIGHT TX'; els.txState.className = 'chip busy';
    try {
      await opticalTx.transmit(packet, {
        frameMs: Number(els.frameSpeed.value),
        repeats: Number(els.repeatCount.value),
      });
      logEvent(`ChromaPulse TX ${label}: ${packet.length} encrypted bytes, no sound.`);
      return true;
    } catch (err) {
      logEvent('⚠ ' + err.message);
      els.opticalStatus.textContent = err.message.toUpperCase();
      return false;
    } finally {
      state.transmitting = false;
      els.opticalSend.disabled = false; refreshCounter();
      els.txState.textContent = 'IDLE'; els.txState.className = 'chip';
    }
  }

  async function sendOpticalMessage() {
    const text = els.input.value.trim();
    if (!text) { logEvent('Nothing to send — type a message first.'); return; }
    const friend = friends.find((f) => f.id === els.recipient.value);
    const secret = friend ? friend.secret : BROADCAST_SECRET;
    const messageId = Math.floor(Math.random() * 256);
    let packet;
    try {
      packet = await encodeEncryptedPacket({
        messageId, ttl: 3, secret, text,
        sender: identity.name || 'GhostSignal user',
      });
    } catch (err) { logEvent('⚠ ' + err.message); return; }
    state.seenPackets ??= new Set();
    state.seenPackets.add(packetFingerprint(packet));
    if (await transmitOpticalPacket(packet, friend ? `to ${friend.name}` : 'broadcast')) {
      state.stats.tx++; updateStats(); state.lastMessage = text;
      addLog('tx', text, `<span class="tag">LIGHT SENT</span><span>${nowTime()}</span><span>ID ${messageId}</span>` +
        `<span>${friend ? '🔐 ' + escapeHtml(friend.name) : 'broadcast'}</span><span>${packet.length} encrypted bytes</span>`);
    }
  }

  async function handleOpticalPacket(packet, confidence) {
    const parsed = parseEncryptedPacket(packet);
    if (!parsed.ok) {
      state.stats.crc++; updateStats();
      addLog('error', '⚠ Optical packet rejected', `<span class="tag">CRC ERROR</span><span>${nowTime()}</span><span>${escapeHtml(parsed.reason)}</span>`);
      logEvent('Optical CRC-8 failed: ' + parsed.reason);
      return;
    }
    state.seenPackets ??= new Set();
    const fingerprint = packetFingerprint(packet);
    const duplicate = state.seenPackets.has(fingerprint);
    state.seenPackets.add(fingerprint);
    state.stats.rx++; updateStats();

    // Friends inbox matcher: identity code, every friend code, then broadcast.
    const candidates = [
      { label: 'for you', secret: identity.secret },
      ...friends.map((f) => ({ label: `shared with ${f.name}`, secret: f.secret })),
      { label: 'broadcast', secret: BROADCAST_SECRET },
    ];
    let decrypted = null, matched = null;
    for (const candidate of candidates) {
      const result = await decryptEncryptedPacket(packet, candidate.secret);
      if (result.ok) { decrypted = result; matched = candidate; break; }
    }

    const carried = !duplicate && parsed.ttl > 0 ? enqueueDtn(packet) : false;
    if (decrypted) {
      state.lastMessage = decrypted.text;
      addLog('rx', decrypted.text,
        `<span class="tag">🔐 DECRYPTED · ${escapeHtml(matched.label)}</span><span>${nowTime()}</span>` +
        `<span>from ${escapeHtml(decrypted.sender || 'unknown')}</span><span>ID ${parsed.messageId}</span>` +
        `<span>TTL ${parsed.ttl}</span><span>confidence ${Math.round(confidence * 100)}%</span>`);
      logEvent(`Optical RX decrypted "${decrypted.text}" (${matched.label}).`);
      const flash = $('alertFlash');
      flash.classList.remove('flash'); void flash.offsetWidth; flash.classList.add('flash');
      navigator.vibrate?.([100, 50, 100]);
      if (els.bridge.checked) {
        await uploadOrQueue({
          messageId: parsed.messageId, ttl: parsed.ttl, hops: parsed.ttl,
          text: decrypted.text, receivedAt: new Date().toISOString(), source: 'chromapulse',
        });
      }
    } else {
      addLog('relay', `Encrypted packet #${parsed.messageId}`,
        `<span class="tag pending">${carried ? 'DTN CARRIED' : 'NOT FOR YOU'}</span><span>${nowTime()}</span>` +
        `<span>tag ${parsed.recipientTagHex.slice(0, 8)}</span><span>TTL ${parsed.ttl}</span>` +
        `<span>confidence ${Math.round(confidence * 100)}%</span>`);
      logEvent(`Optical packet carried for tag ${parsed.recipientTagHex.slice(0, 8)}; no matching friend key.`);
    }

    if (els.relay.checked && carried && parsed.ttl > 0) {
      logEvent('Auto-carry armed. Use “Forward next packet” when the next device is facing this screen.');
    }
  }

  const opticalRx = new ChromaPulse.Receiver({
    videoEl: els.cameraVideo,
    canvasEl: els.opticalCanvas,
    onPacket: handleOpticalPacket,
    onStatus: (text, locked) => {
      els.calibrationPill.textContent = locked ? 'CALIBRATION LOCKED ✓' : text;
      els.calibrationPill.classList.toggle('locked', locked);
      els.rxState.textContent = locked ? 'OPTICAL LOCK' : 'CAMERA ON';
      els.rxState.className = 'chip' + (locked ? ' live' : ' busy');
      els.lock.textContent = locked ? 'LOCKED ✓' : 'CALIBRATING';
    },
    onProgress: (done, total, confidence) => {
      els.opticalProgress.textContent = total ? `${done}/${total} bytes` : `${done} bytes`;
      els.opticalConfidence.textContent = done ? `${Math.round(confidence * 100)}%` : '—';
    },
  });
  let cameraOn = false, torchOn = false;

  els.opticalSend.addEventListener('click', sendOpticalMessage);
  els.opticalCancel.addEventListener('click', () => opticalTx.cancel());
  $('fullscreenBtn').addEventListener('click', async () => {
    try { await $('opticalBox').requestFullscreen(); } catch { logEvent('Fullscreen is not available in this browser.'); }
  });
  $('wakeBtn').addEventListener('click', async () => {
    try {
      if (wakeLock) { await wakeLock.release(); wakeLock = null; logEvent('Screen wake lock off.'); }
      else { wakeLock = await navigator.wakeLock.request('screen'); logEvent('Screen will stay awake during pulses.'); }
    } catch { logEvent('Wake Lock is not available in this browser.'); }
  });
  els.camera.addEventListener('click', async () => {
    try {
      if (cameraOn) {
        opticalRx.stop(); cameraOn = false; torchOn = false;
        els.camera.textContent = 'Start Camera Receiver'; els.camera.classList.remove('listening');
        els.rxState.textContent = 'CAMERA OFF'; els.rxState.className = 'chip';
        els.badgeMic.textContent = 'CAMERA OFF'; els.badgeMic.className = 'badge';
        els.calibrationPill.textContent = 'CALIBRATION WAITING'; els.calibrationPill.classList.remove('locked');
      } else {
        await opticalRx.start(); cameraOn = true;
        els.camera.textContent = 'Stop Camera Receiver'; els.camera.classList.add('listening');
        els.badgeMic.textContent = '● CAMERA ON'; els.badgeMic.className = 'badge on';
        logEvent('Rear camera on. Align the sender white box inside the guide.');
      }
    } catch (err) {
      logEvent('⚠ Camera blocked: ' + err.message + ' (HTTPS or localhost required)');
      els.rxState.textContent = 'CAMERA BLOCKED';
    }
  });
  $('torchBtn').addEventListener('click', async () => {
    try { torchOn = !torchOn; await opticalRx.setTorch(torchOn); logEvent('Torch ' + (torchOn ? 'on.' : 'off.')); }
    catch (err) { torchOn = false; logEvent('⚠ ' + err.message); }
  });

  els.identityName.addEventListener('change', () => {
    identity.name = els.identityName.value.trim(); saveJson(IDENTITY_KEY, identity); logEvent('Identity name saved.');
  });
  $('copyIdentityBtn').addEventListener('click', async () => {
    await navigator.clipboard?.writeText(identity.secret); logEvent('Your GhostSignal code copied. Share it in person only.');
  });
  $('regenIdentityBtn').addEventListener('click', async () => {
    identity.secret = randomCode(); saveJson(IDENTITY_KEY, identity); await renderFriends();
    logEvent('New identity code generated. Friends must add the new code.');
  });
  $('addFriendBtn').addEventListener('click', async () => {
    const name = els.friendName.value.trim(), secret = els.friendSecret.value.trim();
    if (!name || !secret) { logEvent('⚠ Friend name and code are both required.'); return; }
    friends.push({ id: crypto.randomUUID?.() || String(Date.now()), name, secret });
    saveJson(FRIENDS_KEY, friends);
    els.friendName.value = ''; els.friendSecret.value = '';
    await renderFriends(); logEvent(`Friend ${name} added. Matching packets will decrypt automatically.`);
  });
  $('forwardDtnBtn').addEventListener('click', async () => {
    const item = dtnQueue.find((entry) => parseEncryptedPacket(base64ToBytes(entry.packet)).ttl > 0);
    if (!item) { logEvent('DTN queue has no forwardable packet.'); return; }
    const packet = base64ToBytes(item.packet);
    packet[3] -= 1; // TTL
    packet[packet.length - 1] = crc8(packet.subarray(0, packet.length - 1));
    if (await transmitOpticalPacket(packet, `DTN forward #${packet[2]}`)) {
      item.attempts++; item.packet = bytesToBase64(packet);
      if (packet[3] === 0) dtnQueue = dtnQueue.filter((entry) => entry !== item);
      renderDtn(); state.stats.relay++; updateStats();
      addLog('relay', `Forwarded encrypted packet #${packet[2]}`,
        `<span class="tag">DTN FORWARDED</span><span>${nowTime()}</span><span>TTL ${packet[3]}</span>`);
    }
  });
  $('clearDtnBtn').addEventListener('click', () => { dtnQueue = []; renderDtn(); logEvent('DTN carry queue cleared.'); });

  renderFriends(); renderDtn();
  els.badgeRelay.textContent = els.relay.checked ? '● CARRY ON' : 'RELAY OFF';
  els.badgeRelay.className = 'badge' + (els.relay.checked ? ' warn' : '');

  /* PWA: cache the app shell so it opens with zero network after first load. */
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js')
      .then(() => logEvent('Offline shell cached (PWA service worker active).'))
      .catch((err) => logEvent('Service worker not registered: ' + err.message));
  }

  refreshCounter(); refreshNetBadge(); renderQueueState(); drawSpectrum(); updateStats();
  loadQueue().forEach((m) => upsertFeed(m, false));
  els.frameSpeed.addEventListener('change', refreshCounter);
  els.repeatCount.addEventListener('change', refreshCounter);
  refreshCounter();
  logEvent('GhostSignal ChromaPulse ready. Receiver: Start Camera. Sender: Transmit Light Pulse.');
}
