// Starts the built app on a spare port with an empty database and checks the
// things that must hold: each visitor only sees their own routine, saves are
// validated and cannot overwrite a newer copy, accounts work, and requests
// from other sites are refused. Run `npm run build` first.
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 3299;
const BASE = `http://localhost:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wakeset-smoke-"));
// A stand-in for Anthropic, so key checking is tested without the real service: it accepts one key and rejects the rest.
const GOOD_KEY = "sk-ant-smoke-test-key-0123456789abcdWXYZ";
const OTHER_TOKEN = "odysseus-token-abcdef123456QRST";
let sawNoThink = false;
const models = [];
let slow = 0;
let photosSeen = 0;
let photoModel = "";
let photoMaxTokens;
let mainModelSawPhoto = false;
let describedTo = "";
const bearer = (req) => String(req.headers.authorization ?? "").replace(/^Bearer /, "");
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    // A self-hosted, OpenAI-style model at /other/v1: lists one model, and calls set_routine the first time it is given tools.
    const answer = () => {
    if (req.url.startsWith("/other/v1")) {
      if (bearer(req) !== OTHER_TOKEN) return send(401, { error: "bad token" });
      if (req.url.endsWith("/models")) return send(200, { data: [{ id: "odysseus-1" }] });
      const body = JSON.parse(raw || "{}");
      if (body.model && !req.waited) models.push(body.model);
      // Slow on request, like a small self-hosted model, so that jobs can be caught mid-flight.
      if (slow && !req.waited) { req.waited = true; return void setTimeout(() => answer(), slow); }
      // "stream:" messages are answered the way a streaming server does: a little at a time, as server-sent events.
      const lastSaid = (body.messages ?? []).filter((m) => m.role === "user").at(-1)?.content;
      if (body.stream && typeof lastSaid === "string" && lastSaid.startsWith("stream:")) {
        const toolDone = body.messages.some((m) => m.role === "tool");
        const parts = /tool/.test(lastSaid) && !toolDone
          ? [{ tool_calls: [{ index: 0, id: "call_s", type: "function", function: { name: "log_food", arguments: "" } }] }, { tool_calls: [{ index: 0, function: { arguments: '{"items":[{"name":"Streamed ' } }] }, { tool_calls: [{ index: 0, function: { arguments: 'oats","calories":150}]}' } }] }]
          : [{ content: "<think>let me" }, { content: " see</think>Hello " }, { content: "there, " }, { content: "friend." }];
        res.writeHead(200, { "content-type": "text/event-stream" });
        let n = 0;
        const tick = () => {
          if (n < parts.length) { res.write(`data: ${JSON.stringify({ choices: [{ delta: parts[n++] }] })}\n\n`); return void setTimeout(tick, 350); }
          res.end("data: [DONE]\n\n");
        };
        return tick();
      }
      // "echo:" messages get back the conversation the model was given, to show what a queued or steered message saw.
      const spoken = (body.messages ?? []).filter((m) => m.role !== "system").map((m) => `${m.role}=${typeof m.content === "string" ? m.content : "[parts]"}`);
      if (spoken.some((line) => line.startsWith("user=echo:"))) return send(200, { choices: [{ message: { role: "assistant", content: spoken.at(-1).startsWith("user=echo:") ? `SAW ${spoken.join(" | ")}` : "ok" } }] });
      const used = body.messages?.some((m) => m.role === "tool");
      // What the person said last, and whether a photo came with it.
      const last = body.messages?.filter((m) => m.role === "user").at(-1)?.content;
      const words = Array.isArray(last) ? last.find((part) => part.type === "text")?.text ?? "" : String(last ?? "");
      photosSeen = Array.isArray(last) ? last.filter((part) => part.type === "image_url").length : 0;
      const photo = Array.isArray(last) && last.some((part) => part.type === "image_url" && String(part.image_url?.url).startsWith("data:image/jpeg;base64,"));
      if (body.tools) sawNoThink = String(body.messages?.[0]?.content ?? "").startsWith("/no_think\n");
      if (photo) { photoModel = body.model; photoMaxTokens = body.max_tokens; }
      if (body.model === "odysseus-1" && Array.isArray(last)) mainModelSawPhoto = photo || mainModelSawPhoto;
      if (/described them as follows/.test(words)) describedTo = body.model;
      // A model that can see but cannot call tools: it refuses tool definitions and otherwise describes the photo.
      if (body.model === "vl-notools") return body.tools ? send(400, { error: { message: "this model does not support tools" } }) : send(200, { choices: [{ message: { role: "assistant", content: photo ? "One chicken burrito, about 1 large." : "ok" } }] });
      // Asked to play a text-only model, it answers a photo the way a llama.cpp server with no vision part does.
      if (photo && /text-only/.test(words)) return send(500, { error: { message: "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj", type: "api_error" } });
      const call = (name, args) => send(200, { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
      if (body.tools && !used && /ate/.test(words)) return call("log_food", { items: [{ name: photo ? "Burrito from the photo" : "Two eggs and toast", calories: photo ? 700 : 320, protein_g: 20, portion: "1 plate" }] });
      if (body.tools && !used && /I am 30/.test(words)) return call("update_profile", { sex: "male", age: 30, height_in: 70, weight_lb: 180 });
      if (body.tools && !used && /target/.test(words)) return call("set_target_weight", { pounds: 90 });
      if (body.tools && !used) return call("set_routine", { routine: { name: "From Odysseus", days: [{ short: "Full", title: "Full body", time: "~20 min", focus: "", blocks: [{ title: "Main", how: "3 rounds.", superset: true, exercises: [{ name: "Push-ups", sets: "3 × 10" }] }] }] } });
      return send(200, { choices: [{ message: { role: "assistant", content: used ? "Done. I wrote a one-day routine." : "ok" } }] });
    }
    };
    if (req.url.startsWith("/other/v1")) return answer();
    const ok = [req.headers["x-api-key"], bearer(req)].includes(GOOD_KEY);
    send(ok ? 200 : 401, ok ? { id: "claude-opus-5-5", type: "model", display_name: "Claude", created_at: "2026-01-01T00:00:00Z" } : { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
  });
});
await new Promise((resolve) => fake.listen(3298, resolve));

// Started in its own process group, so stopping it at the end also stops the worker it starts.
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(PORT)], { env: { ...process.env, WAKESET_DATA_DIR: dir, ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "http://localhost:3298", WAKESET_ALLOW_URL_PREFIX: "http://localhost:3298/other" }, stdio: "pipe", detached: true });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
  if (!ok) failed++;
};

/** A visitor: remembers its cookie between calls, like a browser. */
function visitor() {
  let cookie = "";
  const call = async (method, route, body, headers = {}) => {
    const res = await fetch(`${BASE}/api/${route}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0].endsWith("=") ? "" : set.split(";")[0];
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { call, get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}

/** Sends a message to the assistant and waits for its background job, giving back what a waiting page would end up with. */
async function ask(who, payload) {
  const started = await who.call("POST", "chat", payload);
  if (started.status !== 200) return started;
  for (let i = 0; i < 100; i++) {
    const job = (await who.call("GET", "jobs?visible=1")).body.jobs.find((j) => j.id === started.body.job.id);
    if (job && job.status === "done") return { status: 200, body: { reply: job.reply, changed: job.changed } };
    if (job && job.status === "error") return { status: 502, body: { error: job.error } };
    await new Promise((r) => setTimeout(r, 100));
  }
  return { status: 504, body: { error: "the job never finished" } };
}

const routine = (name) => ({
  name,
  days: [{ id: "d1", short: "A", title: "Day A", time: "~30 min", focus: "", blocks: [{ id: "b1", title: "Main", how: "", superset: true, exercises: [{ id: "e1", name: "Push-ups", sets: "3 × 10" }, { id: "e1", name: "Squats", sets: "3 × 15", log: true }] }] }],
});

try {
  for (let i = 0; i < 60; i++) {
    if (await fetch(BASE).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  const ana = visitor();
  const first = await ana.call("GET", "state");
  check("a new visitor starts empty and gets a cookie", first.status === 200 && first.body.routine === null && ana.cookie.startsWith("ws_id="));

  const saved = await ana.call("PUT", "state", { routine: routine("Ana's week"), week: 1, day: "d1", checks: { e1: true, gone: true }, weights: { e1: "35" }, rev: 0 });
  const ids = saved.body.routine?.days[0].blocks[0].exercises.map((e) => e.id) ?? [];
  check("a routine saves and the revision goes up", saved.status === 200 && saved.body.rev === 1);
  check("repeated exercise ids are made unique", ids.length === 2 && ids[0] !== ids[1]);
  check("ticks for exercises that do not exist are dropped", saved.body.checks && !("gone" in saved.body.checks));

  const stale = await ana.call("PUT", "state", { ...saved.body, rev: 0 });
  check("a save from an out-of-date copy is refused with the latest state", stale.status === 409 && stale.body.state?.rev === 1);

  const bad = await ana.call("PUT", "state", { routine: { name: "x", days: "nope" }, week: 1, day: "", checks: {}, weights: {}, rev: 1 });
  check("a malformed routine is refused", bad.status === 400);
  const huge = await ana.call("PUT", "state", { ...saved.body, routine: { ...saved.body.routine, name: "x".repeat(500) } });
  check("over-long text is refused", huge.status === 400);

  const ben = visitor();
  check("another visitor cannot see it", (await ben.call("GET", "state")).body.routine === null);

  const forged = visitor();
  forged.cookie = ana.cookie.replace(/\.[^.]+$/, ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  check("a cookie with a bad signature is ignored", (await forged.call("GET", "state")).body.routine === null);

  const other = await ana.call("POST", "logout", {}, { origin: "https://evil.example" });
  check("a request from another site is refused", other.status === 403);

  check("a short password is refused", (await ana.call("POST", "signup", { email: "ana@example.com", password: "short" })).status === 400);
  const guestCookie = ana.cookie;
  check("signing up works", (await ana.call("POST", "signup", { email: "Ana@Example.com", password: "correct horse" })).status === 200);
  check("the account keeps what the guest built", (await ana.call("GET", "state")).body.routine?.name === "Ana's week");
  check("the account shows its email", (await ana.call("GET", "me")).body.email === "ana@example.com");
  const old = visitor();
  old.cookie = guestCookie;
  check("the pre-account cookie no longer opens the account", (await old.call("GET", "state")).body.routine === null);
  check("the same email cannot sign up twice", (await ben.call("POST", "signup", { email: "ana@example.com", password: "another one" })).status === 400);

  const phone = visitor();
  check("a wrong password is refused", (await phone.call("POST", "login", { email: "ana@example.com", password: "wrong horse" })).status === 400);
  check("signing in on another device works", (await phone.call("POST", "login", { email: "ana@example.com", password: "correct horse" })).status === 200);
  check("that device sees the account's routine", (await phone.call("GET", "state")).body.routine?.name === "Ana's week");

  await ana.call("POST", "logout");
  check("after signing out the routine is not shown", (await ana.call("GET", "state")).body.routine === null);

  const chat = await ask(phone, { history: [{ role: "user", content: "hi" }] });
  check("with no API key the assistant says it is not connected", chat.status === 400 && /not connected/.test(chat.body.error ?? ""));

  // Connecting a person's own key.
  check("with no key, the assistant shows as off", (await phone.call("GET", "me")).body.spotter === false);
  check("something that is not a key is refused", (await phone.call("PUT", "key", { key: "hello" })).status === 400);
  const rejected = await phone.call("PUT", "key", { key: "sk-ant-wrong-key-0123456789abcdefghij" });
  check("a key Anthropic rejects is refused and not saved", rejected.status === 400 && (await phone.call("GET", "me")).body.spotter === false);
  const connected = await phone.call("PUT", "key", { key: GOOD_KEY });
  check("a working key connects", connected.status === 200 && connected.body.source === "yours" && connected.body.checked === true);
  const mine = await phone.call("GET", "me");
  check("only the last four characters come back", mine.body.spotter === true && mine.body.key.last4 === "WXYZ" && !JSON.stringify([mine.body, connected.body]).includes(GOOD_KEY));
  const files = fs.readdirSync(dir).filter((f) => f.startsWith("wakeset.db"));
  check("the key is not stored in readable form", files.length > 0 && files.every((f) => !fs.readFileSync(path.join(dir, f)).includes(GOOD_KEY)));
  check("another visitor does not get that key", (await ben.call("GET", "me")).body.spotter === false);
  check("disconnecting removes it", (await phone.call("DELETE", "key")).body.source === null && (await phone.call("GET", "me")).body.spotter === false);

  // Another provider: a self-hosted model reached by address and token.
  const mine2 = { provider: "other", name: "Odysseus AI", baseUrl: "http://localhost:3298/other/v1", model: "" };
  check("an address on the server's own network is refused", (await phone.call("PUT", "key", { ...mine2, baseUrl: "http://localhost:3299/api", key: OTHER_TOKEN })).status === 400);
  check("a cloud metadata address is refused", (await phone.call("PUT", "key", { ...mine2, baseUrl: "http://169.254.169.254/v1", key: OTHER_TOKEN })).status === 400);
  check("a wrong token for the other provider is refused", (await phone.call("PUT", "key", { ...mine2, key: "not-the-token" })).status === 400 && (await phone.call("GET", "me")).body.spotter === false);
  const linked = await phone.call("PUT", "key", { ...mine2, key: OTHER_TOKEN });
  check("the other provider connects and its model is found", linked.status === 200 && linked.body.provider === "other" && linked.body.model === "odysseus-1" && linked.body.name === "Odysseus AI");
  check("its token does not come back either", !JSON.stringify([linked.body, (await phone.call("GET", "me")).body]).includes(OTHER_TOKEN));
  await phone.call("PUT", "state", { ...(await phone.call("GET", "state")).body, routine: null });
  const asked = await ask(phone, { history: [{ role: "user", content: "Write me a routine" }] });
  check("the assistant runs on it and its tool call changes the routine", asked.status === 200 && asked.body.changed === true && /one-day routine/.test(asked.body.reply));
  check("the model is asked to skip its thinking step", sawNoThink === true && (await phone.call("GET", "me")).body.key.noThink === true);
  check("the routine it wrote is saved", (await phone.call("GET", "state")).body.routine?.name === "From Odysseus");

  // Calories: the profile, the food log, and the assistant logging food from words and from a photo.
  const today = new Date().toISOString().slice(0, 10);
  const fresh = async () => (await phone.call("GET", "state")).body;
  check("a new account has an empty profile and food log", (await fresh()).profile.age === null && (await fresh()).food.length === 0);
  check("an under-18 age is refused", (await phone.call("PUT", "state", { ...(await fresh()), profile: { ...(await fresh()).profile, age: 15, heightIn: 66, weightLb: 130 } })).status === 400);
  await ask(phone, { history: [{ role: "user", content: "I am 30, male, 5 ft 10, 180 lb" }], today });
  const withProfile = await fresh();
  check("the assistant saves a profile and a target follows from it", withProfile.profile.age === 30 && withProfile.profile.weightLb === 180 && withProfile.profile.targetBy === "suggested" && withProfile.profile.targetLb < 180);
  const tooLow = await ask(phone, { history: [{ role: "user", content: "set my target" }], today });
  check("a target below the healthy range is refused", tooLow.status === 200 && (await fresh()).profile.targetLb === withProfile.profile.targetLb);
  const typed = await ask(phone, { history: [{ role: "user", content: "Log what I ate today: two eggs and toast" }], today });
  check("food typed to the assistant is logged for today", typed.body.changed === true && (await fresh()).food.some((f) => f.name === "Two eggs and toast" && f.date === today && f.calories === 320 && f.by === "spotter"));
  const snapped = await ask(phone, { history: [{ role: "user", content: "Log what I ate today. It is in the photo." }], today, image: { type: "image/jpeg", data: "/9j/".padEnd(400, "A") } });
  check("a photo reaches the model and its food is logged", snapped.body.changed === true && (await fresh()).food.some((f) => f.name === "Burrito from the photo"));
  const jpeg = { type: "image/jpeg", data: "/9j/".padEnd(400, "A") };
  await ask(phone, { history: [{ role: "user", content: "Log what I ate today. It is in the photos." }], today, images: [jpeg, jpeg, jpeg] });
  check("several photos reach the model together", photosSeen === 3);
  check("more than four photos are refused", (await ask(phone, { history: [{ role: "user", content: "hi" }], today, images: [jpeg, jpeg, jpeg, jpeg, jpeg] })).status !== 200);
  // A separate model for photos on the same server.
  check("a photo model that does not exist is refused", (await phone.call("PUT", "key/models", { model: "odysseus-1", visionModel: "bad name!" })).status === 400);
  const two = await phone.call("PUT", "key/models", { model: "odysseus-1", visionModel: "odysseus-vl" });
  check("the photo model is saved without the token being sent again", two.status === 200 && two.body.visionModel === "odysseus-vl" && two.body.model === "odysseus-1" && two.body.last4 === OTHER_TOKEN.slice(-4));
  mainModelSawPhoto = false;
  await ask(phone, { history: [{ role: "user", content: "Log what I ate today. It is in the photo." }], today, images: [jpeg] });
  check("a message with a photo goes to the photo model, with a cap on its answer", photoModel === "odysseus-vl" && photoMaxTokens === 1500 && mainModelSawPhoto === false);
  await ask(phone, { history: [{ role: "user", content: "Write me a routine" }], today });
  await phone.call("PUT", "key/models", { model: "odysseus-1", visionModel: "vl-notools" });
  const countBefore = (await fresh()).food.length;
  const relayed = await ask(phone, { history: [{ role: "user", content: "Log what I ate today. It is in the photo." }], today, images: [jpeg] });
  check("a photo model without tool calls describes the photo and the main model logs it", relayed.status === 200 && relayed.body.changed === true && describedTo === "odysseus-1" && mainModelSawPhoto === false && (await fresh()).food.length === countBefore + 1);
  await phone.call("PUT", "key/models", { model: "odysseus-1", visionModel: "" });
  check("clearing the photo model sends photos to the main model again", (await phone.call("GET", "me")).body.key.visionModel === undefined);
  const blind = await ask(phone, { history: [{ role: "user", content: "text-only: log what I ate" }], today, image: { type: "image/jpeg", data: "/9j/".padEnd(400, "A") } });
  check("a model that cannot read pictures gets a plain explanation", blind.status === 502 && /cannot read pictures/.test(blind.body.error) && !/mmproj/.test(blind.body.error));
  check("something that is not a picture is refused", (await ask(phone, { history: [{ role: "user", content: "hi" }], today, image: { type: "text/html", data: "<script>".padEnd(400, "x") } })).status !== 200);
  const before = await fresh();
  const { profile, food, checkedOn, burned, ...older } = before;
  const fromOldTab = await phone.call("PUT", "state", older);
  check("a save from an older page keeps the food log and profile", fromOldTab.status === 200 && fromOldTab.body.food.length === before.food.length && fromOldTab.body.profile.age === 30);
  check("another visitor has none of it", (await ben.call("GET", "state")).body.food.length === 0);

  // Work carries on in the background, whoever is or is not watching.
  const begun = await phone.call("POST", "chat", { history: [{ role: "user", content: "Log what I ate today: two eggs and toast" }], today, kind: "food" });
  check("a message is answered with a job, at once", begun.status === 200 && begun.body.job?.status === "running" && begun.body.job.kind === "food");
  await new Promise((r) => setTimeout(r, 1500));
  const unseen = (await phone.call("GET", "jobs?visible=0")).body.jobs.find((j) => j.id === begun.body.job.id);
  check("it finishes with nobody asking after it", unseen?.status === "done" && unseen.changed === true && !unseen.seen);
  check("a page on screen marks the result as seen", (await phone.call("GET", "jobs?visible=1")).body.jobs.find((j) => j.id === begun.body.job.id)?.seen === true);
  check("another visitor sees none of those jobs", (await ben.call("GET", "jobs")).body.jobs.length === 0);
  slow = 1500;
  const long = await phone.call("POST", "chat", { history: [{ role: "user", content: "Write me a routine" }], today });
  await phone.call("POST", "jobs/cancel", { id: long.body.job.id });
  await new Promise((r) => setTimeout(r, 400));
  slow = 0;
  check("a job can be stopped", (await phone.call("GET", "jobs")).body.jobs.find((j) => j.id === long.body.job.id)?.error === "Stopped.");

  {
  // Follow-ups wait in line behind the message being answered, and see its answer.
  const jobOf = async (id) => (await phone.call("GET", "jobs")).body.jobs.find((j) => j.id === id);
  const until = async (id) => { for (let i = 0; i < 80; i++) { const j = await jobOf(id); if (j.status === "done" || j.status === "error") return j; await new Promise((r) => setTimeout(r, 100)); } return {}; };
  slow = 900;
  const one = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: one" }], today });
  const two = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: one" }, { role: "user", content: "echo: two" }], today, after: one.body.job.id });
  const three = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: one" }, { role: "user", content: "echo: two" }, { role: "user", content: "echo: three" }], today, after: two.body.job.id });
  check("a follow-up sent while he is answering waits in line", one.body.job.status === "running" && two.body.job.status === "queued" && three.body.job.status === "queued");
  const first = await until(one.body.job.id);
  const second = await until(two.body.job.id);
  const third = await until(three.body.job.id);
  check("each follow-up is answered in turn, having seen the answers before it", second.status === "done" && second.reply === `SAW user=echo: one | assistant=${first.reply} | user=echo: two` && third.reply === `SAW user=echo: one | assistant=${first.reply} | user=echo: two | assistant=${second.reply} | user=echo: three`);
  const four = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: four" }], today });
  const five = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: four" }, { role: "user", content: "echo: five" }], today, after: four.body.job.id });
  await phone.call("POST", "jobs/cancel", { id: four.body.job.id });
  await new Promise((r) => setTimeout(r, 300));
  check("stopping clears what was waiting behind it", (await jobOf(four.body.job.id)).error === "Stopped." && (await jobOf(five.body.job.id)).error === "Stopped.");
  // Steering breaks off the answer in progress and sends the new message at once.
  const six = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: six" }], today });
  const queuedBehind = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: six" }, { role: "user", content: "echo: behind" }], today, after: six.body.job.id });
  const seven = await phone.call("POST", "chat", { history: [{ role: "user", content: "echo: six" }, { role: "user", content: "echo: seven" }], today, steer: six.body.job.id });
  const steered = await until(seven.body.job.id);
  check("steering stops the answer in progress and what was waiting, and is answered now", seven.body.job.status === "running" && (await jobOf(six.body.job.id)).error === "Stopped." && (await jobOf(queuedBehind.body.job.id)).error === "Stopped." && steered.reply === "SAW user=echo: six | user=echo: seven");
  slow = 0;
  // Food logs line up too, each on its own.
  slow = 600;
  const meal1 = await phone.call("POST", "chat", { history: [{ role: "user", content: "Log what I ate today: two eggs and toast" }], today, kind: "food" });
  const meal2 = await phone.call("POST", "chat", { history: [{ role: "user", content: "Log what I ate today: two eggs and toast" }], today, kind: "food", after: meal1.body.job.id });
  const mealsBefore = (await fresh()).food.length;
  await until(meal2.body.job.id);
  slow = 0;
  check("a second food log waits for the first and both are logged", meal2.body.job.status === "queued" && (await fresh()).food.length === mealsBefore + 2);
  }

  // Answers are read as they are written.
  {
    const started = await phone.call("POST", "chat", { history: [{ role: "user", content: "stream: say hello" }], today });
    let seen = [];
    for (let i = 0; i < 40; i++) {
      const job = (await phone.call("GET", "jobs")).body.jobs.find((j) => j.id === started.body.job.id);
      if (job.status !== "running") { seen.push(job.reply); break; }
      if (job.partial) seen.push(job.partial);
      await new Promise((r) => setTimeout(r, 120));
    }
    const growing = [...new Set(seen)];
    check("an answer can be read while it is being written", growing.length >= 3 && growing.every((text, i) => i === 0 || text.startsWith(growing[i - 1])) && growing.at(-1) === "Hello there, friend.");
    check("thinking written out loud is not shown", growing.every((text) => !/think|let me see/.test(text)));
    const before = (await fresh()).food.length;
    const viaTool = await ask(phone, { history: [{ role: "user", content: "stream: tool, I ate oats" }], today });
    check("a tool call that arrives in pieces still runs", viaTool.body.changed === true && viaTool.body.reply === "Hello there, friend." && (await fresh()).food.length === before + 1 && (await fresh()).food.some((f) => f.name === "Streamed oats"));
  }

  // Notifications.
  const keyInfo = await phone.call("GET", "push");
  check("the notification key is given out and nothing is subscribed yet", typeof keyInfo.body.key === "string" && keyInfo.body.key.length > 60 && keyInfo.body.on === false);
  const fakeKeys = { p256dh: "B".padEnd(87, "A"), auth: "A".repeat(22) };
  check("a notification address that is not a push service is refused", (await phone.call("POST", "push", { subscription: { endpoint: "https://evil.example/push", keys: fakeKeys } })).status === 400 && (await phone.call("POST", "push", { subscription: { endpoint: "http://localhost:3299/api/me", keys: fakeKeys } })).status === 400);
  const pushOn = await phone.call("POST", "push", { subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/smoke-test", keys: fakeKeys } });
  check("a real push service address is accepted", pushOn.status === 200 && (await phone.call("GET", "push")).body.on === true && (await ben.call("GET", "push")).body.on === false);
  await phone.call("DELETE", "push", { endpoint: "https://fcm.googleapis.com/fcm/send/smoke-test" });
  check("notifications can be turned off again", (await phone.call("GET", "push")).body.on === false);
  // Sepal: a second connection that does the talking, while the first keeps reading photos.
  {
    const sepal = { baseUrl: "http://localhost:3298/other/v1", model: "sepal-1" };
    check("a wrong key for Sepal is refused", (await phone.call("PUT", "brain", { ...sepal, key: "not-the-token" })).status === 400 && !(await phone.call("GET", "me")).body.key.brain);
    const joined = await phone.call("PUT", "brain", { ...sepal, key: OTHER_TOKEN });
    const seen = (await phone.call("GET", "me")).body;
    check("Sepal connects beside the other connection", joined.status === 200 && seen.key.brain?.name === "Sepal" && seen.key.brain.model === "sepal-1" && seen.key.name === "Odysseus AI" && !JSON.stringify(seen).includes(OTHER_TOKEN));
    models.length = 0;
    const said = await ask(phone, { history: [{ role: "user", content: "How is my week?" }] });
    check("words go to Sepal", said.status === 200 && models.at(-1) === "sepal-1");
    models.length = 0;
    await ask(phone, { history: [{ role: "user", content: "Log this" }], today, images: [jpeg] });
    check("photos still go to the other connection", models.length > 0 && !models.includes("sepal-1"));
    check("another visitor has no Sepal", !(await ben.call("GET", "me")).body.key.brain);
    await phone.call("DELETE", "key");
    check("Sepal alone keeps the assistant on", (await phone.call("GET", "me")).body.spotter === true);
    models.length = 0;
    await ask(phone, { history: [{ role: "user", content: "Log this" }], today, images: [jpeg] });
    check("with nothing else connected, photos go to Sepal", models.includes("sepal-1"));
    check("disconnecting Sepal removes it", !(await phone.call("DELETE", "brain")).body.brain && (await phone.call("GET", "me")).body.spotter === false);
    await phone.call("PUT", "key", { provider: "other", name: "Odysseus AI", baseUrl: "http://localhost:3298/other/v1", model: "", key: OTHER_TOKEN });
  }
  check("disconnecting the other provider removes it", (await phone.call("DELETE", "key")).body.source === null && (await phone.call("GET", "me")).body.spotter === false);

  check("erasing needs the password", (await phone.call("DELETE", "me", { password: "nope" })).status === 400);
  check("erasing with the password works", (await phone.call("DELETE", "me", { password: "correct horse" })).status === 200);
  check("the account is gone", (await visitor().call("POST", "login", { email: "ana@example.com", password: "correct horse" })).status === 400);
} catch (error) {
  check("smoke run", false, String(error) + "\n" + log);
} finally {
  try { process.kill(-server.pid); } catch { server.kill(); }
  fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exit(failed ? 1 : 0);
