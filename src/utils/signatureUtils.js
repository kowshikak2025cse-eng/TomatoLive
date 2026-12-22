'use strict';

const crypto = require('crypto');

/**
 * Parses X-Signature header of format: t=<unix_seconds>,v1=<hex_hmac_sha256>
 */
function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') {
    return null;
  }

  const parts = header.split(',').map((p) => p.trim());
  let timestamp = null;
  let signature = null;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value)) return null;
      timestamp = Number.parseInt(value, 10);
    } else if (key === 'v1') {
      if (!/^[a-fA-F0-9]{64}$/.test(value)) return null;
      signature = value.toLowerCase();
    }
  }

  if (timestamp === null || !signature) {
    return null;
  }

  return { timestamp, signature };
}

/**
 * Computes HMAC-SHA256(secret, "<t>.<rawBody>") in lowercase hex.
 */
function computeWebhookSignature(secret, timestamp, rawBody) {
  const payload = `${timestamp}.${rawBody}`;
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

/**
 * Builds the X-Signature header value (helper for tests, simulator, and docs).
 */
function signWebhookPayload(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = computeWebhookSignature(secret, timestamp, rawBody);
  return `t=${timestamp},v1=${sig}`;
}

/**
 * Constant-time HMAC verification with replay timestamp tolerance check.
 */
function verifyWebhookSignature({ header, rawBody, secret, toleranceSeconds = 300, nowSeconds }) {
  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' };
  }

  const now = nowSeconds !== undefined ? nowSeconds : Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'TIMESTAMP_EXPIRED', timestamp: parsed.timestamp };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(parsed.signature, 'hex');

  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH', timestamp: parsed.timestamp };
  }

  const isMatch = crypto.timingSafeEqual(expectedBuf, receivedBuf);
  if (!isMatch) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH', timestamp: parsed.timestamp };
  }

  return { valid: true, timestamp: parsed.timestamp };
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

module.exports = {
  parseSignatureHeader,
  computeWebhookSignature,
  signWebhookPayload,
  verifyWebhookSignature,
  sha256Hex,
};
