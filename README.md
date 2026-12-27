# 👻 GhostSignal — Acoustic Emergency Messenger

Send short emergency text messages between nearby devices **using audible sound waves**.
No internet, no Wi-Fi, no Bluetooth, no backend required for the acoustic link.
English and Arabic both work (UTF-8).

> **Scenario:** after an earthquake / flood / blackout, networks are down but every
> phone still has a speaker and a microphone. GhostSignal turns them into a modem.

---

## ✨ Features

| Feature | What it does |
|---|---|
| **FSK acoustic modem** | Binary frequency-shift keying over the Web Audio API |
| **CRC-8 verification** | Corrupted packets are rejected with a clear error, never shown as real |
| **Mesh relay (1 hop)** | A phone can re-broadcast a message once (TTL − 1), duplicates suppressed |
| **Live spectrum** | Canvas bars for 1200 / 1600 / 2000 Hz so you can *see* the lock |
| **Signal + channel quality** | STRONG/OK/WEAK and CLEAN/NOISY indicators while receiving |
| **🌉 Acoustic-to-Cloud Bridge** | One device with internet uploads CRC-valid messages to the server; duplicates dropped by `messageId` |
| **🚨 Live Incident Feed** | Server-Sent Events dashboard with hops and `PENDING SYNC` / `SYNCED` badges |
| **Store-and-Forward queue** | Messages heard in airplane mode wait in `localStorage` and auto-sync when the network returns |
| **PWA offline shell** | Service Worker caches the app — after first load it opens with zero network |
| **Extras** | Arabic + English presets, byte counter, speaker/mic self-test, vibration + screen-flash alert, stats, copy/export JSON, presentation mode |

---

## 📡 The acoustic protocol

```
Preamble : 1600 Hz for 360 ms          (receiver timing lock)
Bit 0    : 1200 Hz                     Bit 1 : 2000 Hz
Bit time : 120 ms (Normal)  ·  180 ms (Slow / Noisy Room)

Packet   : [1B message ID][1B TTL/hops][1B payload length ≤ 48]
           [UTF-8 payload bytes][1B CRC-8]
```

- Bits are sent **MSB-first**, one pure sine tone per bit, with a **5 ms gain ramp**
  on every tone so the speaker never clicks.
- CRC-8 uses polynomial `0x07`, init `0x00`, over header + payload.
- A 4-byte message (`HELP`) is 64 bits ≈ **8.0 s on air** at 120 ms/bit
  (360 ms preamble included). Shorter = faster. Max payload is 48 UTF-8 bytes
  (Arabic characters cost 2 bytes each).
- **Sender and receiver must use the same bit-duration setting.**

### How the receiver synchronizes

1. **SEARCH** — poll the `AnalyserNode` (fftSize 2048) every 8 ms, measure energy
   at 1200 / 1600 / 2000 Hz.
2. **LOCK** — a strong, dominant 1600 Hz tone for ≥ 180 ms = preamble.
3. **SYNC** — the moment the preamble ends and a bit tone takes over is `t0`.
4. **SAMPLE** — each bit is read at the **center of its window**, where the tone
   is most stable: `t0 + index × bitMs + bitMs/2`.
5. **DECODE** — after the 3-byte header the length is known, so the receiver
   samples exactly the remaining bits, then verifies **CRC-8** before display.

Microphone is requested raw — `echoCancellation: false`, `noiseSuppression: false`,
`autoGainControl: false` — because browser "enhancements" would erase pure tones.

### Mesh relay

With **Auto-Relay (1 hop)** on, a valid message with `TTL > 0` is re-transmitted
once after 800 ms with `TTL − 1`. A `Set` of seen message IDs guarantees the same
message is never re-broadcast twice (and a phone never relays its own message).

### Bridge + store-and-forward

```
[trapped phone] --sound--> [bridge phone] --HTTPS--> [Render server] --SSE--> [dashboard]
                              │ offline? queue in localStorage, auto-sync on reconnect
```

- `POST /api/messages` — upload; server de-duplicates by `messageId`
  (`{stored:true}` first time, `{stored:false, duplicate:true}` after).
- `GET /api/messages` — snapshot. `GET /api/events` — SSE live feed.
- `GET /api/health` — probe.
- Server storage is **in-memory** (demo scope): restarting clears the feed.

---

## 🚀 Run it

### Option A — full stack locally (frontend + bridge, one command)

```bash
npm install
npm start          # http://localhost:3000
```

Open the page on two devices (or two browser windows). Microphone access needs
**HTTPS or localhost** — that's a browser rule, not ours.

### Option B — frontend only (GitHub Pages)

Deploy `index.html`, `styles.css`, `app.js`, `sw.js`, `manifest.json`, `icon.svg`
to GitHub Pages (HTTPS ✔). The acoustic link works with no server at all.
To use the bridge, paste your Render URL into the **Server URL** field.

### Option C — Render (one service hosts everything)

1. Push this folder to GitHub.
2. Render → **New → Web Service** → connect the repo.
3. Build command: `npm install` · Start command: `npm start`.
4. Render injects `PORT`; `server.js` already reads it. Done — the same URL
   serves the PWA **and** the bridge API over HTTPS.

### Tests

```bash
npm test           # packet / CRC-8 / Arabic round-trip unit tests
```

---

## 🎬 Two-device airplane-mode demo (the money shot)

1. **Before filming:** open the deployed URL once on both phones (this caches the
   PWA shell), allow microphone permission, set both to the same bit duration.
2. Turn **airplane mode ON** on both phones. Reload the page — it still opens
   (service worker). Show the `✈ OFFLINE` badge.
3. Phone B: press **START LISTENING**. Phone A: tap **HELP** → **SEND VIA SOUND**.
   Watch B's 1600 Hz bar spike (preamble lock), then 1200/2000 bars dance per bit.
4. B displays `HELP ✓ CRC OK` with ID + TTL, vibrates, and flashes.
5. **Relay beat:** enable Auto-Relay on B, send from A again — B re-broadcasts
   after 800 ms; a third phone (or A, listening) hears it with TTL 0.
6. **Bridge beat:** enable **Bridge to cloud** on B while still in airplane mode,
   receive a message → it appears as **PENDING SYNC**. Turn airplane mode **off**
   on camera → within a second it flips to **SYNCED ✓** and appears in the
   Live Incident Feed on any dashboard watching the server.
7. **Noise beat (optional):** clap/shout during a transmission → B shows a clear
   `CRC-8 failed` error instead of a fake message. Switch both phones to
   **Slow / Noisy Room (180 ms)** and it gets through.

**Practical tips:** volume near max, phones 0.3–3 m apart, speaker facing the
other phone's mic, quiet room for Normal mode. Keep the receiver tab in the
foreground (background tabs throttle timers and lose sync — the app detects
this and asks for a resend).

---

## 📁 Files

| File | Role |
|---|---|
| `index.html` | Responsive dark emergency UI |
| `styles.css` | High-contrast styling, status badges, presentation mode |
| `app.js` | FSK modem, packet framing, CRC-8, relay, bridge, queue (zero-dependency) |
| `sw.js` + `manifest.json` + `icon.svg` | PWA offline shell |
| `server.js` + `package.json` | Express bridge: dedup upload, SSE feed, static hosting |
| `test.js` | Packet-layer unit tests (`npm test`) |

## ⚠️ Honest limits

- Audible tones are **not private** — anyone in earshot with the app can decode.
  This is an emergency beacon, not encryption.
- Message IDs are 1 byte (0–255), so ID collisions are possible across many
  senders; the server treats the first copy as canonical.
- Range/reliability depend on speaker, mic, and room noise. Slow mode and
  short messages are your friends.
- The server feed is in-memory; use a database before any real deployment.
