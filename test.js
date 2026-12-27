/* GhostSignal unit tests — packet layer only, no browser needed.
   Run: npm test   (or: node test.js) */
'use strict';

const assert = require('assert');
const {
  crc8, encodePacket, decodePacket, bytesToBits, bitsToBytes,
  encodeEncryptedPacket, parseEncryptedPacket, decryptEncryptedPacket, BROADCAST_SECRET,
} = require('./app.js');
const ChromaPulse = require('./optical.js');

let passed = 0;
function check(name, fn) { fn(); passed++; console.log('  ✓', name); }

console.log('GhostSignal packet tests');

check('CRC-8 known vector: "123456789" -> 0xF4', () => {
  assert.strictEqual(crc8(new TextEncoder().encode('123456789')), 0xf4);
});

check('English round-trip HELP', () => {
  const p = encodePacket(42, 1, 'HELP');
  assert.deepStrictEqual([...p.subarray(0, 3)], [42, 1, 4]);
  const d = decodePacket(p);
  assert.deepStrictEqual([d.ok, d.messageId, d.ttl, d.text], [true, 42, 1, 'HELP']);
});

check('Arabic round-trip نجدة', () => {
  const p = encodePacket(7, 0, 'نجدة');
  assert.strictEqual(p[2], 8); // 4 Arabic chars x 2 UTF-8 bytes
  assert.strictEqual(decodePacket(p).text, 'نجدة');
});

check('Mixed Arabic/English round-trip', () => {
  const text = 'SAFE أنا بخير 123';
  assert.strictEqual(decodePacket(encodePacket(9, 1, text)).text, text);
});

check('Exactly 48 bytes accepted, 49 rejected', () => {
  assert.ok(decodePacket(encodePacket(1, 1, 'A'.repeat(48))).ok);
  assert.throws(() => encodePacket(1, 1, 'A'.repeat(49)), /max is 48/);
  assert.throws(() => encodePacket(1, 1, 'ن'.repeat(25)), /max is 48/); // 50 bytes
});

check('Empty message rejected', () => {
  assert.throws(() => encodePacket(1, 1, ''), /empty/);
});

check('Single flipped payload bit fails CRC-8', () => {
  const p = encodePacket(3, 1, 'MEET GATE');
  p[4] ^= 0x01; // simulate acoustic noise flipping one bit
  const d = decodePacket(p);
  assert.strictEqual(d.ok, false);
  assert.match(d.reason, /CRC-8 mismatch/);
});

check('Corrupted length byte is rejected', () => {
  const p = encodePacket(3, 1, 'SAFE');
  p[2] = 60;
  assert.strictEqual(decodePacket(p).ok, false);
});

check('Bits round-trip MSB-first', () => {
  const bytes = new Uint8Array([0x80, 0x01, 0xa5, 0x00, 0xff]);
  assert.deepStrictEqual(bytesToBits(new Uint8Array([0x80])), [1, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual([...bitsToBytes(bytesToBits(bytes))], [...bytes]);
});

check('Full acoustic path simulation: packet -> bits -> bytes -> decode', () => {
  const packet = encodePacket(200, 1, 'قابلني عند البوابة');
  const heard = bitsToBytes(bytesToBits(packet)); // what the receiver samples
  const d = decodePacket(heard);
  assert.deepStrictEqual([d.ok, d.messageId, d.ttl, d.text], [true, 200, 1, 'قابلني عند البوابة']);
});

check('ChromaPulse byte <-> 4 color symbols for all 256 bytes', () => {
  for (let byte = 0; byte < 256; byte++) {
    assert.strictEqual(ChromaPulse.symbolsToByte(ChromaPulse.byteToSymbols(byte)), byte);
  }
  assert.deepStrictEqual(ChromaPulse.byteToSymbols(0b00011011), [0, 1, 2, 3]);
});

check('ChromaPulse nearest-color classifier survives lighting shifts', () => {
  assert.strictEqual(ChromaPulse.classifyColor([205, 82, 70]).bits, 0);
  assert.strictEqual(ChromaPulse.classifyColor([55, 185, 95]).bits, 1);
  assert.strictEqual(ChromaPulse.classifyColor([70, 115, 220]).bits, 2);
  assert.strictEqual(ChromaPulse.classifyColor([220, 175, 35]).bits, 3);
});

(async () => {
  const secret = 'GS-TEST-FRIEND-CODE';
  const packet = await encodeEncryptedPacket({
    messageId: 77, ttl: 3, secret, text: 'SAFE أنا بخير', sender: 'Ahmed',
  });
  const parsed = parseEncryptedPacket(packet);
  assert.deepStrictEqual([parsed.ok, parsed.messageId, parsed.ttl], [true, 77, 3]);
  assert.strictEqual(parsed.recipientTag.length, 8);
  assert.strictEqual(ChromaPulse.expectedPacketLength(packet), packet.length);
  passed++; console.log('  ✓ AES-GCM packet framing + recipientTag + length + CRC-8');

  const opticalBytes = new Uint8Array([...packet].map((byte) =>
    ChromaPulse.symbolsToByte(ChromaPulse.byteToSymbols(byte))));
  const decrypted = await decryptEncryptedPacket(opticalBytes, secret);
  assert.deepStrictEqual([decrypted.ok, decrypted.text, decrypted.sender], [true, 'SAFE أنا بخير', 'Ahmed']);
  passed++; console.log('  ✓ Optical byte path -> Friends AES-GCM decrypt');

  const wrong = await decryptEncryptedPacket(packet, BROADCAST_SECRET);
  assert.strictEqual(wrong.ok, false);
  passed++; console.log('  ✓ Wrong recipient tag cannot decrypt');

  const corrupted = new Uint8Array(packet);
  corrupted[30] ^= 1;
  assert.strictEqual(parseEncryptedPacket(corrupted).ok, false);
  passed++; console.log('  ✓ Corrupted optical packet fails CRC-8');

  console.log(`\nAll ${passed} tests passed.`);
})().catch((err) => { console.error(err); process.exit(1); });
