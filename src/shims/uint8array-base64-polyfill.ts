/**
 * Base64 <-> Uint8Array conversions shared across the codebase.
 *
 * Aliasing is deliberate: decoding ALIASES the Node Buffer's pooled
 * backing memory (no copy), so decoded views must be treated read-only
 * and never be handed to APIs that transfer/detach the buffer. Callers
 * needing an owned copy should copy explicitly.
 *
 * Also polyfills Uint8Array.fromBase64/toBase64 (ES2024) for upstream
 * Proton code that expects them under Node.js.
 * NOTE: natively supported in Node >=v25.
 */

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(b64, "base64")) as Uint8Array<ArrayBuffer>;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );
}

declare global {
  interface Uint8ArrayConstructor {
    fromBase64(base64: string): Uint8Array<ArrayBuffer>;
  }
  interface Uint8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
    toBase64(): string;
  }
}

if (typeof Uint8Array.fromBase64 !== "function") {
  Uint8Array.fromBase64 = function (base64: string): Uint8Array<ArrayBuffer> {
    return base64ToBytes(base64);
  };
}

if (typeof Uint8Array.prototype.toBase64 !== "function") {
  Uint8Array.prototype.toBase64 = function (): string {
    return bytesToBase64(this);
  };
}
