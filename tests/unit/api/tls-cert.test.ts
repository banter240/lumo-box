/**
 * Self-signed TLS certificate generator (src/api/tls-cert.ts).
 *
 * The cert exists for one purpose: making the proxied web app a secure
 * context on LAN devices (WebCrypto needs https or localhost — see the
 * module header there). What must hold:
 *   - the PEM round-trips through a real X.509 parser (node:crypto)
 *   - loopback names AND the configured host are SANs — including IPv4
 *     literals, where a naive string value made node-forge emit broken
 *     IP entries ("<invalid length>" in openssl; browsers reject those
 *     harder than plain self-signed). IP entries must decode to real
 *     addresses.
 */
import { describe, it, expect } from "vitest";
import { X509Certificate, createHash } from "node:crypto";
import { generateSelfSignedCert } from "../../../src/api/tls-cert.js";

describe("generateSelfSignedCert", () => {
  it("emits PEM cert and key", () => {
    const { cert, key } = generateSelfSignedCert({ host: "192.168.178.69" });
    expect(cert).toMatch(/^-----BEGIN CERTIFICATE-----\r?\n/);
    expect(cert.trimEnd()).toMatch(/-----END CERTIFICATE-----$/);
    expect(key).toMatch(/^-----BEGIN RSA PRIVATE KEY-----\r?\n/);
  });

  it("covers the host and loopbacks as SANs, IPs decoded as bytes", () => {
    const { cert } = generateSelfSignedCert({ host: "192.168.178.69" });
    const parsed = new X509Certificate(cert);
    const alt = parsed.subjectAltName ?? "";
    expect(alt).toContain("DNS:localhost");
    expect(alt).toContain("127.0.0.1");
    // node canonicalizes ::1 to longhand — assert either spelling.
    expect(alt).toMatch(/(::1|0:0:0:0:0:0:0:1)/);
    expect(alt).toContain("192.168.178.69");
    expect(alt).not.toContain("<invalid");
  });

  it("respects extraSans and de-duplicates", () => {
    const { cert } = generateSelfSignedCert({
      host: "127.0.0.1",
      extraSans: ["box.example.lan", "127.0.0.1"],
    });
    const parsed = new X509Certificate(cert);
    expect(parsed.subjectAltName).toContain("box.example.lan");
    // De-duplicated: exactly one 127.0.0.1 entry.
    const occurrences = (parsed.subjectAltName?.match(/127\.0\.0\.1/g) ?? [])
      .length;
    expect(occurrences).toBe(1);
  });

  it("parses cleanly and differs between runs (fresh serials/keys)", () => {
    const { cert: certA } = generateSelfSignedCert({ host: "10.0.0.5" });
    const { cert: certB } = generateSelfSignedCert({ host: "10.0.0.5" });
    const parsedA = new X509Certificate(certA);
    const parsedB = new X509Certificate(certB);
    expect(parsedA.subject).toBe(parsedB.subject);
    // Identical DER would mean a cached/static key or serial — a bug for a
    // self-signed generator (two boxes must never share key material).
    const derA = createHash("sha256").update(parsedA.raw).digest("hex");
    const derB = createHash("sha256").update(parsedB.raw).digest("hex");
    expect(derA).not.toBe(derB);
    expect(parsedA.fingerprint256).toMatch(/^[A-F0-9:]+$/);
  });
});
