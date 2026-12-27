/* GhostSignal unit tests — packet layer only, no browser needed.
   Run: npm test   (or: node test.js) */
'use strict';

const assert = require('assert');
const { crc8, encodePacket, decodePacket, bytesToBits, bitsToBytes } = require('./app.js');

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

console.log(`\nAll ${passed} tests passed.`);
