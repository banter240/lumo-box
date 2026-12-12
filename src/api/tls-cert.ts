/**
 * Self-signed TLS certificate for LAN-secure-context serving.
 *
 * Why: the proxied Lumo web app is zero-access encrypted end-to-end in the
 * browser (WebCrypto). WebCrypto only exists in SECURE CONTEXTS — https or
 * localhost. Over plain http on a LAN IP every remote device hits the app's
 * "Unsupported browser" wall (crypto.subtle undefined), and there is no
 * browser-side workaround worth asking of every user. Serving https from the
 * box itself fixes it for everyone at once.
 *
 * The cert is generated on first start into config.tls.certFile/keyFile
 * (defaults under the box's data dir): self-signed, CN + SANs = this host
 * plus loopback names, 825-day validity (Apple's accepted maximum for
 * self-signed; Chromium/Firefox accept it either way — the point is the
 * secure context, not a green lock, and the browser's own "proceed" click
 * is the trust decision for a LAN box).
 *
 * Users with a real CA (step-ca, Caddy, pfSense, an bought cert) set
 * tls.certFile/tls.keyFile to their files and we serve those unchanged.
 */
import pkg from "node-forge";
const { pki, md, random, util } = pkg;

export interface TlsCertOptions {
  /** Host name/address the server listens on (for SAN entries). */
  host: string;
  /** Extra SAN entries (host names or IPs) to include. */
  extraSans?: string[];
  /** Days the generated cert stays valid. */
  days?: number;
}

const LOOPBACK_SANS = ["localhost", "127.0.0.1", "::1"];

export function generateSelfSignedCert({
  host,
  extraSans = [],
  days = 825,
}: TlsCertOptions): { cert: string; key: string } {
  const sans = Array.from(
    new Set([...LOOPBACK_SANS, host, ...extraSans]),
  ).filter(Boolean);

  const keyPair = pki.rsa.generateKeyPair({ bits: 2048 });
  const cert = pki.createCertificate();
  cert.publicKey = keyPair.publicKey;
  // Serial from binary bytes — util.bytesToHex beats Bytes.toString (whose
  // typing disagrees on args across @types/node-forge versions).
  cert.serialNumber = util.bytesToHex(random.getBytesSync(16));
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const attrs = [
    { name: "commonName", value: sans[0] },
    { shortName: "OU", value: "lumo-box" },
    { shortName: "O", value: "lumo-box self-signed" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs); // self-signed
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
    {
      name: "extKeyUsage",
      serverAuth: true,
    },
    {
      name: "subjectAltName",
      // Type 2 = DNS (in `value`), type 7 = IP. node-forge parses the IP
      // itself from the `ip` field via util.bytesFromIP — putting it in
      // `value` emits structurally invalid certs (<invalid length> in
      // openssl). IPv6 stays textual; bytesFromIP handles the expansion.
      altNames: sans.map((san) => {
        const bare = san.replace(/^\[|\]$/g, "");
        const isIPv4 = /^\d+\.\d+\.\d+\.\d+$/.test(bare);
        const isIPv6 = bare.includes(":");
        return isIPv4 || isIPv6
          ? { type: 7, ip: bare }
          : { type: 2, value: bare };
      }),
    },
  ]);
  // SHA-256 signature; md.sha1 is the pki default but deprecated everywhere.
  cert.sign(keyPair.privateKey, md.sha256.create());

  return {
    cert: pki.certificateToPem(cert),
    key: pki.privateKeyToPem(keyPair.privateKey),
  };
}
