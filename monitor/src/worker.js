import { connect } from "cloudflare:sockets";
import { clientHello, findCertificate, certificateExpiry } from "./tls.js";

const MAX_LINKS = 25; // the free Workers plan allows 50 outgoing requests per scan
const MAX_REQUESTS = 45;
const MAX_HTML_BYTES = 2_000_000;
const SCAN_MS = 25_000;
const HEADERS = {
  "user-agent": "Mozilla/5.0 (compatible; cloudrot-linkcheck/1.0; +https://cloudrot.io)",
  accept: "text/html,application/xhtml+xml",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method !== "POST") return json({ error: "Use POST." }, 405);
    if (request.headers.get("origin") !== url.origin || !request.headers.get("content-type")?.startsWith("application/json")) {
      return json({ error: "Requests must come from this site." }, 403);
    }
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (!(await env.LIMITER.limit({ key: `ip:${ip}` })).success) {
      return json({ error: "Too many requests. Try again in a minute." }, 429);
    }
    const raw = await request.text();
    let body;
    try {
      body = raw.length <= 4000 ? JSON.parse(raw) : null;
    } catch {}
    if (!body || typeof body !== "object") return json({ error: "That request couldn't be read." }, 400);

    try {
      if (url.pathname === "/api/scan") return await startScan(body, env, ctx, url.hostname);
      if (url.pathname === "/api/waitlist") return await joinWaitlist(body, env);
      if (url.pathname === "/api/waitlist/remove") return await leaveWaitlist(body, env);
    } catch (error) {
      console.error(JSON.stringify({ path: url.pathname, error: String(error?.message ?? error) }));
      return json({ error: "Something went wrong on our side. Try again." }, 500);
    }
    return json({ error: "Not found." }, 404);
  },
};

const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

// ------------------------------------------------------------------ waitlist

function cleanEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>"']+@[^\s@<>"']+\.[a-z0-9-]{2,}$/.test(email) ? email : null;
}

// Which link or ad brought the visitor here (?ref=… or ?utm_source=…).
function cleanSource(value) {
  const source = String(value ?? "").toLowerCase();
  return /^[a-z0-9-]{1,24}$/.test(source) ? source : "direct";
}

async function joinWaitlist(body, env) {
  if (body.company) return json({ ok: true }); // hidden field: only bots fill it in
  const email = cleanEmail(body.email);
  if (!email) return json({ error: "Enter a valid email address." }, 400);
  const site = parseTarget(body.site)?.hostname ?? null;
  await env.DB.prepare("insert into waitlist (email, site, source) values (?, ?, ?) on conflict (email) do nothing").bind(email, site, cleanSource(body.source)).run();
  return json({ ok: true });
}

async function leaveWaitlist(body, env) {
  const email = cleanEmail(body.email);
  if (!email) return json({ error: "Enter a valid email address." }, 400);
  await env.DB.prepare("delete from waitlist where email = ?").bind(email).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------------- scan

const isPublicHost = (host) =>
  host.length <= 253 &&
  /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(host) &&
  !/\.(?:local|localhost|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa)$/.test(host);

const isCheckable = (url) =>
  (url.protocol === "https:" || url.protocol === "http:") && !url.port && !url.username && !url.password && isPublicHost(url.hostname);

export function parseTarget(input) {
  const text = String(input ?? "").trim();
  if (!text || text.length > 2000) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    url.hash = "";
    return isCheckable(url) ? url : null;
  } catch {
    return null;
  }
}

async function startScan(body, env, ctx, ownHost) {
  const target = parseTarget(body.url);
  if (!target) return json({ error: "Enter a public web address, like example.com." }, 400);
  if (target.hostname === ownHost || /(^|\.)cloudrot\.io$/.test(target.hostname)) {
    return json({ error: "We can't scan ourselves from here. Try another site." }, 400);
  }
  if (!(await env.LIMITER.limit({ key: `site:${target.hostname}` })).success) {
    return json({ error: "That site was just checked several times. Try again in a minute." }, 429);
  }
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const send = (event) => writer.write(new TextEncoder().encode(JSON.stringify(event) + "\n"));
  const work = scan(target, send)
    .catch((error) => {
      console.error(JSON.stringify({ path: "scan", error: String(error?.message ?? error) }));
      return send({ type: "error", message: "The check stopped unexpectedly. Try again." });
    })
    .then(() => writer.close())
    .catch(() => {}); // the visitor closed the page
  const count = env.DB.prepare("insert into scans (day, source, count) values (date('now'), ?, 1) on conflict (day, source) do update set count = count + 1")
    .bind(cleanSource(body.source))
    .run()
    .catch((error) => console.error(JSON.stringify({ path: "count", error: String(error?.message ?? error) })));
  ctx.waitUntil(Promise.all([work, count]));
  return new Response(readable, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

async function scan(target, send) {
  const deadline = Date.now() + SCAN_MS;
  const budget = { left: MAX_REQUESTS, take() { return this.left > 0 && Date.now() < deadline && this.left-- > 0; } };

  const page = await loadPage(target, budget);
  const domain = domainExpiry(target.hostname, budget).then((r) => send({ type: "domain", ...r }));
  const cert = certificate(page.url).then((r) => send({ type: "certificate", ...r }));

  await send({ type: "page", url: page.url.href, status: page.status, problem: page.problem, found: page.links.length, checking: Math.min(page.links.length, MAX_LINKS) });
  await Promise.all([domain, cert]);

  const queue = page.links.slice(0, MAX_LINKS);
  const next = async () => {
    for (let link; (link = queue.shift()); ) await send({ type: "link", kind: link.kind, url: link.url, ...(await checkLink(link.url, budget)) });
  };
  await Promise.all(Array.from({ length: 3 }, next)); // more at once makes some servers throttle us
  await send({ type: "done" });
}

const get = (url, method) => fetch(url, { method, redirect: "manual", headers: HEADERS, signal: AbortSignal.timeout(8000) });

function redirectTarget(response, from) {
  const location = response.status >= 300 && response.status < 400 && response.headers.get("location");
  if (!location) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

async function loadPage(target, budget) {
  let url = target;
  const fail = (problem, status = null) => ({ url, status, problem, links: [] });
  for (let hop = 0; hop < 5; hop++) {
    if (!isCheckable(url)) return fail("The page redirects to an address we can't check.");
    if (!budget.take()) break;
    let response;
    try {
      response = await get(url, "GET");
    } catch {
      return fail("We couldn't reach the page.");
    }
    const next = redirectTarget(response, url);
    if (next) {
      await response.body?.cancel();
      url = next;
      continue;
    }
    if (!response.ok) {
      const missing = response.status === 530 && (await response.text()).includes("1016");
      if (!missing && !response.bodyUsed) await response.body?.cancel();
      return missing ? fail("This domain doesn't point to a website.") : fail(`The page answered our checker with error ${response.status}, so we couldn't read its links.`, response.status);
    }
    if (!/html/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return fail("That address isn't a web page.", response.status);
    }
    return { url, status: response.status, problem: null, links: await extractLinks(response, url) };
  }
  return fail("The page redirects too many times.");
}

async function extractLinks(response, pageUrl) {
  let base = pageUrl;
  const links = new Map();
  const add = (kind, value) => {
    if (!value || links.size >= 2000) return;
    try {
      const url = new URL(value.trim().replace(/&(?:amp|#38|#x26);/gi, "&"), base);
      url.hash = "";
      if (isCheckable(url) && url.href !== pageUrl.href && !links.has(url.href)) links.set(url.href, { kind, url: url.href });
    } catch {}
  };
  const reader = new HTMLRewriter()
    .on("base[href]", { element(e) { try { base = new URL(e.getAttribute("href"), pageUrl); } catch {} } })
    .on("a[href]", { element(e) { add("link", e.getAttribute("href")); } })
    .on("img[src]", { element(e) { add("image", e.getAttribute("src")); } })
    .transform(response)
    .body.getReader();
  try {
    for (let size = 0; size < MAX_HTML_BYTES; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
    }
  } catch {} // keep what was found before the page stopped sending
  await reader.cancel().catch(() => {});
  return [...links.values()];
}

// dead = certain. unsure = we couldn't tell, which is not the site's fault.
async function checkLink(href, budget) {
  let url = new URL(href);
  let method = "HEAD";
  for (let step = 0; step < 6; step++) {
    if (!isCheckable(url)) return { state: "unsure", note: "Redirects to an address we can't check" };
    if (!budget.take()) return { state: "unsure", note: "Not checked, limit reached" };
    let response;
    try {
      response = await get(url, method);
    } catch {
      return { state: "unsure", note: "No answer" };
    }
    const next = redirectTarget(response, url);
    if (next) {
      await response.body?.cancel();
      url = next;
      method = "HEAD";
      continue;
    }
    const { status } = response;
    if (status !== 530 || method === "HEAD") await response.body?.cancel();
    if (response.ok) return { state: "ok", note: String(status) };
    if (method === "HEAD" && status !== 429 && status !== 503) {
      method = "GET"; // some servers answer HEAD wrongly
      continue;
    }
    if (status === 404 || status === 410) return { state: "dead", note: `${status} not found` };
    if (status === 530) {
      return (await response.text()).includes("1016") ? { state: "dead", note: "Domain is gone" } : { state: "unsure", note: "No answer" };
    }
    if (status === 503) return { state: "unsure", note: "503, busy or blocks checkers" };
    if (status >= 500) return { state: "failing", note: `${status} server error` };
    return { state: "unsure", note: `${status}, blocks checkers` };
  }
  return { state: "unsure", note: "Too many redirects" };
}

// --------------------------------------------------------- certificate, domain

async function certificate(url) {
  if (url.protocol !== "https:") return { expires: null, note: "The page doesn't use HTTPS." };
  let socket;
  let timer;
  try {
    socket = connect({ hostname: url.hostname, port: 443 });
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 6000); });
    const expires = await Promise.race([timeout, readCertificate(socket, url.hostname)]);
    return { expires: expires.toISOString() };
  } catch {
    // Includes every site behind Cloudflare: Workers may not open sockets to those addresses.
    return { expires: null, note: "This server doesn't let us read it." };
  } finally {
    clearTimeout(timer);
    socket?.close().catch(() => {});
  }
}

async function readCertificate(socket, host) {
  const writer = socket.writable.getWriter();
  await writer.write(clientHello(host));
  const reader = socket.readable.getReader();
  let bytes = new Uint8Array(0);
  while (bytes.length < 65_536) {
    const { done, value } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(bytes.length + value.byteLength);
    joined.set(bytes);
    joined.set(value, bytes.length);
    bytes = joined;
    const cert = findCertificate(bytes);
    if (cert) return certificateExpiry(cert);
  }
  throw new Error("no certificate");
}

async function domainExpiry(host, budget) {
  const labels = host.split(".");
  const tld = labels.at(-1);
  const unknown = { expires: null, note: `We can't read expiry dates for .${tld} domains.` };
  try {
    if (!budget.take()) return unknown;
    const list = await fetch("https://data.iana.org/rdap/dns.json", { cf: { cacheTtl: 86400, cacheEverything: true }, signal: AbortSignal.timeout(6000) });
    const server = (await list.json()).services.find(([tlds]) => tlds.includes(tld))?.[1].find((s) => s.startsWith("https://"));
    if (!server) return unknown;
    for (const count of [2, 3]) { // example.com, then example.co.uk
      if (labels.length < count || !budget.take()) break;
      const name = labels.slice(-count).join(".");
      const answer = await fetch(`${server.replace(/\/?$/, "/")}domain/${name}`, { headers: { accept: "application/rdap+json" }, signal: AbortSignal.timeout(6000) });
      if (!answer.ok) {
        await answer.body?.cancel();
        continue;
      }
      const date = (await answer.json()).events?.find((e) => e.eventAction === "expiration")?.eventDate;
      if (date && !Number.isNaN(Date.parse(date))) return { name, expires: new Date(date).toISOString() };
    }
  } catch {}
  return { expires: null, note: "The registry didn't give us a date." };
}
