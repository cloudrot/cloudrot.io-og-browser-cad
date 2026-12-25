const $ = (id) => document.getElementById(id);

const post = (path, data) =>
  fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

function say(id, text, tone = "") {
  $(id).textContent = text;
  $(id).className = `status ${tone}`;
}

function emailForm(formId, statusId, path, extra, done) {
  $(formId)?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const response = await post(path, { ...Object.fromEntries(new FormData(form)), ...extra() });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      say(statusId, done, "good");
      form.reset();
    } catch (error) {
      say(statusId, error instanceof TypeError ? "No connection. Try again." : error.message, "bad");
    }
    button.disabled = false;
  });
}

const params = new URLSearchParams(location.search);
const source = params.get("ref") ?? params.get("utm_source") ?? "direct";
let lastSite = "";
emailForm("join", "joined", "/api/waitlist", () => ({ site: lastSite, source }), "You’re on the list.");
emailForm("leave", "left", "/api/waitlist/remove", () => ({}), "Done. That address isn’t on our list.");

$("scan")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  const site = $("url").value.trim();
  if (!site) return $("url").focus();
  button.disabled = true;
  say("status", "Loading the page…");
  const state = reset();
  try {
    const response = await post("/api/scan", { url: site, source });
    if (!response.ok) throw new Error((await response.json()).error);
    lastSite = site;
    await readLines(response.body, (item) => handle(item, state));
    if (!state.finished) throw new Error("The check was cut short. Try again.");
  } catch (error) {
    say("status", error instanceof TypeError ? "No connection. Try again." : error.message, "bad");
  }
  button.disabled = false;
});

async function readLines(stream, onItem) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (rest + value).split("\n");
    rest = lines.pop();
    for (const line of lines) if (line) onItem(JSON.parse(line));
  }
}

function reset() {
  $("report").hidden = true;
  $("more").hidden = true;
  $("more").open = false;
  $("bad").replaceChildren();
  $("rest").replaceChildren();
  $("limits").textContent = "";
  fact("links", "Checking…", "soft");
  fact("certificate", "Checking…", "soft");
  fact("domain", "Checking…", "soft");
  return { checked: 0, total: 0, found: 0, dead: 0, failing: 0, unsure: 0, ok: 0, problem: null, finished: false };
}

function fact(name, text, tone, note) {
  const box = $(`f-${name}`);
  box.className = tone;
  box.textContent = text;
  if (note) {
    const small = document.createElement("small");
    small.textContent = note;
    box.append(small);
  }
}

function expiry(name, item) {
  if (!item.expires) return fact(name, "Unknown", "soft", item.note);
  const days = Math.floor((new Date(item.expires) - Date.now()) / 86400000);
  const date = new Date(item.expires).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  if (days < 0) return fact(name, "Expired", "bad", date);
  fact(name, days === 1 ? "1 day left" : `${days} days left`, days < 14 ? "bad" : days < 30 ? "warn" : "ok", `Expires ${date}`);
}

const TONE = { dead: "bad", failing: "warn", unsure: "soft", ok: "ok" };

function handle(item, state) {
  if (item.type === "error") throw new Error(item.message);
  if (item.type === "page") {
    $("report").hidden = false;
    state.total = item.checking;
    state.found = item.found;
    state.problem = item.problem;
    say("status", item.problem ?? (item.checking ? `Checking ${item.checking} links…` : "Finishing up…"), item.problem ? "bad" : "");
  }
  if (item.type === "certificate" || item.type === "domain") expiry(item.type, item);
  if (item.type === "link") {
    state.checked++;
    state[item.state]++;
    const row = document.createElement("li");
    const link = document.createElement("a");
    const note = document.createElement("span");
    row.className = item.state;
    link.href = item.url;
    link.rel = "noopener nofollow";
    link.target = "_blank";
    link.textContent = item.url.replace(/^https?:\/\//, "");
    note.className = TONE[item.state];
    note.textContent = (item.kind === "image" ? "Image: " : "") + item.note;
    row.append(link, note);
    $(item.state === "dead" || item.state === "failing" ? "bad" : "rest").append(row);
    fact("links", `${state.checked} of ${state.total}`, "soft", "checked so far");
  }
  if (item.type === "done") finish(state);
}

function finish(state) {
  state.finished = true;
  if (state.problem) return fact("links", "Not checked", "soft");
  const bad = state.dead + state.failing;
  const unsure = state.unsure ? `${state.unsure} we couldn’t verify` : "";
  if (!state.total) fact("links", "None found", "soft", "The page may build its links with JavaScript.");
  else if (state.dead) fact("links", `${state.dead} dead`, "bad", [state.failing && `${state.failing} failing`, unsure].filter(Boolean).join(", "));
  else if (state.failing) fact("links", `${state.failing} failing`, "warn", unsure);
  else if (state.ok) fact("links", "No dead links", "ok", unsure);
  else fact("links", "Unknown", "soft", unsure);
  const rest = state.total - bad;
  if (rest) {
    $("more").hidden = false;
    $("more").querySelector("summary").textContent = `Show the other ${rest}`;
  }
  const part = state.found > state.total ? ` It checked the first ${state.total} of ${state.found} links.` : "";
  $("limits").textContent = `The free check looks at one page.${part}`;
  say("status", "Done.");
}
