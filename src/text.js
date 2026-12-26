const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function byteLength(text) {
  return encoder.encode(text).byteLength;
}

/** Truncate on a UTF-8 code point boundary. */
export function truncateUtf8(text, maxBytes) {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false, bytes: bytes.byteLength };
  if (maxBytes <= 0) return { text: '', truncated: true, bytes: 0 };
  let end = maxBytes;
  let out = decoder.decode(bytes.subarray(0, end));
  while (out.endsWith('\uFFFD') && end > 0) {
    end -= 1;
    out = decoder.decode(bytes.subarray(0, end));
  }
  return { text: out, truncated: true, bytes: end };
}

/** Append within a byte budget without splitting a multi-byte character. */
export function appendUtf8(existingBytes, chunk, maxBytes) {
  if (chunk.length === 0) return { text: '', appendedBytes: 0, truncated: false };
  if (existingBytes >= maxBytes) return { text: '', appendedBytes: 0, truncated: true };
  const remaining = maxBytes - existingBytes;
  const bytes = encoder.encode(chunk);
  if (bytes.byteLength <= remaining) return { text: chunk, appendedBytes: bytes.byteLength, truncated: false };
  const cut = truncateUtf8(chunk, remaining);
  return { text: cut.text, appendedBytes: cut.bytes, truncated: true };
}

export function sanitizeLabel(value, fallback = 'workbuddy task', maxChars = 64) {
  const cleaned = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const chars = Array.from(cleaned || fallback);
  return chars.slice(0, maxChars).join('');
}

export function safeToken(value, fallback = 'unknown', maxLength = 48) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(value)) return fallback;
  return value.slice(0, maxLength);
}
