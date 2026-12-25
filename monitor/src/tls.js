// Workers can't read a server's certificate, so this starts a TLS 1.2 handshake
// by hand: there the certificate is sent in the clear. Nothing is encrypted and
// the connection is dropped once the expiry date has been read.
const u16 = (n) => [n >> 8, n & 255];
const vec = (bytes) => [...u16(bytes.length), ...bytes];
const ext = (type, body) => [...u16(type), ...vec(body)];

export function clientHello(host) {
  const name = [...new TextEncoder().encode(host)];
  const ciphers = [0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0xc013, 0xc014, 0x009c, 0x009d, 0x002f, 0x0035];
  const signatures = [0x0403, 0x0503, 0x0603, 0x0804, 0x0805, 0x0806, 0x0401, 0x0501, 0x0601, 0x0201];
  const extensions = [
    ...ext(0, vec([0, ...vec(name)])),
    ...ext(10, vec([0x001d, 0x0017, 0x0018].flatMap(u16))),
    ...ext(11, [1, 0]),
    ...ext(13, vec(signatures.flatMap(u16))),
  ];
  const body = [3, 3, ...crypto.getRandomValues(new Uint8Array(32)), 0, ...vec(ciphers.flatMap(u16)), 1, 0, ...vec(extensions)];
  const handshake = [1, 0, ...u16(body.length), ...body];
  return new Uint8Array([22, 3, 1, ...vec(handshake)]);
}

// Returns the leaf certificate (DER), null if more bytes are needed, or throws.
export function findCertificate(bytes) {
  const handshake = [];
  for (let i = 0; i + 5 <= bytes.length; ) {
    const length = (bytes[i + 3] << 8) | bytes[i + 4];
    if (bytes[i] !== 22) throw new Error("no TLS 1.2 certificate");
    if (i + 5 + length > bytes.length) break;
    handshake.push(...bytes.subarray(i + 5, i + 5 + length));
    i += 5 + length;
  }
  const u24 = (at) => (handshake[at] << 16) | (handshake[at + 1] << 8) | handshake[at + 2];
  for (let i = 0; i + 4 <= handshake.length; ) {
    const length = u24(i + 1);
    if (i + 4 + length > handshake.length) return null;
    if (handshake[i] === 11) return new Uint8Array(handshake.slice(i + 10, i + 10 + u24(i + 7)));
    i += 4 + length;
  }
  return null;
}

function der(bytes, at) {
  let length = bytes[at + 1];
  let start = at + 2;
  if (length & 128) {
    const count = length & 127;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[start++];
  }
  if (!(start + length <= bytes.length)) throw new Error("bad certificate");
  return { tag: bytes[at], start, end: start + length };
}

export function certificateExpiry(cert) {
  let at = der(cert, der(cert, 0).start).start; // Certificate > TBSCertificate
  if (cert[at] === 0xa0) at = der(cert, at).end; // version
  for (let i = 0; i < 3; i++) at = der(cert, at).end; // serial, signature, issuer
  const notBefore = der(cert, der(cert, at).start);
  const notAfter = der(cert, notBefore.end);
  const text = new TextDecoder().decode(cert.subarray(notAfter.start, notAfter.end));
  const full = notAfter.tag === 23 ? (Number(text.slice(0, 2)) < 50 ? "20" : "19") + text : text;
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(full);
  if (!m) throw new Error("bad certificate date");
  return new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}
