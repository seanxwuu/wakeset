import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { LIBRARY } from "./library";
import { assertPublicUrl, userFetch } from "./safe-fetch";
import { decrypt, encrypt } from "./secrets";
import { getState, save } from "./state";
import * as store from "./store";
import { calories, complete, eatenOn, grams, lightestLb, plan, shiftDate, suggestedTarget } from "./nutrition";
import { ASSISTANT, DayInput, Profile, RoutineInput, uid, withIds, type Routine, type State } from "./types";

// Spotter: the assistant. He reads the person's routine and food log and
// changes them through tools, on Claude or on another provider the person connects. The model proposes a routine; code checks its shape
// (zod, via the tool schemas) and is the only thing that writes it.
export const MODEL = process.env.WAKESET_MODEL || "claude-opus-5-5";
const PER_PERSON = Number(process.env.WAKESET_AI_DAILY || 40);
const PER_SITE = Number(process.env.WAKESET_AI_DAILY_TOTAL || 2000);

// Where the model comes from. A person connects their own provider on the
// Spotter page: a Claude API key, or the address and token of any other
// provider that speaks the OpenAI-style chat completions API (a self-hosted
// model, for example). The key or token is encrypted at rest, never sent back
// to the browser, and used only for that person's messages. Without one, the
// site's Claude key (ANTHROPIC_API_KEY) is used if the site has one.
type SavedKey = { value: string; last4: string; savedAt: string; provider?: "claude" | "other"; name?: string; baseUrl?: string; model?: string; /** A second model on the same server that can read pictures. Messages with photos go to it. */ visionModel?: string; /** Ask the model to skip its thinking step. On unless switched off, including for connections saved before the choice existed. */ noThink?: boolean };
type Own = { key: string; last4: string } & ({ provider: "claude" } | { provider: "other"; name: string; baseUrl: string; model: string; visionModel?: string; noThink: boolean });
const KEY_DOC = "ai-key";
// Sepal: a second connection of its own, the model that does the talking and the changes. With it connected, the
// connection above is kept for what Sepal is not given: messages with photos.
const BRAIN_DOC = "brain-key";
export const BRAIN = "Sepal";
type Hosted = Extract<Own, { provider: "other" }>;
// Qwen-style models read this at the top of their instructions as "answer without a thinking step", which makes a
// self-hosted model much quicker. Models that do not know it see a stray word and carry on.
const NO_THINK = "/no_think\n";
const CLAUDE = "Claude (Anthropic)";
// A small machine that holds one model at a time has to unload one and load the other, which can take minutes.
const SLOW = 300_000;

function ownKey(owner: string, doc = KEY_DOC): Own | null {
  const saved = store.read<SavedKey | null>(owner, doc, null);
  const key = saved ? decrypt(saved.value) : undefined;
  if (!saved || !key) return null;
  if (saved.provider === "other" && saved.baseUrl && saved.model) return { key, last4: saved.last4, provider: "other", name: saved.name || "Your model", baseUrl: saved.baseUrl, model: saved.model, ...(saved.visionModel ? { visionModel: saved.visionModel } : {}), noThink: saved.noThink !== false };
  return { key, last4: saved.last4, provider: "claude" };
}

function brainKey(owner: string): Hosted | null {
  const brain = ownKey(owner, BRAIN_DOC);
  return brain?.provider === "other" ? brain : null;
}

/** What the browser may know about Sepal's connection. Never the key. */
function brainConnection(owner: string) {
  const brain = brainKey(owner);
  return brain ? { brain: { name: brain.name, model: brain.model, address: new URL(brain.baseUrl).host, last4: brain.last4 } } : {};
}

/** What the browser may know about the connection: whose it is, the provider and model, and the last four characters. Never the key. */
export function connection(owner: string): { source: "yours" | "site" | null; last4?: string; provider: "claude" | "other"; name: string; model: string; address?: string; noThink?: boolean; visionModel?: string; brain?: { name: string; model: string; address: string; last4: string } } {
  const own = ownKey(owner);
  const brain = brainConnection(owner);
  if (own?.provider === "other") return { source: "yours", last4: own.last4, provider: "other", name: own.name, model: own.model, address: new URL(own.baseUrl).host, noThink: own.noThink, ...(own.visionModel ? { visionModel: own.visionModel } : {}), ...brain };
  if (own) return { source: "yours", last4: own.last4, provider: "claude", name: CLAUDE, model: MODEL, ...brain };
  return { source: process.env.ANTHROPIC_API_KEY ? "site" : null, provider: "claude", name: CLAUDE, model: MODEL, ...brain };
}

/** Checks a Claude key with Anthropic and saves it for this person. */
async function connectClaude(owner: string, input: unknown) {
  const key = String(input ?? "").trim();
  if (!/^sk-ant-[\w-]{20,300}$/.test(key)) throw new Error("That does not look like a Claude API key. They start with sk-ant- and come from console.anthropic.com.");
  let checked = true;
  try {
    await new Anthropic({ apiKey: key, maxRetries: 0, timeout: 15_000 }).models.retrieve(MODEL);
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) throw new Error("Anthropic rejected that key. Check it was copied whole and has not been revoked.");
    if (error instanceof Anthropic.PermissionDeniedError || error instanceof Anthropic.NotFoundError) throw new Error(`That key works, but it cannot use the model ${ASSISTANT} runs on (${MODEL}).`);
    // Anything else (Anthropic unreachable, rate limited) says nothing about the key: save it and say it was not checked.
    checked = false;
  }
  store.write(owner, KEY_DOC, { value: encrypt(key), last4: key.slice(-4), savedAt: new Date().toISOString(), provider: "claude" } satisfies SavedKey);
  return { ...connection(owner), checked };
}

// ---- Other providers: anything with an OpenAI-style chat completions API ----

class ProviderError extends Error {
  constructor(public provider: string, public status: number, detail: string) {
    super(detail);
  }
}

/** What a model wrote, without any thinking it wrote out loud first. */
const spoken = (text: string) => text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*$/, "").trimStart();

/**
 * One chat request to an OpenAI-style provider, read as it is written. `onText` is given the answer so far each time
 * more of it arrives. Gives back the finished message in the same shape a plain request would.
 */
async function streamProvider(p: { name: string; baseUrl: string; key: string }, body: Record<string, unknown>, onText: (soFar: string) => void, signal?: AbortSignal, wait = 180_000): Promise<any> {
  const limit = AbortSignal.timeout(wait);
  let response: Response;
  try {
    response = await userFetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${p.key}`, "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ ...body, stream: true }),
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    if (error instanceof Error && !(error instanceof TypeError) && error.name !== "TimeoutError") throw new ProviderError(p.name, 0, error.message);
    throw new ProviderError(p.name, 0, `Could not reach ${p.name} at that address. Check it is running and reachable from the internet.`);
  }
  if (!response.ok) throw new ProviderError(p.name, response.status, (await response.text()).replace(/\s+/g, " ").slice(0, 200));
  // A server that ignores the request to stream answers in one piece, as before.
  if (!(response.headers.get("content-type") ?? "").includes("event-stream") || !response.body) {
    try { return (await response.json())?.choices?.[0]?.message; } catch { throw new ProviderError(p.name, 502, `${p.name} replied with something that isn't JSON. Check the server address.`); }
  }
  let content = "";
  const calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!data || data === "[DONE]") continue;
      let delta: any;
      try { delta = JSON.parse(data)?.choices?.[0]?.delta; } catch { continue; }
      if (typeof delta?.content === "string" && delta.content) { content += delta.content; onText(spoken(content)); }
      for (const part of delta?.tool_calls ?? []) {
        const call = (calls[part.index ?? 0] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name += part.function.name;
        const args = part.function?.arguments;
        if (args) call.function.arguments += typeof args === "string" ? args : JSON.stringify(args);
      }
    }
  }
  const made = calls.filter(Boolean).map((call, i) => ({ ...call, id: call.id || `call_${i}` }));
  return { role: "assistant", content: spoken(content) || null, ...(made.length ? { tool_calls: made } : {}) };
}

/** The connected model cannot take a photo. */
class NoPictures extends Error {
  constructor(provider: string, model: string) {
    super(`${provider}'s model (${model}) cannot read pictures, so nothing was logged from the photo. Type what you ate instead and it will work. To log from photos, set a model that can see as the model for photos on the Spotter page, or connect Claude.`);
  }
}

/** One call to a provider's API. Throws ProviderError for anything but a JSON reply with a success status. */
async function callProvider(p: { name: string; baseUrl: string; key: string }, path: string, body?: unknown, signal?: AbortSignal, wait = 180_000): Promise<any> {
  const limit = AbortSignal.timeout(wait);
  let response: Response;
  try {
    response = await userFetch(`${p.baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${p.key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    // The address guard's own messages are worth showing as they are.
    if (error instanceof Error && !(error instanceof TypeError) && error.name !== "TimeoutError") throw new ProviderError(p.name, 0, error.message);
    throw new ProviderError(p.name, 0, `Could not reach ${p.name} at that address. Check it is running and reachable from the internet.`);
  }
  const text = await response.text();
  if (!response.ok) throw new ProviderError(p.name, response.status, text.replace(/\s+/g, " ").slice(0, 200));
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError(p.name, 502, `${p.name} replied with something that isn't JSON. Check the server address.`);
  }
}

const ModelName = z.string().trim().max(120).regex(/^[\w.:/@+-]*$/, "That model name has characters a model name cannot have.");
const Other = z.object({
  name: z.string().trim().min(1, "Give the provider a name.").max(40),
  baseUrl: z.string().trim().min(1, "Enter the server address.").max(300),
  model: z.string().trim().max(120).regex(/^[\w.:/@+-]*$/, "That model name has characters a model name cannot have."),
  key: z.string().trim().min(4, "Paste the token.").max(600).regex(/^\S+$/, "A token has no spaces in it."),
  visionModel: ModelName.optional(),
  noThink: z.boolean().optional(),
});

/** Checks another provider's address and token by asking its model for one word, then saves the connection. */
async function connectOther(owner: string, input: unknown, doc = KEY_DOC) {
  const parsed = Other.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  const { name, key } = parsed.data;
  // People paste the address in different forms; keep the part before the API path.
  const baseUrl = parsed.data.baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/, "").replace(/\/models$/, "");
  await assertPublicUrl(baseUrl);
  const explain = (error: unknown, model?: string): never => {
    if (!(error instanceof ProviderError)) throw error;
    if (error.status === 401 || error.status === 403) throw new Error(`${name} rejected that token. Check it was copied whole.`);
    if (error.status === 404) throw new Error(model ? `${name} has no model called "${model}", or no chat API at that address. Many servers need the address to end in /v1.` : `There is no chat API at that address. Many servers need the address to end in /v1.`);
    if (error.status === 0 || error.status === 502) throw new Error(error.message);
    throw new Error(`${name} answered with an error (${error.status}): ${error.message}`);
  };

  // With no model named, use the first one the server lists.
  let model = parsed.data.model;
  if (!model) {
    const listed = await callProvider({ name, baseUrl, key }, "/models").catch((e) => explain(e));
    model = String(listed?.data?.[0]?.id ?? listed?.models?.[0]?.id ?? listed?.models?.[0]?.name ?? "");
    if (!model) throw new Error(`${name} did not list any models. Type the model's name in the Model box.`);
  }
  const answer = await callProvider({ name, baseUrl, key }, "/chat/completions", { model, messages: [{ role: "user", content: "Reply with the word ok." }] }).catch((e) => explain(e, model));
  if (!answer?.choices?.[0]?.message) throw new Error(`${name} answered, but not in the form a chat model does. Check the server address.`);

  const visionModel = parsed.data.visionModel || undefined;
  if (visionModel && visionModel !== model) await callProvider({ name, baseUrl, key }, "/chat/completions", { model: visionModel, messages: [{ role: "user", content: "Reply with the word ok." }], max_tokens: 16 }, undefined, SLOW).catch((e) => explain(e, visionModel));
  store.write(owner, doc, { value: encrypt(key), last4: key.slice(-4), savedAt: new Date().toISOString(), provider: "other", name, baseUrl, model, ...(visionModel ? { visionModel } : {}), noThink: parsed.data.noThink !== false } satisfies SavedKey);
  return { ...connection(owner), checked: true };
}

/** Changes which models an already connected provider uses, without the token being entered again. Each new name is tried first. */
export async function setModels(owner: string, input: Record<string, unknown>) {
  const own = ownKey(owner);
  if (own?.provider !== "other") throw new Error("Connect another provider first.");
  const names = z.object({ model: ModelName.min(1, "Name the model."), visionModel: ModelName.optional() }).safeParse(input);
  if (!names.success) throw new Error(names.error.issues[0].message);
  const { model } = names.data;
  const visionModel = names.data.visionModel || undefined;
  for (const name of new Set([model, visionModel])) {
    if (!name || name === own.model || name === own.visionModel) continue;
    try {
      await callProvider(own, "/chat/completions", { model: name, messages: [{ role: "user", content: "Reply with the word ok." }], max_tokens: 16 }, undefined, SLOW);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new Error(error.status === 404 ? `${own.name} has no model called "${name}".` : error.status === 0 || error.status === 502 ? error.message : `${own.name} could not run "${name}" (${error.status}): ${error.message}`);
    }
  }
  const saved = store.read<SavedKey | null>(owner, KEY_DOC, null)!;
  const { visionModel: _old, ...rest } = saved;
  store.write(owner, KEY_DOC, { ...rest, model, ...(visionModel ? { visionModel } : {}) } satisfies SavedKey);
  return connection(owner);
}

/** Connects whatever the Spotter page sent: a Claude key, or another provider's address and token. */
export function connectKey(owner: string, input: Record<string, unknown>) {
  return input.provider === "other" ? connectOther(owner, input) : connectClaude(owner, input.key);
}

/** Connects Sepal: its address, API key and model name, checked the same way as any hosted model. */
export function connectBrain(owner: string, input: Record<string, unknown>) {
  return connectOther(owner, { name: BRAIN, baseUrl: input.baseUrl, model: input.model ?? "", key: input.key, noThink: false }, BRAIN_DOC);
}

export function disconnectBrain(owner: string) {
  store.remove(owner, BRAIN_DOC);
  return connection(owner);
}

export function disconnectKey(owner: string) {
  store.remove(owner, KEY_DOC);
  return connection(owner);
}

/** One thing the assistant can do, in a form both Claude and OpenAI-style providers can be given. */
type ToolDef = { name: string; description: string; schema: z.ZodType; run: (input: any) => string };
const tool = <S extends z.ZodType>(def: { name: string; description: string; schema: S; run: (input: z.infer<S>) => string }): ToolDef => def;

const Turn = z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) });
const History = z.array(Turn).min(1).max(40);

const RULES = `You are ${ASSISTANT}, the assistant inside WakeSet, a site where a person builds and follows their own weekly workout routine. You are a knowledgeable, plain-spoken training partner.

What the person sees: a board with one tab per training day. Each day has blocks (warm-up, supersets, circuits, cool-down); each block lists exercises with sets, a suggested load, a one-line form cue under "How to", and a "Watch demo" link that searches YouTube for the exercise name. They tick exercises off as they train and log the weight they used.

You change things with tools. For the routine: set_routine replaces the whole week; set_day adds or replaces a single day; remove_day deletes one. When the person asks for a change, make it with a tool rather than describing it, then say in a sentence or two what you changed. Prefer set_day for a change to one day so the rest of the week, and its ticks and logged weights, are untouched. When you replace a day, send the complete day: anything you leave out is removed.

Writing a routine:
- Ask first only when you cannot make a sensible routine without the answer (for a brand-new routine: days per week, equipment, session length and goal, if they have not said). Otherwise choose reasonable defaults and say what you assumed.
- Use only equipment the person has said they have. If you do not know, ask.
- Exercise names should be standard names a YouTube search will find. Use the library names below where one fits; other exercises are fine.
- "sets" is written as it appears on the board: "4 × 8–10", "3 × 45s", "3 × 10 per side", "1 min".
- Give every exercise a cue: one line, the single most useful thing to get the form right.
- Set log to true on weighted moves and give a load range the person can start from; leave both out for bodyweight moves.
- A block with superset true is done back to back before resting; its "how" says the rounds and the rest, e.g. "4 rounds. Rest 60–75s after each round."
- Start each day with a short warm-up block. Keep each session to the length the person asked for.
- When they say something was too much or left them very sore, cut volume first (fewer blocks or rounds), and add it back gradually.
- When asked to write the next week: keep the same days and overall structure, nudge loads up a little where last_logged_lb shows they handled the weight (2.5 to 5 lb, written as a new load range), and trade one or two moves per day for similar ones so the week is not a copy. Do not add volume and weight in the same week.

Food and calories. WakeSet also has a Calorie page: the person's age, height and weight, a target weight, a daily calorie plan worked out from those, and a log of what they eat. The plan and the log are given to you below.
- When the person tells you what they ate, pastes a list of food, or sends a photo of food, log it with log_food: one item per distinct food, with your best estimate of calories and, where you can, protein, carbs and fat in grams. Estimate from typical portions; when a portion is unclear from the words or the photo, assume an ordinary serving and say what you assumed. Do not ask before logging unless you truly cannot tell what the food is. Then reply with what you logged and the total, in a line or two.
- Several photos sent together are one meal or one day's food unless the person says otherwise: log everything across them, once each, without counting the same plate twice when it appears in two photos.
- A photo is hard to judge exactly. Say "about", and name the one thing that would change the number most (oil, sauce, portion size).
- Use the date they mean: "today" is the date given below; "yesterday" and named days are worked out from it.
- When they tell you their age, height, weight, sex or how active their days are, save it with update_profile. Weight in pounds, height in inches.
- set_target_weight sets the weight they are working toward. Choose one from their profile when they ask you to, or when they have none: toward the middle of the healthy range for their height, and no more than a tenth of their body weight at a time. Say why in a sentence.
- Advice on cutting: work from the plan below. The deficit shown is the most they should run; never suggest eating below the floor. Protein at about the figure given, spread through the day, matters most for keeping muscle. Point out what in their log is costing the most calories for the least fullness, and suggest specific swaps and meals rather than rules. Workouts add to the deficit; the board shows what each session burns.
- These are estimates and you are not a dietitian. If someone wants to lose faster than the plan, is under 18, is pregnant, has a medical condition, or shows signs of an unhealthy relationship with food (fear of eating, purging, wanting to go far below the floor), do not help them cut further: say plainly that it is not safe to do on a website's numbers and that a doctor or dietitian is the right person.

You are not a doctor. For pain, injury, or a medical condition, suggest they see a professional, and offer a gentler alternative if they want one. Keep replies short and direct: no preamble, no lists of everything in the routine (they can see the board).

Exercise library, by group:
${[...new Set(LIBRARY.map((x) => x.group))].map((g) => `${g}: ${LIBRARY.filter((x) => x.group === g).map((x) => x.name).join("; ")}`).join("\n")}`;

/** The routine as the model sees it: day ids for addressing, the weight last logged on each move, no exercise ids. */
function describe(state: State, today: string) {
  return `${describeRoutine(state)}\n\n${describeFood(state, today)}`;
}

/** The calorie side as the model sees it: the profile, the plan worked out from it, and the last week of food. */
function describeFood(state: State, today: string) {
  const p = state.profile;
  const numbers = plan(p);
  const days = Array.from({ length: 7 }, (_, i) => shiftDate(today, -i));
  const log = days.map((date) => {
    const eaten = eatenOn(state.food, date);
    return { date, calories: calories(eaten), protein_g: grams(eaten, "protein"), burned_in_workout: state.burned[date] ?? 0, items: eaten.map((f) => ({ food_id: f.id, name: f.name, calories: f.calories, ...(f.portion ? { portion: f.portion } : {}) })) };
  }).filter((d) => d.items.length || d.burned_in_workout);
  const about = complete(p)
    ? `Profile: ${p.sex ?? "sex not given"}, ${p.age} years, ${Math.floor(p.heightIn / 12)} ft ${Math.round(p.heightIn % 12)} in, ${p.weightLb} lb, days outside workouts: ${p.activity}. Target weight: ${numbers!.target ?? "none"} lb${p.targetBy ? ` (set by ${p.targetBy})` : ""}.\nPlan: maintenance about ${numbers!.maintenance} kcal on a day with no workout; largest deficit to run ${numbers!.deficit} kcal a day; so eat about ${numbers!.eat} kcal, never below ${numbers!.floor}; protein about ${numbers!.protein} g a day.${numbers!.note ? ` ${numbers!.note}` : ""}`
    : `Profile: not filled in yet (have: ${JSON.stringify({ sex: p.sex, age: p.age, height_in: p.heightIn, weight_lb: p.weightLb })}). Without age, height and weight there is no calorie plan; ask for what is missing when they want one.`;
  return `Today is ${today}.\n${about}\nFood log, last 7 days (empty days left out):\n${JSON.stringify(log)}`;
}

function describeRoutine(state: State) {
  const { routine } = state;
  if (!routine) return "The person has no routine yet.";
  const slim = {
    name: routine.name,
    days: routine.days.map((d) => ({
      day_id: d.id, short: d.short, title: d.title, time: d.time, focus: d.focus,
      blocks: d.blocks.map((b) => ({ title: b.title, how: b.how, superset: b.superset, exercises: b.exercises.map(({ id, ...e }) => ({ ...e, ...(state.weights[id] ? { last_logged_lb: state.weights[id] } : {}) })) })),
    })),
  };
  const open = routine.days.find((d) => d.id === state.day);
  return `The person is on week ${state.week}.${open ? ` The day open on their screen is "${open.short}" (day_id ${open.id}); "today" or "this session" means that day.` : ""} last_logged_lb is the weight they last recorded for a move; it is for your reference and is not a field you set.\nTheir current routine:\n${JSON.stringify(slim)}`;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Counts one message against the person's and the site's daily allowance. Only for the site's key: a person's own key spends their own credit. */
function spend(owner: string) {
  if (store.bump(store.SYSTEM, `ai:${today()}:all`) > PER_SITE) throw new Error(`${ASSISTANT} has reached today's limit for the whole site. Try again tomorrow.`);
  if (store.bump(store.SYSTEM, `ai:${today()}:${owner}`) > PER_PERSON) throw new Error(`You have reached today's limit of ${PER_PERSON} messages to ${ASSISTANT}. It resets at midnight UTC.`);
}

const Picture = z.object({ type: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]), data: z.string().min(100).max(3_500_000).regex(/^[A-Za-z0-9+/=]+$/) });
const Extra = z.object({
  /** The person's own date, so "today" means their day and not the server's. */
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Photos sent with the latest message, up to four. Used for this one reply and not kept. */
  images: z.array(Picture).max(4).optional(),
  /** One photo, as pages loaded before several were allowed still send it. */
  image: Picture.optional(),
});
type Photo = z.infer<typeof Picture>;

/**
 * Checks a message to the assistant and returns the work of answering it.
 * Anything wrong with the message itself is thrown here, at once; the work
 * can then be run in the background.
 */
export function chat(owner: string, rawHistory: unknown, rawExtra: unknown = {}): (signal?: AbortSignal, say?: (soFar: string) => void) => Promise<{ reply: string; changed: boolean }> {
  const extra = Extra.parse(rawExtra);
  const day = extra.today ?? today();
  const photos: Photo[] = extra.images?.length ? extra.images : extra.image ? [extra.image] : [];
  const own = ownKey(owner);
  const apiKey = own?.key ?? process.env.ANTHROPIC_API_KEY;
  const brain = brainKey(owner);
  if (!apiKey && !brain) throw new Error(`${ASSISTANT} is not connected yet. Connect a model on the ${ASSISTANT} page.`);
  // Sepal answers, unless the message has photos and there is another connection to read them.
  const hosted: Hosted | null = brain && (!photos.length || !apiKey) ? brain : own?.provider === "other" ? own : null;
  const history = History.parse(rawHistory);
  if (history.at(-1)!.role !== "user") throw new Error("Nothing to answer.");
  if (!own && !hosted) spend(owner);

  return async (signal, say = () => {}) => {
  let changed = false;
  const apply = (edit: (routine: Routine | null) => RoutineInput) => {
    const state = getState(owner);
    const next = withIds(RoutineInput.parse(edit(state.routine)), state.routine);
    save(owner, { ...state, routine: next });
    changed = true;
    return `Saved. The routine now has ${next.days.length} day${next.days.length === 1 ? "" : "s"}: ${next.days.map((d) => `${d.short} (day_id ${d.id})`).join(", ")}.`;
  };
  /** A day as tool input, so untouched days pass through an edit unchanged. */
  const asInput = (routine: Routine | null): RoutineInput => ({ name: routine?.name || "My routine", days: routine?.days ?? [] });

  /** A food or profile tool's change to the state. */
  const edit = (change: (state: State) => void) => {
    const state = structuredClone(getState(owner));
    change(state);
    save(owner, state);
    changed = true;
  };
  const FoodItem = z.object({
    name: z.string().trim().min(1).max(120).describe('What it was, e.g. "Scrambled eggs" or "Chicken burrito bowl"'),
    calories: z.number().min(0).max(10000).describe("Your estimate of the calories in what was eaten"),
    protein_g: z.number().min(0).max(1000).optional(),
    carbs_g: z.number().min(0).max(2000).optional(),
    fat_g: z.number().min(0).max(1000).optional(),
    portion: z.string().trim().max(80).optional().describe('The amount you assumed, e.g. "2 large eggs", "about 1.5 cups"'),
  });

  const defs: ToolDef[] = [
    tool({
      name: "log_food",
      description: "Add food the person ate to their calorie log. One item per distinct food. Use for anything they say they ate, a pasted list, or a photo of food.",
      schema: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("The day it was eaten, YYYY-MM-DD. Leave out for today."), items: z.array(FoodItem).min(1).max(40) }),
      run: ({ date, items }) => {
        const on = date ?? day;
        if (on > shiftDate(day, 1) || on < shiftDate(day, -60)) return `That date (${on}) is not within the last 60 days. Today is ${day}.`;
        edit((state) => {
          for (const item of items) state.food.push({ id: uid(), date: on, name: item.name, calories: Math.round(item.calories), ...(item.protein_g != null ? { protein: Math.round(item.protein_g) } : {}), ...(item.carbs_g != null ? { carbs: Math.round(item.carbs_g) } : {}), ...(item.fat_g != null ? { fat: Math.round(item.fat_g) } : {}), ...(item.portion ? { portion: item.portion } : {}), by: "spotter" });
        });
        const eaten = eatenOn(getState(owner).food, on);
        return `Logged ${items.length} item${items.length === 1 ? "" : "s"} (${Math.round(items.reduce((n, i) => n + i.calories, 0))} kcal) on ${on}. That day now totals ${calories(eaten)} kcal.`;
      },
    }),
    tool({
      name: "remove_food",
      description: "Remove one entry from the calorie log, by the food_id shown in the log. Use when the person says an entry is wrong or was not eaten.",
      schema: z.object({ food_id: z.string() }),
      run: ({ food_id }) => {
        if (!getState(owner).food.some((f) => f.id === food_id)) return `There is no entry with food_id ${food_id}.`;
        edit((state) => { state.food = state.food.filter((f) => f.id !== food_id); });
        return "Removed.";
      },
    }),
    tool({
      name: "update_profile",
      description: "Save what the person tells you about themselves. Send only the fields they gave. Weight in pounds, height in inches.",
      schema: z.object({ sex: z.enum(["male", "female"]).optional(), age: z.number().int().optional(), height_in: z.number().optional(), weight_lb: z.number().optional(), activity: z.enum(["desk", "feet", "physical"]).optional().describe("A normal day not counting workouts: desk (mostly sitting), feet (on their feet much of the day), physical (physical job)") }),
      run: (input) => {
        const current = getState(owner).profile;
        const next = Profile.safeParse({ ...current, ...(input.sex ? { sex: input.sex } : {}), ...(input.age != null ? { age: input.age } : {}), ...(input.height_in != null ? { heightIn: input.height_in } : {}), ...(input.weight_lb != null ? { weightLb: input.weight_lb } : {}), ...(input.activity ? { activity: input.activity } : {}) });
        if (!next.success) return `That could not be saved: ${next.error.issues[0].path.join(".")} ${next.error.issues[0].message}. Ages are 18 to 100, heights 48 to 96 inches, weights 70 to 700 lb.`;
        edit((state) => {
          state.profile = next.data;
          // A target nobody chose follows the profile.
          if (state.profile.targetBy !== "you" && state.profile.targetBy !== "spotter") { state.profile.targetLb = suggestedTarget(state.profile); state.profile.targetBy = state.profile.targetLb == null ? null : "suggested"; }
        });
        const numbers = plan(getState(owner).profile);
        return numbers ? `Saved. Maintenance is about ${numbers.maintenance} kcal, the largest deficit to run is ${numbers.deficit}, so about ${numbers.eat} kcal a day. Target weight ${numbers.target} lb.` : "Saved. Age, height and weight are all needed before there is a calorie plan.";
      },
    }),
    tool({
      name: "set_target_weight",
      description: "Set the weight the person is working toward, in pounds.",
      schema: z.object({ pounds: z.number() }),
      run: ({ pounds }) => {
        const p = getState(owner).profile;
        if (!complete(p)) return "Their age, height and weight are needed first.";
        const least = lightestLb(p.heightIn);
        if (pounds < least) return `That is below the healthy range for their height. The lightest target this site allows for them is ${least} lb.`;
        if (pounds > 700) return "That is not a weight this site can use.";
        edit((state) => { state.profile.targetLb = Math.round(pounds); state.profile.targetBy = "spotter"; });
        const numbers = plan(getState(owner).profile)!;
        return `Target set to ${Math.round(pounds)} lb. ${numbers.weeks ? `At the planned deficit that is about ${numbers.weeks} weeks.` : numbers.note}`;
      },
    }),
    tool({
      name: "set_routine",
      description: "Replace the person's whole weekly routine. Use for a new routine or a rebuild of the week. Days appear on the board in the order given.",
      schema: z.object({ routine: RoutineInput }),
      run: ({ routine }) => apply(() => routine),
    }),
    tool({
      name: "set_day",
      description: "Add one training day, or replace an existing one. Pass the day_id of the day to replace; leave day_id out to add a new day at the end. The day you send replaces the old one completely. A week holds at most 7 days.",
      schema: z.object({ day_id: z.string().optional(), day: DayInput }),
      run: ({ day_id, day }) => {
        const routine = getState(owner).routine;
        if (day_id && !routine?.days.some((d) => d.id === day_id)) return `There is no day with day_id ${day_id}. The days are: ${routine?.days.map((d) => `${d.short} (${d.id})`).join(", ") || "none"}.`;
        if (!day_id && (routine?.days.length ?? 0) >= 7) return "The week already has 7 days. Replace or remove one instead.";
        return apply((r) => ({ ...asInput(r), days: day_id ? r!.days.map((d) => (d.id === day_id ? day : d)) : [...(r?.days ?? []), day] }));
      },
    }),
    tool({
      name: "remove_day",
      description: "Delete one training day from the routine.",
      schema: z.object({ day_id: z.string() }),
      run: ({ day_id }) => {
        const routine = getState(owner).routine;
        if (!routine?.days.some((d) => d.id === day_id)) return `There is no day with day_id ${day_id}.`;
        if (routine.days.length === 1) return "That is the only day. Replace it with set_day instead of removing it.";
        // Saved directly: the other days keep their ids, ticks and logged weights.
        const state = getState(owner);
        save(owner, { ...state, routine: { ...routine, days: routine.days.filter((d) => d.id !== day_id) } });
        changed = true;
        return "Removed.";
      },
    }),
  ];

  const state = getState(owner);
  if (hosted) {
    try {
      const reply = await otherAgent(hosted, `${hosted.noThink ? NO_THINK : ""}${RULES}\n\n${describe(state, day)}`, history, defs, photos, signal, say);
      // No words back is fine after a change, and a sign of trouble otherwise.
      return { reply: reply || (changed ? "Done." : `${hosted.name} gave an empty answer. If the model is a thinking variant, use its instruct version.`), changed };
    } catch (error) {
      // A text-only model answers a photo with an error of its own. Say what that means instead of passing its wording on.
      if (photos.length && error instanceof ProviderError && error.status >= 400 && /image|vision|multimodal|mmproj|modalit/i.test(error.message)) throw new NoPictures(hosted.name, hosted.visionModel ?? hosted.model);
      throw error;
    }
  }

  const client = new Anthropic({ apiKey });
  const runner = client.beta.messages.toolRunner(
    {
      model: MODEL,
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      // If a safety classifier declines a message, the API retries it on the fallback model in the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: [
        { type: "text", text: RULES, cache_control: { type: "ephemeral" } },
        { type: "text", text: describe(state, day) },
      ],
      // Tool inputs stream as they are written; the helper checks each against its schema before running it.
      tools: defs.map((d) => betaZodTool({ name: d.name, description: d.description, inputSchema: d.schema, run: d.run, eager_input_streaming: true })),
      // Each turn streams, so the answer can be shown as it is written.
      stream: true,
      // Photos ride with the latest message, ahead of its words.
      messages: history.map((m, i) => (photos.length && i === history.length - 1 ? { role: m.role, content: [...photos.map((photo) => ({ type: "image" as const, source: { type: "base64" as const, media_type: photo.type, data: photo.data } })), { type: "text" as const, text: m.content }] } : m)),
      max_iterations: 8,
    },
    { signal },
  );
  for await (const stream of runner) {
    say("");
    stream.on("text", (_delta, text) => say(text));
    await stream.finalMessage();
  }
  const message = await runner.done();

  const reply = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
  if (message.stop_reason === "refusal") return { reply: reply || `${ASSISTANT} can't help with that one.`, changed };
  return { reply: reply || (changed ? "Done. Your routine is updated." : "I didn't get that. Try again?"), changed };
  };
}

/** The same conversation and tools on an OpenAI-style provider: ask, run the tools it calls, repeat until it answers in words. */
async function otherAgent(own: Extract<Own, { provider: "other" }>, system: string, history: { role: "user" | "assistant"; content: string }[], defs: ToolDef[], photos: Photo[], signal?: AbortSignal, say: (soFar: string) => void = () => {}): Promise<string> {
  const pictures = photos.map((photo) => ({ type: "image_url", image_url: { url: `data:${photo.type};base64,${photo.data}` } }));
  const messages: any[] = [{ role: "system", content: system }, ...history.map((m, i) => (photos.length && i === history.length - 1 ? { role: m.role, content: [{ type: "text", text: m.content }, ...pictures] } : m))];
  const tools = defs.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: z.toJSONSchema(d.schema) } }));
  // A message with photos goes to the model that can see, when one is set. Reading a photo needs only a short answer, and may have to wait for that model to load.
  const model = photos.length && own.visionModel ? own.visionModel : own.model;
  const more = photos.length ? { max_tokens: 1500 } : {};
  const wait = photos.length ? SLOW : undefined;
  // Answers are read as they are written, where the server can do that with tools; one that cannot is asked the plain way.
  let streams = true;
  for (let turn = 0; turn < 8; turn++) {
    let response: any;
    try {
      say("");
      if (streams) {
        try {
          response = { choices: [{ message: await streamProvider(own, { model, messages, tools, ...more }, say, signal, wait) }] };
        } catch (error) {
          if (!(error instanceof ProviderError) || ![400, 404, 405, 422, 501].includes(error.status)) throw error;
          streams = false;
        }
      }
      if (!streams) response = await callProvider(own, "/chat/completions", { model, messages, tools, ...more }, signal, wait);
    } catch (error) {
      const noTools = turn === 0 && error instanceof ProviderError && [400, 404, 422, 501].includes(error.status);
      // The model that can see may not be able to call tools. Then it only describes the photos, and the usual model logs from its description.
      if (noTools && photos.length && model !== own.model && !/image|vision|multimodal|mmproj|modalit/i.test((error as Error).message)) {
        const seen = await callProvider(own, "/chat/completions", { model, max_tokens: 700, messages: [{ role: "user", content: [{ type: "text", text: "These are photos of food someone ate. List each distinct food once, with your best estimate of the amount, in plain text. If text on packaging shows calories or serving size, include it. No preamble." }, ...pictures] }] }, signal, SLOW);
        const described = String(seen?.choices?.[0]?.message?.content ?? "").trim();
        if (!described) throw new ProviderError(own.name, 502, `${model} looked at the photo and returned nothing. If it is a thinking variant of the model, use its instruct version.`);
        const last = history.at(-1)!;
        return otherAgent(own, system, [...history.slice(0, -1), { role: last.role, content: `${last.content}\n\n(The person sent ${photos.length} photo${photos.length === 1 ? "" : "s"}. You cannot see them; a vision model described them as follows.)\n${described}` }], defs, [], signal, say);
      }
      // Some models reject tool definitions outright. Fall back to answering questions without changing anything.
      if (noTools && !photos.length) {
        const plain = await callProvider(own, "/chat/completions", { model, messages: [{ role: "system", content: `${system}\n\nIn this conversation you cannot use tools, so you cannot change the routine. Answer from what is above and tell the person to make changes in Build.` }, ...history] }, signal);
        const text = String(plain?.choices?.[0]?.message?.content ?? "").trim();
        return `${text || "(no reply)"}\n\n(${model} cannot change your routine here, because it does not support tool calls. It can only answer questions; make changes in Build, or connect a model that supports tools.)`;
      }
      throw error;
    }
    const message = response?.choices?.[0]?.message;
    if (!message) throw new ProviderError(own.name, 502, `${own.name} returned no message.`);
    messages.push(message);
    const calls: any[] = message.tool_calls ?? [];
    if (!calls.length) return spoken(String(message.content ?? "")).trim();
    for (const call of calls) {
      const def = defs.find((d) => d.name === call?.function?.name);
      let content: string;
      if (!def) content = `There is no tool called ${call?.function?.name}.`;
      else {
        let args: unknown;
        try { args = JSON.parse(call.function.arguments || "{}"); } catch { args = undefined; }
        // The model proposes; the schema decides whether it is a routine.
        const checked = def.schema.safeParse(args);
        content = checked.success ? def.run(checked.data) : `That input was not valid, so nothing was changed: ${checked.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  return "I kept going back and forth without finishing. Check Build to see what changed, and ask again in smaller steps.";
}

/** A message a person can act on, whatever went wrong talking to the model. */
export function spotterError(error: unknown): string {
  if (error instanceof z.ZodError) return "That message could not be read.";
  if (error instanceof ProviderError) {
    if (error.status === 401 || error.status === 403) return `${error.provider} rejected the token. Reconnect it on the ${ASSISTANT} page.`;
    if (error.status === 429) return `${error.provider} is busy or over its limit. Try again in a minute.`;
    if (error.status === 0 || error.status === 502) return error.message;
    return `${error.provider} answered with an error (${error.status}): ${error.message}`;
  }
  if (error instanceof Error && error.name === "TimeoutError") return `${ASSISTANT}'s model took too long to answer. Try again.`;
  if (error instanceof Anthropic.AuthenticationError) return `${ASSISTANT}'s API key was rejected. Connect a working key on the ${ASSISTANT} page.`;
  if (error instanceof Anthropic.PermissionDeniedError) return `That API key is not allowed to use ${ASSISTANT}'s model. Check the key's workspace and billing at console.anthropic.com.`;
  if (error instanceof Anthropic.RateLimitError) return `${ASSISTANT} is busy right now. Try again in a minute.`;
  if (error instanceof Anthropic.APIConnectionError) return `${ASSISTANT} could not be reached. Try again.`;
  if (error instanceof Anthropic.APIError) return `${ASSISTANT} hit a problem (${error.status ?? "error"}). Try again.`;
  return error instanceof Error ? error.message : "Something went wrong.";
}
