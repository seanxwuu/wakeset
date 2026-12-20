import { NextResponse } from "next/server";
import * as auth from "@/lib/auth";
import { chat, connectBrain, connectKey, connection, disconnectBrain, disconnectKey, setModels, spotterError } from "@/lib/spotter";
import { cancelJob, listJobs, startJob, type Job } from "@/lib/jobs";
import * as push from "@/lib/push";
import { Conflict, getState, putState } from "@/lib/state";
import { ZodError } from "zod";
import { ASSISTANT } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ path: string[] }> };
const MAX_BODY = 400_000;
// A message to the assistant may carry up to four photos.
const MAX_CHAT_BODY = 6_000_000;

// A browser sends Origin on state-changing requests. If it names another
// site, the request did not come from this app.
function crossSite(request: Request) {
  if (request.method === "GET") return false;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host !== (request.headers.get("x-forwarded-host") ?? request.headers.get("host"));
  } catch {
    return true;
  }
}

// Per-caller request budget: generous for a person, tight enough to blunt a script.
const hits = new Map<string, { count: number; resetAt: number }>();
function overLimit(key: string, limit: number, windowMs = 60_000) {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  return ++entry.count > limit;
}

/** For the browser: whether the assistant can be used, and where its key comes from. */
function describeSpotter(owner: string) {
  const key = connection(owner);
  return { spotter: key.source !== null || !!key.brain, key, model: key.model };
}

// What was said in the conversation each recent job answered, so that a follow-up waiting behind it can be given the
// whole exchange. Kept in memory only: a restart drops the line anyway.
type Said = { role: "user" | "assistant"; content: string };
const conversations = ((globalThis as { __wakesetSaid?: Map<string, Said[]> }).__wakesetSaid ??= new Map());
function remember(id: string, history: Said[]) {
  conversations.set(id, history.map(({ role, content }) => ({ role, content })));
  for (const key of conversations.keys()) { if (conversations.size <= 300) break; conversations.delete(key); }
}

class Refused extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** What a handler returns: the JSON body, and optionally a new cookie (or null to clear it). */
type Out = { body: unknown; cookie?: string | null };

async function handle(request: Request, path: string[], me: auth.Identity, address: string): Promise<Out> {
  const body = async (most = MAX_BODY) => {
    const text = await request.text();
    if (text.length > most) throw new Refused(most === MAX_BODY ? "That is too large to save." : "Those photos are too large to send together. Try fewer at once.", 413);
    try {
      return JSON.parse(text || "{}") as Record<string, unknown>;
    } catch {
      throw new Refused("That request could not be read.", 400);
    }
  };

  switch (`${request.method} ${path.join("/")}`) {
    case "GET me":
      return { body: { email: me.email, assistant: ASSISTANT, ...describeSpotter(me.id) } };

    // The person's own model for the assistant: a Claude key, or another provider's address and token. The key itself never comes back.
    case "PUT key":
      if (overLimit(`key:${address}`, 30, 10 * 60_000)) throw new Refused("Too many tries. Wait a few minutes.", 429);
      return { body: await connectKey(me.id, await body()) };
    case "PUT key/models":
      if (overLimit(`key:${address}`, 30, 10 * 60_000)) throw new Refused("Too many tries. Wait a few minutes.", 429);
      return { body: await setModels(me.id, await body()) };
    // Sepal, the model that does the thinking: an address, an API key and a model name of its own.
    case "PUT brain":
      if (overLimit(`key:${address}`, 30, 10 * 60_000)) throw new Refused("Too many tries. Wait a few minutes.", 429);
      return { body: await connectBrain(me.id, await body()) };
    case "DELETE brain":
      return { body: disconnectBrain(me.id) };
    case "DELETE key":
      return { body: disconnectKey(me.id) };
    case "GET state":
      return { body: getState(me.id) };
    case "PUT state":
      return { body: putState(me.id, await body()) };

    case "POST signup":
      return { body: { ok: true }, cookie: auth.signUp(me, await body(), address) };
    case "POST login":
      return { body: { ok: true }, cookie: auth.signIn(await body(), address) };
    case "POST logout":
      return { body: { ok: true }, cookie: null };
    case "DELETE me":
      auth.deleteAccount(me, await body());
      return { body: { ok: true }, cookie: null };

    // A message to the assistant. It is checked here, then worked on in the background: the reply is the job to ask after.
    case "POST chat": {
      if (overLimit(`chat:${address}`, 30, 60 * 60_000)) throw new Refused(`Too many messages to ${ASSISTANT} from this network. Try again in an hour.`, 429);
      const sent = await body(MAX_CHAT_BODY);
      const kind = sent.kind === "food" ? "food" : "chat";
      const extra = { today: sent.today, image: sent.image, images: sent.images };
      // "steer" names the job to break off: it and anything lined up behind it stop, and this message is answered now.
      const steered = typeof sent.steer === "string" && sent.steer ? sent.steer : "";
      if (steered) cancelJob(me.id, steered);
      // A follow-up sent while an earlier message is still being answered waits for it. The page could not know that
      // answer yet, so the conversation it is given is the earlier one's, then that answer, then the new message.
      const make = (job: Job, previous?: Job) => {
        let history = sent.history as unknown;
        // Steering replaces the answer in progress: the new message follows what was asked, with no answer in between.
        const basis = previous ?? (steered ? ({ id: steered, status: "error" } as Job) : undefined);
        const before = kind === "chat" && basis ? conversations.get(basis.id) : undefined;
        if (before && Array.isArray(history) && history.length) history = [...before, ...(basis!.status === "done" && basis!.reply ? [{ role: "assistant", content: basis!.reply.slice(0, 4000) }] : []), history.at(-1)].slice(-30);
        const work = chat(me.id, history, extra);
        if (Array.isArray(history)) remember(job.id, history as Said[]);
        return work;
      };
      let job: Job;
      try {
        job = startJob(me.id, kind, make, spotterError, notifyWhenUnseen, !steered && typeof sent.after === "string" ? sent.after : undefined);
      } catch (error) {
        throw new Refused(spotterError(error), error instanceof ZodError ? 422 : 400);
      }
      return { body: { job } };
      function notifyWhenUnseen(done: Job) {
        // Nobody had the site on screen when it finished: tell their phone.
        if (done.seen) return;
        const words = (done.reply ?? done.error ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ").slice(0, 160);
        void push.notify(me.id, done.status === "error"
          ? { title: `${ASSISTANT} hit a problem`, body: words, url: kind === "food" ? "/calorie" : "/spotter", tag: done.id }
          : { title: kind === "food" ? (done.changed ? "Food logged" : `${ASSISTANT} could not log that`) : `${ASSISTANT} replied`, body: words, url: kind === "food" ? "/calorie" : "/spotter", tag: done.id });
      }
    }
    // How background work is going. `visible=1` means a page is on screen to show the result.
    case "GET jobs":
      return { body: { jobs: listJobs(me.id, new URL(request.url).searchParams.get("visible") === "1") } };
    case "POST jobs/cancel":
      cancelJob(me.id, String((await body()).id ?? ""));
      return { body: { ok: true } };

    // Notifications: the key a browser needs to subscribe, and the browsers that have.
    case "GET push":
      return { body: { key: push.publicKey(), on: push.subscribed(me.id) } };
    case "POST push":
      push.subscribe(me.id, (await body()).subscription, request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "");
      return { body: { ok: true } };
    case "DELETE push":
      push.unsubscribe(me.id, (await body()).endpoint);
      return { body: { ok: true } };
  }
  throw new Refused("Not found.", 404);
}

async function serve(request: Request, ctx: Ctx) {
  const address = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "local";
  if (crossSite(request)) return NextResponse.json({ error: "That request came from another site." }, { status: 403 });
  if (overLimit(`all:${address}`, Number(process.env.WAKESET_RATE_LIMIT || 300))) return NextResponse.json({ error: "Too many requests. Slow down a little." }, { status: 429 });

  const cookies = Object.fromEntries((request.headers.get("cookie") ?? "").split(/;\s*/).map((c) => c.split("=") as [string, string]));
  const known = auth.identify(cookies[auth.COOKIE]);
  // A visitor with no valid cookie becomes a new guest. Nothing is stored for them until they save.
  const me = known ?? { id: auth.newGuest(), email: null };

  let out: Out;
  let status = 200;
  try {
    out = await handle(request, (await ctx.params).path, me, address);
  } catch (error) {
    status = error instanceof Refused ? error.status : error instanceof Conflict ? 409 : 400;
    if (status === 400 && !(error instanceof Error)) console.error(error);
    out = { body: { error: error instanceof Error ? error.message : "Something went wrong.", ...(error instanceof Conflict ? { state: error.state } : {}) } };
  }

  const response = NextResponse.json(out.body, { status, headers: { "Cache-Control": "no-store" } });
  const cookie = out.cookie === undefined ? (known ? undefined : auth.cookieFor(me.id)) : out.cookie;
  if (cookie !== undefined) {
    const secure = (request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol.replace(":", "")) === "https";
    response.cookies.set(auth.COOKIE, cookie ?? "", { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: cookie ? 180 * 86400 : 0 });
  }
  return response;
}

export { serve as GET, serve as POST, serve as PUT, serve as DELETE };
