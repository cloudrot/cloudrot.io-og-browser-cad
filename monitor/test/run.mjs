// node test/run.mjs : runs the real Worker in workerd against a simulated internet.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { clientHello, findCertificate, certificateExpiry } from "../src/tls.js";

const root = new URL("..", import.meta.url).pathname;
const test = async (name, fn) => { await fn(); console.log("ok -", name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- certificate reader against a real OpenSSL server
const dir = mkdtempSync(join(tmpdir(), "cert-"));
async function readFrom(port) {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const socket = net.connect(port, "127.0.0.1", () => socket.write(clientHello("site.example")));
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      try { const cert = findCertificate(bytes); if (cert) { resolve(certificateExpiry(cert)); socket.destroy(); } } catch (e) { reject(e); socket.destroy(); }
    });
    socket.on("close", () => reject(new Error("closed")));
    socket.on("error", reject);
  });
}
for (const [port, kind, args] of [[45101, "rsa:2048", []], [45102, "ec", ["-pkeyopt", "ec_paramgen_curve:prime256v1"]]]) {
  const [key, crt] = [join(dir, `${port}.key`), join(dir, `${port}.crt`)];
  execFileSync("openssl", ["req", "-x509", "-newkey", kind, ...args, "-nodes", "-keyout", key, "-out", crt, "-days", "41", "-subj", "/CN=site.example"], { stdio: "ignore" });
  const real = new Date(execFileSync("openssl", ["x509", "-enddate", "-noout", "-in", crt]).toString().trim().split("=")[1]);
  const server = spawn("openssl", ["s_server", "-accept", String(port), "-key", key, "-cert", crt, "-quiet"], { stdio: "ignore" });
  await sleep(500);
  await test(`certificate expiry matches openssl (${kind})`, async () => assert.equal((await readFrom(port)).getTime(), real.getTime()));
  server.kill();
}
{
  const server = spawn("openssl", ["s_server", "-accept", "45103", "-key", join(dir, "45101.key"), "-cert", join(dir, "45101.crt"), "-quiet", "-tls1_3"], { stdio: "ignore" });
  await sleep(500);
  await test("TLS 1.3-only server is reported as unreadable", () => assert.rejects(readFrom(45103)));
  server.kill();
}
rmSync(dir, { recursive: true });

// ---- simulated internet
const seen = [];
const many = Array.from({ length: 60 }, (_, i) => `<a href="/p${i}">x</a>`).join("");
const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const routes = {
  "https://good.com/": () => html(`<a href="/ok">a</a><a href="/ok#part">same</a><a href="/gone">b</a><a href="/q?a=1&amp;b=2">c</a>
    <a href="mailto:a@b.c">m</a><a href="http://127.0.0.1/x">ip</a><a href="http://localhost/x">l</a><a href="http://good.com:8080/">port</a>
    <a href="https://nodomain.com/">d</a><a href="https://blocked.com/">e</a><a href="/broken">f</a><a href="/headless">g</a>
    <a href="/busy">z</a><a href="/moved">h</a><a href="/toprivate">i</a><a href="/loop">j</a><img src="/missing.png">`),
  "https://good.com/ok": () => new Response("ok"),
  "https://good.com/q?a=1&b=2": () => new Response("ok"),
  "https://good.com/broken": () => new Response("x", { status: 500 }),
  "https://good.com/busy": () => new Response(null, { status: 503 }),
  "https://good.com/headless": (m) => new Response(m === "HEAD" ? null : "ok", { status: m === "HEAD" ? 405 : 200 }),
  "https://good.com/moved": () => new Response(null, { status: 301, headers: { location: "/gone" } }),
  "https://good.com/toprivate": () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }),
  "https://good.com/loop": () => new Response(null, { status: 302, headers: { location: "/loop" } }),
  "https://nodomain.com/": (m) => new Response(m === "HEAD" ? null : "error code: 1016", { status: 530 }),
  "https://blocked.com/": () => new Response(null, { status: 403 }),
  "https://big.com/": () => html(many),
  "https://denied.com/": () => new Response("no", { status: 403 }),
  "https://pdf.com/": () => new Response("x", { headers: { "content-type": "application/pdf" } }),
  "https://inward.com/": () => new Response(null, { status: 302, headers: { location: "http://10.0.0.1/" } }),
  "https://www.shop.co.uk/": () => html("<p>none</p>"),
  "https://data.iana.org/rdap/dns.json": () => Response.json({ services: [[["com"], ["https://rdap.com/v1/"]], [["uk"], ["https://rdap.uk"]]] }),
  "https://rdap.com/v1/domain/good.com": () => Response.json({ events: [{ eventAction: "expiration", eventDate: "2030-01-02T00:00:00Z" }] }),
  "https://rdap.uk/domain/shop.co.uk": () => Response.json({ events: [{ eventAction: "expiration", eventDate: "2029-01-02T00:00:00Z" }] }),
};
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: [{ type: "ESModule", path: "worker.js", contents: readFileSync(`${root}src/worker.js`, "utf8") }, { type: "ESModule", path: "tls.js", contents: readFileSync(`${root}src/tls.js`, "utf8") }],
  compatibilityDate: "2026-12-01",
  d1Databases: ["DB"],
  ratelimits: { LIMITER: { namespace_id: "1001", simple: { limit: 6, period: 60 } } },
  serviceBindings: { ASSETS: () => new Response("asset") },
  outboundService: (request) => {
    seen.push(`${request.method} ${request.url}`);
    return routes[request.url]?.(request.method) ?? new Response(null, { status: 404 });
  },
}));
const db = await mf.getD1Database("DB");
for (const sql of readFileSync(`${root}schema.sql`, "utf8").split(";").filter((s) => s.trim())) await db.prepare(sql).run();
let visitor = 0;
const call = (path, body, headers = {}) => mf.dispatchFetch(`https://cloudrot.io${path}`, {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { origin: "https://cloudrot.io", "content-type": "application/json", "cf-connecting-ip": `1.1.1.${++visitor}`, ...headers },
});
async function scan(url) {
  seen.length = 0;
  const response = await call("/api/scan", { url });
  assert.equal(response.status, 200, await (response.ok ? "" : response.text()));
  return (await response.text()).trim().split("\n").map((l) => JSON.parse(l));
}

await test("classifies every kind of link", async () => {
  const events = await scan("good.com");
  const states = Object.fromEntries(events.filter((e) => e.type === "link").map((e) => [e.url.replace("https://good.com", ""), e.state]));
  assert.deepEqual(states, {
    "/ok": "ok", "/gone": "dead", "/q?a=1&b=2": "ok", "https://nodomain.com/": "dead", "https://blocked.com/": "unsure",
    "/broken": "failing", "/busy": "unsure", "/headless": "ok", "/moved": "dead", "/toprivate": "unsure", "/loop": "unsure", "/missing.png": "dead",
  });
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.find((e) => e.type === "domain").expires, "2030-01-02T00:00:00.000Z");
});
await test("never contacts private addresses", () => assert.ok(!seen.some((s) => /127\.0|localhost|169\.254|10\.0|8080/.test(s)), seen.join()));
await test("caps links and outgoing requests", async () => {
  const events = await scan("https://big.com/");
  assert.equal(events[0].found ?? events.find((e) => e.type === "page").found, 60);
  assert.equal(events.filter((e) => e.type === "link").length, 25);
  assert.ok(seen.length <= 45, String(seen.length));
  assert.equal(events.at(-1).type, "done");
});
await test("explains pages it can't read", async () => {
  for (const [url, text] of [["denied.com", /error 403/], ["pdf.com", /isn't a web page/], ["inward.com", /can't check/], ["https://nodomain.com", /doesn't point/]]) {
    assert.match((await scan(url)).find((e) => e.type === "page").problem, text);
  }
});
await test("finds expiry for example.co.uk", async () => assert.equal((await scan("www.shop.co.uk")).find((e) => e.type === "domain").name, "shop.co.uk"));
await test("rejects unsafe addresses", async () => {
  for (const url of ["", "localhost", "127.0.0.1", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "ftp://good.com", "good.com:22", "http://a:b@good.com", "x.internal", "cloudrot.io", "www.cloudrot.io", "javascript:alert(1)"]) {
    assert.equal((await call("/api/scan", { url })).status, 400, url);
  }
});
await test("rejects other origins, forms, bad and oversized bodies", async () => {
  assert.equal((await call("/api/waitlist", { email: "a@b.com" }, { origin: "https://evil.com" })).status, 403);
  assert.equal((await call("/api/waitlist", "email=a", { "content-type": "text/plain" })).status, 403);
  assert.equal((await call("/api/waitlist", "{")).status, 400);
  assert.equal((await call("/api/waitlist", "null")).status, 400);
  assert.equal((await call("/api/waitlist", JSON.stringify({ email: "a".repeat(5000) }))).status, 400);
});
await test("waitlist: join once, ignore bots, reject nonsense, leave", async () => {
  const rows = async () => (await db.prepare("select email, site, source from waitlist").all()).results;
  assert.equal((await call("/api/waitlist", { email: " A@B.com ", site: "good.com/x", source: "HN" })).status, 200);
  assert.equal((await call("/api/waitlist", { email: "a@b.com" })).status, 200);
  assert.equal((await call("/api/waitlist", { email: "bot@b.com", company: "x" })).status, 200);
  assert.equal((await call("/api/waitlist", { email: "nope" })).status, 400);
  assert.deepEqual(await rows(), [{ email: "a@b.com", site: "good.com", source: "hn" }]);
  assert.equal((await call("/api/waitlist/remove", { email: "a@b.com" })).status, 200);
  assert.deepEqual(await rows(), []);
});
await test("counts scans by source", async () => {
  await (await call("/api/scan", { url: "pdf.com", source: "reddit" })).text();
  await (await call("/api/scan", { url: "pdf.com", source: "<b>'; drop" })).text();
  const rows = Object.fromEntries((await db.prepare("select source, sum(count) n from scans group by source").all()).results.map((r) => [r.source, r.n]));
  assert.equal(rows.reddit, 1);
  assert.ok(rows.direct >= 8);
  assert.equal(Object.keys(rows).length, 2);
});
await test("limits one visitor", async () => {
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await call("/api/waitlist", { email: "nope" }, { "cf-connecting-ip": "9.9.9.9" })).status);
  assert.deepEqual(codes.slice(-2), [429, 429]);
});
await mf.dispose();
console.log("ALL PASSED");
process.exit(0);
