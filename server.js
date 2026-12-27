/* ============================================================================
   GhostSignal cloud bridge — Node.js + Express (only dependency)
   ----------------------------------------------------------------------------
   • Serves the static PWA (index.html, app.js, …) so one Render service
     hosts everything over HTTPS.
   • POST /api/messages  — a bridge device uploads a CRC-valid acoustic
     message. Duplicates are dropped by messageId, so two phones hearing
     the same whistle never double-record it.
   • GET  /api/messages  — snapshot of stored messages (newest last).
   • GET  /api/events    — Server-Sent Events live incident feed.
   • GET  /api/health    — uptime probe for Render / demos.
   Storage is in-memory by design (demo scope): a restart clears the feed.
   ============================================================================ */
'use strict';

const path = require('path');
const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;

/** messageId -> record. The Map key IS the de-duplication mechanism. */
const messages = new Map();
/** Live SSE response objects. */
const clients = new Set();

app.use(express.json({ limit: '16kb' }));

/* Allow the GitHub Pages copy of the frontend to use this bridge too. */
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ------------------------------ API ------------------------------------ */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'ghostsignal', messages: messages.size, sseClients: clients.size });
});

app.get('/api/messages', (req, res) => {
  res.json([...messages.values()]);
});

app.post('/api/messages', (req, res) => {
  const { messageId, ttl, hops, text, receivedAt, source } = req.body || {};

  // Validate strictly: this endpoint is public on Render.
  if (!Number.isInteger(messageId) || messageId < 0 || messageId > 255) {
    return res.status(400).json({ error: 'messageId must be an integer 0-255' });
  }
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > 48) {
    return res.status(400).json({ error: 'text must be 1..48 UTF-8 bytes' });
  }
  const ttlValue = Number.isInteger(ttl) ? ttl : (Number.isInteger(hops) ? hops : 0);
  if (ttlValue < 0 || ttlValue > 255) {
    return res.status(400).json({ error: 'ttl/hops must be 0-255' });
  }

  // De-duplication: first bridge device wins, later copies are acknowledged
  // but not stored or re-broadcast.
  if (messages.has(messageId)) {
    return res.json({ stored: false, duplicate: true, messageId });
  }

  const record = {
    messageId,
    ttl: ttlValue,
    hops: ttlValue,
    text,
    receivedAt: typeof receivedAt === 'string' ? receivedAt : new Date().toISOString(),
    storedAt: new Date().toISOString(),
    source: typeof source === 'string' ? source.slice(0, 32) : 'acoustic',
  };
  messages.set(messageId, record);

  // Push to every live incident-feed subscriber.
  const frame = `event: message\ndata: ${JSON.stringify(record)}\n\n`;
  for (const client of clients) client.write(frame);

  console.log(`[bridge] stored ID=${messageId} TTL=${ttlValue} "${text}"`);
  return res.status(201).json({ stored: true, duplicate: false, messageId });
});

/* Server-Sent Events: one long-lived HTTP response per dashboard. */
app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // disable proxy buffering (Render/nginx)
  });
  res.write(': ghostsignal feed connected\n\n');
  clients.add(res);

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
});

/* --------------------------- static PWA -------------------------------- */
app.use(express.static(path.join(__dirname), {
  setHeaders(res, filePath) {
    // The service worker must never be cached by an old deploy.
    if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

app.listen(PORT, () => {
  console.log(`GhostSignal listening on http://localhost:${PORT}`);
});
