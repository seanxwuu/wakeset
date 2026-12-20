"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, Fragment, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, useBoard } from "./board";
import { addPhotos, MOST_PHOTOS, type Photo } from "./photo";
import { enablePush, pushState, type PushState } from "./push";
import { Thinking } from "./Rope";
import { localDate } from "@/lib/types";

// Conversations with the assistant, shared by the side panel and the full
// page so both show the same thing. They are kept in this browser only.
//
// Every message is worked on by the server in the background. This page only
// remembers which jobs it is waiting for and asks after them, so the answer
// arrives whether the person stays, moves to another page, or comes back
// later. A message sent while one is still being answered waits in line
// behind it; "steer" breaks the current answer off and sends the new message now.
type Turn = {
  role: "user" | "assistant";
  content: string;
  /** How many photos went with this message. The photos themselves are not kept. */
  photos?: number;
  photo?: boolean;
  /** For a message that has not been answered yet: this page's own name for it, and the job answering it. */
  key?: string;
  job?: string;
  /** Why this message was never answered: stopped, or steered past. */
  dropped?: string;
  /** For an answer: the job that wrote it, so it can go on being typed out from where the live text had reached. */
  from?: string;
};
export type Chat = { id: string; title: string; turns: Turn[]; updatedAt: string; /** An earlier version kept one waiting job here. */ pending?: string; /** Why the last message was not answered. */ failed?: string };
type Job = { id: string; kind: "chat" | "food"; status: "queued" | "running" | "done" | "error"; reply?: string; changed?: boolean; error?: string; /** The answer as far as it has been written. */ partial?: string };
type FoodLog = { /** The jobs working out calories, oldest first. */ pending: string[]; /** What came back last. */ note?: { text: string; bad?: boolean } };
type Spotter = {
  /** The open conversation's messages. Empty for a new chat. */
  turns: Turn[];
  chats: Chat[];
  chatId: string | null;
  /** The open conversation is waiting for an answer. */
  busy: boolean;
  /** Something is being worked on, in any conversation or on the Calorie page. */
  working: boolean;
  error: string;
  /** Answers still being written, by job: the text so far. */
  partials: Record<string, string>;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Sends a message. If one is still being answered, this one waits in line behind it. */
  send: (text: string, photos?: Photo[]) => Promise<void>;
  /** Breaks off the answer in progress, and anything waiting behind it, and sends this message now. */
  steer: (text: string, photos?: Photo[]) => Promise<void>;
  stop: () => void;
  newChat: () => void;
  openChat: (id: string) => void;
  forget: (id: string) => void;
  /** Food logging from the Calorie page: the same background work, kept apart from the conversations. */
  food: FoodLog;
  logFood: (content: string, photos: Photo[]) => Promise<boolean>;
  clearFoodNote: () => void;
};
const KEEP = "wakeset-chats";
const KEEP_FOOD = "wakeset-food-job";
const OLD_KEEP = "wakeset-chat";
const KEEP_OPEN = "wakeset-spotter-open";
const MOST = 30;
const Ctx = createContext<Spotter | null>(null);
export const useSpotter = () => useContext(Ctx)!;
const newId = () => Math.random().toString(36).slice(2, 10);
/** The jobs a conversation is waiting on, in the order they were sent. */
const jobsOf = (chat?: Chat) => (chat?.turns ?? []).flatMap((t) => (t.job ? [t.job] : []));

export function SpotterProvider({ children }: { children: ReactNode }) {
  const { flush, reload, toast, me } = useBoard();
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatId, setChatId] = useState<string | null>(null);
  const [food, setFoodState] = useState<FoodLog>({ pending: [] });
  const [open, setOpenState] = useState(false);
  const [partials, setPartials] = useState<Record<string, string>>({});
  const latest = useRef<{ chats: Chat[]; chatId: string | null; food: FoodLog }>({ chats: [], chatId: null, food: { pending: [] } });
  /** Messages are handed to the server one at a time, so each knows the job it follows. */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const name = me?.assistant ?? "Spotter";

  const keep = (next: Chat[], id: string | null) => {
    latest.current = { ...latest.current, chats: next, chatId: id };
    setChats(next);
    setChatId(id);
    try { localStorage.setItem(KEEP, JSON.stringify({ chats: next, chatId: id })); } catch { /* storage is full or off */ }
  };
  const setFood = (next: FoodLog) => {
    latest.current = { ...latest.current, food: next };
    setFoodState(next);
    try { if (next.pending.length) localStorage.setItem(KEEP_FOOD, JSON.stringify(next.pending)); else localStorage.removeItem(KEEP_FOOD); } catch { /* not remembered across a reload */ }
  };

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEEP) ?? "null") as { chats: Chat[]; chatId: string | null } | null;
      if (saved?.chats) {
        // An earlier version kept one waiting job on the conversation; it belongs to the last message sent.
        const moved = saved.chats.map((c) => {
          if (!c.pending) return c;
          const at = c.turns.findLastIndex((t) => t.role === "user");
          return { ...c, pending: undefined, turns: c.turns.map((t, i) => (i === at ? { ...t, key: newId(), job: c.pending } : t)) };
        });
        keep(moved, saved.chatId);
      } else {
        // The single conversation the first version kept.
        const old = JSON.parse(localStorage.getItem(OLD_KEEP) ?? "[]") as Turn[];
        if (old.length) { const id = newId(); keep([{ id, title: old[0].content.slice(0, 80), turns: old, updatedAt: new Date().toISOString() }], id); }
        localStorage.removeItem(OLD_KEEP);
      }
      const waitingFood = localStorage.getItem(KEEP_FOOD);
      if (waitingFood) setFood({ pending: waitingFood.startsWith("[") ? JSON.parse(waitingFood) : [waitingFood] });
      // Only a wide screen has room to keep the panel docked; on a phone it would cover the page on every visit.
      setOpenState(localStorage.getItem(KEEP_OPEN) === "1" && window.innerWidth >= 1180);
    } catch { /* start fresh */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setOpen = useCallback((value: boolean) => {
    setOpenState(value);
    try { localStorage.setItem(KEEP_OPEN, value ? "1" : "0"); } catch { /* not remembered */ }
  }, []);

  const patch = (id: string, change: (chat: Chat) => Chat) => keep(latest.current.chats.map((c) => (c.id === id ? change(c) : c)), latest.current.chatId);
  const said = (turns: Turn[]) => turns.filter((t) => !t.dropped).slice(-30).map(({ role, content }) => ({ role, content }));

  /** Puts a message into the open conversation and hands it to the server, either behind what is being answered or in place of it. */
  const say = (text: string, photos: Photo[], how: "queue" | "steer") => {
    const content = text.trim() || (photos.length ? (photos.length > 1 ? "Here are photos of what I ate. Log it." : "Here is a photo of what I ate. Log it.") : "");
    if (!content) return Promise.resolve();
    const key = newId();
    const turn: Turn = { role: "user", content, key, ...(photos.length ? { photos: photos.length } : {}) };
    const { chats: all, chatId: at } = latest.current;
    const current = all.find((c) => c.id === at);
    const now = new Date().toISOString();
    const id = current?.id ?? newId();
    // The message shows at once; the conversation is created on its first message.
    if (current) keep(all.map((c) => (c.id === id ? { ...c, turns: [...c.turns, turn], updatedAt: now, failed: undefined } : c)), id);
    else keep([{ id, title: content.slice(0, 80), turns: [turn], updatedAt: now }, ...all].slice(0, MOST), id);

    const hand = async () => {
      const chat = latest.current.chats.find((c) => c.id === id);
      if (!chat?.turns.some((t) => t.key === key)) return; // the conversation was deleted meanwhile
      const ahead = jobsOf(chat);
      const upTo = chat.turns.slice(0, chat.turns.findIndex((t) => t.key === key) + 1);
      // Steering: what was waiting is set aside, and the server breaks off the answer in progress.
      if (how === "steer" && ahead.length) patch(id, (c) => ({ ...c, turns: c.turns.map((t) => (t.job ? { ...t, job: undefined, dropped: "steered" } : t)) }));
      try {
        // Save anything still pending first, so he reads the routine as it is on screen.
        await flush();
        const { job } = await api<{ job: Job }>("POST", "chat", {
          kind: "chat", history: said(upTo), today: localDate(),
          ...(ahead.length ? (how === "steer" ? { steer: ahead[0] } : { after: ahead.at(-1) }) : {}),
          ...(photos.length ? { images: photos.map(({ type, data }) => ({ type, data })) } : {}),
        });
        patch(id, (c) => ({ ...c, turns: c.turns.map((t) => (t.key === key ? { ...t, job: job.id } : t)) }));
      } catch (e) {
        patch(id, (c) => ({ ...c, failed: (e as Error).message, turns: c.turns.map((t) => (t.key === key ? { ...t, dropped: "not sent" } : t)) }));
      }
    };
    return (line.current = line.current.then(hand, hand));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const send = useCallback((text: string, photos: Photo[] = []) => say(text, photos, "queue") as Promise<void>, [flush]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const steer = useCallback((text: string, photos: Photo[] = []) => say(text, photos, "steer") as Promise<void>, [flush]);

  const logFood = useCallback(async (content: string, photos: Photo[]) => {
    const waitingNow = latest.current.food.pending;
    setFood({ pending: waitingNow });
    try {
      await flush();
      const { job } = await api<{ job: Job }>("POST", "chat", { kind: "food", history: [{ role: "user", content }], today: localDate(), ...(waitingNow.length ? { after: waitingNow.at(-1) } : {}), ...(photos.length ? { images: photos.map(({ type, data }) => ({ type, data })) } : {}) });
      setFood({ pending: [...latest.current.food.pending, job.id] });
      return true;
    } catch (e) {
      setFood({ pending: latest.current.food.pending, note: { text: (e as Error).message, bad: true } });
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flush]);

  // While anything is being worked on, ask the server how it is going. A page that is not on screen says so,
  // so that the server knows to send a notification instead.
  const waiting = [...chats.flatMap(jobsOf), ...food.pending].join(",");
  useEffect(() => {
    if (!waiting) return;
    let stopped = false;
    const check = async () => {
      let jobs: Job[];
      try {
        ({ jobs } = await api<{ jobs: Job[] }>("GET", `jobs?visible=${document.visibilityState === "visible" ? 1 : 0}`));
      } catch { return; /* offline for a moment: try again on the next round */ }
      if (stopped) return;
      // What is being written right now, for the conversations to show as it comes.
      const writing = Object.fromEntries(jobs.flatMap((j) => (j.status === "running" && j.partial ? [[j.id, j.partial]] : [])));
      setPartials((before) => (JSON.stringify(before) === JSON.stringify(writing) ? before : writing));
      let changed = false;
      const settle = (id: string): Job | null => {
        const job = jobs.find((j) => j.id === id);
        // A job the server no longer has was cleared away with the person's data.
        if (!job) return { id, kind: "chat", status: "error", error: "That request was lost. Send it again." };
        return job.status === "done" || job.status === "error" ? job : null;
      };
      for (const chat of latest.current.chats) {
        for (const id of jobsOf(chat)) {
          const job = settle(id);
          if (!job) continue;
          changed ||= Boolean(job.changed);
          patch(chat.id, (c) => {
            const at = c.turns.findIndex((t) => t.job === id);
            if (at < 0) return c;
            const turns = c.turns.map((t) => (t.job === id ? { ...t, job: undefined, ...(job.status === "error" ? { dropped: job.error === "Stopped." ? "stopped" : "not answered" } : {}) } : t));
            // The answer goes straight after the message it answers, ahead of any follow-ups still waiting.
            if (job.status === "done") { turns.splice(at + 1, 0, { role: "assistant", content: job.reply ?? "", from: id }); startTyping(id); }
            return { ...c, turns, updatedAt: new Date().toISOString(), failed: job.status === "error" && job.error !== "Stopped." ? job.error : c.failed };
          });
          if (job.status === "done") toast(job.changed ? "Routine updated" : `${name} replied`);
        }
      }
      for (const id of latest.current.food.pending) {
        const job = settle(id);
        if (!job) continue;
        changed ||= Boolean(job.changed);
        setFood({ pending: latest.current.food.pending.filter((x) => x !== id), note: job.status === "done" ? { text: job.reply ?? "", bad: !job.changed } : { text: job.error ?? "Something went wrong.", bad: true } });
        if (job.status === "done" && job.changed) toast("Food logged");
      }
      if (changed) await reload();
    };
    // Often while the page is on screen, so text appears as it is written; rarely when it is not.
    const timer = setInterval(() => { if (document.visibilityState === "visible" || ++idle % 4 === 0) check(); }, 700);
    let idle = 0;
    // Coming back to the tab asks at once instead of waiting for the next round.
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    check();
    return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting]);

  const current = chats.find((c) => c.id === chatId);
  const stop = useCallback(() => {
    const chat = latest.current.chats.find((c) => c.id === latest.current.chatId);
    const ahead = jobsOf(chat);
    if (!chat || !ahead.length) return;
    // Stopping the first stops everything waiting behind it too.
    api("POST", "jobs/cancel", { id: ahead[0] }).catch(() => {});
    patch(chat.id, (c) => ({ ...c, turns: c.turns.map((t) => (t.job ? { ...t, job: undefined, dropped: "stopped" } : t)) }));
    // He may already have changed the routine before being stopped.
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);
  const newChat = useCallback(() => keep(latest.current.chats, null), []);
  const openChat = useCallback((id: string) => keep(latest.current.chats, id), []);
  const forget = useCallback((id: string) => keep(latest.current.chats.filter((c) => c.id !== id), latest.current.chatId === id ? null : latest.current.chatId), []);
  const clearFoodNote = useCallback(() => setFood({ pending: latest.current.food.pending }), []);

  return (
    <Ctx.Provider value={{ turns: current?.turns ?? [], chats, chatId, busy: jobsOf(current).length > 0, working: Boolean(waiting), error: current?.failed ?? "", partials, open, setOpen, send, steer, stop, newChat, openChat, forget, food, logFood, clearFoodNote }}>
      {children}
    </Ctx.Provider>
  );
}

/** While something is being worked on: a reminder that leaving is fine, and the way to be told when it is done. */
export function NotifyPrompt() {
  const [state, setState] = useState<PushState | "asking">("asking");
  const [error, setError] = useState("");
  useEffect(() => { pushState().then(setState).catch(() => setState("unsupported")); }, []);
  if (state === "asking") return null;
  return (
    <p className="quiet small notify">
      You can leave this page; it carries on in the background.{" "}
      {state === "on" && "You will get a notification when it is done."}
      {state === "off" && <button type="button" className="link" onClick={() => enablePush().then(() => setState("on"), (e) => setError((e as Error).message))}>Notify me when it is done</button>}
      {error && <span className="notify-error"> {error}</span>}
    </p>
  );
}

// How far each answer has been typed out, by the job that wrote it. Kept outside the components so that the live
// text and the finished message, which are different elements, carry on from the same place.
const typedTo = new Map<string, number>();
/** Marks a finished answer to be typed out from wherever its live text had reached (the start, if none was seen). */
const startTyping = (job: string) => { if (!typedTo.has(job)) typedTo.set(job, 0); };

/** Text that writes itself out quickly, keeping up as more arrives, the way an answer is written. */
function Typed({ job, text, live = false }: { job: string; text: string; live?: boolean }) {
  const still = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [shown, setShown] = useState(() => (still ? text.length : Math.min(typedTo.get(job) ?? 0, text.length)));
  const target = useRef(text.length);
  target.current = text.length;
  useEffect(() => {
    if (still) { setShown(text.length); typedTo.set(job, text.length); return; }
    let frame = 0;
    let last = performance.now();
    const step = (time: number) => {
      const passed = Math.min(100, time - last);
      last = time;
      setShown((at) => {
        const left = target.current - at;
        if (left <= 0) return at;
        // Faster the further behind it is, so it never lags the writer by more than a moment.
        const next = Math.min(target.current, at + Math.max(1, Math.round((Math.max(120, left * 6) * passed) / 1000)));
        typedTo.set(job, next);
        return next;
      });
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job]);
  const writing = live || shown < text.length;
  return <div className={writing ? "typing" : undefined}><Formatted text={text.slice(0, shown).replace(/\*\*([^*\n]*)$/, "$1")} /></div>;
}

/** A reply set out as written: paragraphs, lists, and bold. Nothing in it is treated as markup. */
export function Formatted({ text }: { text: string }) {
  const inline = (line: string) => line.split(/(\*\*[^*]+\*\*)/g).map((part, i) => (/^\*\*[^*]+\*\*$/.test(part) ? <strong key={i}>{part.slice(2, -2)}</strong> : <Fragment key={i}>{part}</Fragment>));
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <div className="formatted">
      {blocks.map((block, b) => {
        const lines = block.split("\n");
        if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) return <ul key={b}>{lines.map((l, i) => <li key={i}>{inline(l.replace(/^\s*[-*•]\s+/, ""))}</li>)}</ul>;
        if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) return <ol key={b}>{lines.map((l, i) => <li key={i}>{inline(l.replace(/^\s*\d+[.)]\s+/, ""))}</li>)}</ol>;
        return <p key={b}>{lines.map((l, i) => <Fragment key={i}>{i > 0 && <br />}{inline(l.replace(/^#+\s*/, ""))}</Fragment>)}</p>;
      })}
    </div>
  );
}

/** The conversation: what has been said, then the box to write in. */
export function SpotterChat() {
  const { me, state } = useBoard();
  const { turns, busy, error, send, steer, stop, partials } = useSpotter();
  const [draft, setDraft] = useState("");
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [attachError, setAttachError] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [turns, busy, error, partials]);

  if (!me || !state) return <div className="chat-log"><div className="empty"><Thinking>Loading…</Thinking></div></div>;
  const name = me.assistant;
  if (!me.spotter) return <div className="chat-log"><div className="empty"><p>{name} is not connected yet.</p><p><Link href="/spotter">Connect a model</Link> on the {name} page to switch him on.</p></div></div>;

  const starters = state.routine
    ? ["Make today's session 10 minutes shorter", "My arms are very sore. Ease off the upper days", "Write next week: a bit heavier, a few different moves", "I had 2 eggs, toast with butter and a latte. Log it", "What should I eat today to stay on plan?"]
    : ["4 days a week, dumbbells only, 30 minutes, lose fat and keep muscle", "3 days at the gym, build strength, about an hour", "No equipment, 20 minutes, 5 days a week"];
  // While he is answering, sending puts the message in line behind it; steering sends it now instead.
  const submit = (now = false) => { if (!draft.trim() && !photos.length) return; (now ? steer : send)(draft, photos); setDraft(""); setPhotos([]); };
  const first = turns.findIndex((t) => t.job);
  const attach = async (files: FileList | null) => {
    const added = await addPhotos(photos, files);
    setPhotos(added.photos);
    setAttachError(added.note);
  };

  return (
    <>
      <div className="chat-log" ref={log} aria-live="polite">
        {turns.length === 0 && (
          <div className="empty">
            <p>Try one of these:</p>
            <div className="chips">{starters.map((s) => <button key={s} className="chip" onClick={() => send(s)}>{s}</button>)}</div>
          </div>
        )}
        {turns.map((t, i) => (
          <Fragment key={t.key ?? i}>
            <div className={`bubble ${t.role}${t.job && i !== first ? " queued" : ""}${t.dropped ? " dropped" : ""}`}>
              {t.role !== "assistant" ? t.content : t.from && (typedTo.get(t.from) ?? t.content.length) < t.content.length ? <Typed job={t.from} text={t.content} /> : <Formatted text={t.content} />}
              {(t.photos || t.photo) && <span className="photo-note">{(t.photos ?? 1) > 1 ? `${t.photos} photos` : "Photo"} attached (not kept)</span>}
              {t.job && i !== first && <span className="photo-note">Waiting its turn</span>}
              {t.dropped && <span className="photo-note">{t.dropped === "steered" ? "Set aside when you steered" : t.dropped === "stopped" ? "Stopped" : t.dropped === "not sent" ? "Not sent" : "Not answered"}</span>}
            </div>
            {/* He is working on the first message still waiting; the rest are in line behind it. */}
            {i === first && (t.job && partials[t.job]
              ? <div className="bubble assistant"><Typed job={t.job} text={partials[t.job]} live /></div>
              : <div className="bubble assistant thinking"><Thinking>{name} is working on it…</Thinking></div>)}
          </Fragment>
        ))}
        {busy && <NotifyPrompt />}
        {error && <p className="problem" role="alert">{error}</p>}
      </div>
      {attachError && <p className="problem" role="alert">{attachError}</p>}
      <form className="chat-box" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {photos.length > 0 && (
          <div className="file-chips">
            {photos.map((photo, i) => (
              <div className="file-chip" key={i}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={photo.preview} alt="" />
                <button type="button" aria-label={`Remove photo ${i + 1}`} onClick={() => setPhotos(photos.filter((_, j) => j !== i))}>×</button>
              </div>
            ))}
          </div>
        )}
        <div className="chat-row">
          <button type="button" className="attach" aria-label="Add photos of food" title={`Add up to ${MOST_PHOTOS} photos of food to log them`} onClick={() => picker.current?.click()}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M12 5v14M5 12h14" /></svg>
          </button>
          <input ref={picker} type="file" accept="image/*" multiple hidden onChange={async (e) => { await attach(e.target.files); e.target.value = ""; }} />
          <textarea rows={1} value={draft} maxLength={4000} placeholder={busy ? "Add a follow-up…" : state.routine ? "Change the week, or say what you ate…" : "How many days, what equipment, how long?"} aria-label={`Message ${name}`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } }} />
          <button className="btn primary" disabled={!draft.trim() && !photos.length}>{busy ? "Queue" : "Send"}</button>
        </div>
        {busy && (
          <div className="steer-row">
            <span className="quiet small">Queue sends it when he finishes.</span>
            <button type="button" className="btn sm" disabled={!draft.trim() && !photos.length} onClick={() => submit(true)} title="Break off the current answer and send this now">Steer now</button>
            <button type="button" className="btn sm" onClick={stop}>Stop</button>
          </div>
        )}
      </form>
    </>
  );
}

/** The assistant beside the page: a button in the corner opens a panel on the right. */
export function SpotterPanel() {
  const path = usePathname();
  const { me } = useBoard();
  const { open, setOpen, turns, newChat } = useSpotter();
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  // The Spotter page is the same conversation at full size.
  if (!me || path === "/spotter") return null;
  const name = me.assistant;
  if (!open) {
    return (
      <button className="spotter-fab" onClick={() => setOpen(true)} aria-label={`Open ${name}`}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 5h16v11H9l-5 4z" /></svg>
        {name}
      </button>
    );
  }
  return (
    <aside className="spotter-panel chat" aria-label={name}>
      <div className="card-head">
        <h2>{name}</h2>
        <div className="row">
          {turns.length > 0 && <button className="btn sm" onClick={newChat}>New chat</button>}
          <button className="btn sm" onClick={() => setOpen(false)}>Close</button>
        </div>
      </div>
      <SpotterChat />
    </aside>
  );
}

/** Earlier conversations, newest first. */
export function SpotterHistory() {
  const { chats, chatId, openChat, forget } = useSpotter();
  if (!chats.length) return null;
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <section className="card">
      <div className="card-head"><h2>History</h2><span className="small quiet">{chats.length} conversation{chats.length === 1 ? "" : "s"} · kept in this browser only</span></div>
      <div className="past">
        {[...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((c) => (
          <div key={c.id} className={`past-row ${c.id === chatId ? "on" : ""}`}>
            <button type="button" className="past-open" onClick={() => openChat(c.id)}>
              <b>{c.title}</b>
              <span>{c.turns.findLast((t) => t.role === "assistant")?.content.replace(/\s+/g, " ").slice(0, 140) ?? "No answer yet"}</span>
            </button>
            <span className="small quiet past-when">{when(c.updatedAt)}</span>
            <button type="button" className="past-x" aria-label={`Delete "${c.title}"`} onClick={() => forget(c.id)}>×</button>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Connecting Sepal, the model that does the thinking: its address, API key and model name. The key is never shown again. */
export function SepalConnection() {
  const { me, reload, toast } = useBoard();
  const [form, setForm] = useState({ baseUrl: "", key: "", model: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [replacing, setReplacing] = useState(false);
  if (!me) return null;
  const brain = me.key.brain;
  const others = me.key.source !== null;
  const run = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError("");
    try {
      await work();
      setForm({ baseUrl: "", key: "", model: "" });
      setReplacing(false);
      await reload();
      toast(done);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card stack connection">
      <div className="spread">
        <div>
          <h3><span className={`dot ${brain ? "on" : ""}`} />{brain ? "Sepal is the brain" : "Sepal (the brain)"}</h3>
          {brain
            ? <p className="quiet">Answering as {me.assistant} from <span className="mono">{brain.address}</span>, model <span className="mono">{brain.model}</span>, key ending <span className="mono">{brain.last4}</span>. {others ? "Messages with photos go to the connection below." : "Photos go to Sepal too; connect a model below to read them instead."}</p>
            : <p className="quiet">Connect Sepal and it does {me.assistant}&apos;s thinking: answers, routine changes and food logged from words. The connection below is then used only to read photos.</p>}
        </div>
        {brain && !replacing && (
          <div className="row">
            <button className="btn sm" onClick={() => setReplacing(true)}>Change</button>
            <button className="btn sm danger" disabled={busy} onClick={() => { if (confirm(others ? "Disconnect Sepal? The connection below takes over." : `Disconnect Sepal? ${me.assistant} stops working until a model is connected.`)) run(() => api("DELETE", "brain"), "Sepal disconnected"); }}>Disconnect</button>
          </div>
        )}
      </div>
      {(!brain || replacing) && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); run(() => api("PUT", "brain", form), "Sepal is connected"); }}>
          <div className="grid2">
            <label className="f">Address<input value={form.baseUrl} maxLength={300} placeholder="https://your-sepal.example/v1" spellCheck={false} autoComplete="off" onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} /></label>
            <label className="f">Model name<input value={form.model} maxLength={120} placeholder="leave empty to use the first listed" spellCheck={false} autoComplete="off" onChange={(e) => setForm({ ...form, model: e.target.value })} /></label>
          </div>
          <label className="f">API key<input type="password" autoComplete="off" spellCheck={false} placeholder="Paste the key" value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} /></label>
          <div className="row">
            <button className="btn primary" disabled={busy || !form.baseUrl.trim() || !form.key.trim()}>{busy ? "Checking…" : "Connect Sepal"}</button>
            {replacing && <button type="button" className="btn" onClick={() => { setReplacing(false); setError(""); }}>Cancel</button>}
          </div>
          <p className="quiet small">The address is where Sepal&apos;s OpenAI-style API answers, usually ending in /v1. The key is checked by asking the model for one word, then stored encrypted and never shown again.</p>
        </form>
      )}
      {error && <p className="problem" role="alert">{error}</p>}
    </div>
  );
}

/** Connecting the assistant: a Claude API key, or the address and token of another provider. What is entered is never shown again. */
export function SpotterConnection() {
  const { me, reload, toast } = useBoard();
  const [provider, setProvider] = useState<"claude" | "other">("claude");
  const [key, setKey] = useState("");
  const [other, setOther] = useState({ name: "", baseUrl: "", model: "", visionModel: "", noThink: true });
  const [models, setModels] = useState<{ model: string; visionModel: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [replacing, setReplacing] = useState(false);
  if (!me) return null;
  const name = me.assistant;
  const { source, last4 } = me.key;

  const run = async (work: () => Promise<{ checked?: boolean }>, done: string) => {
    setBusy(true);
    setError("");
    try {
      const result = await work();
      setKey("");
      setReplacing(false);
      await reload();
      toast(result.checked === false ? "Saved, but Anthropic could not be reached to check it" : done);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const connect = () => run(() => api("PUT", "key", provider === "other" ? { provider, ...other, key } : { provider, key }), `${name} is connected`);
  const ready = provider === "claude" ? key.trim() : key.trim() && other.name.trim() && other.baseUrl.trim();
  const field = (label: string, value: string, set: (v: string) => void, placeholder: string, max: number) => (
    <label className="f">{label}<input value={value} maxLength={max} placeholder={placeholder} spellCheck={false} autoComplete="off" onChange={(e) => set(e.target.value)} /></label>
  );

  const form = (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); connect(); }}>
      <div className="seg" role="group" aria-label="Provider">
        <button type="button" className={provider === "claude" ? "on" : ""} aria-pressed={provider === "claude"} onClick={() => { setProvider("claude"); setError(""); }}>Claude</button>
        <button type="button" className={provider === "other" ? "on" : ""} aria-pressed={provider === "other"} onClick={() => { setProvider("other"); setError(""); }}>Another provider</button>
      </div>
      {provider === "other" && (
        <>
          <div className="grid2">
            {field("Name", other.name, (v) => setOther({ ...other, name: v }), "Odysseus AI", 40)}
            {field("Model (leave empty to use the server's first)", other.model, (v) => setOther({ ...other, model: v }), "", 120)}
          </div>
          <div className="grid2">
            {field("Server address", other.baseUrl, (v) => setOther({ ...other, baseUrl: v }), "https://your-server.example/v1", 300)}
            {field("Model for photos (optional)", other.visionModel, (v) => setOther({ ...other, visionModel: v }), "a model that can see", 120)}
          </div>
          <label className="tick"><input type="checkbox" checked={other.noThink} onChange={(e) => setOther({ ...other, noThink: e.target.checked })} />Skip the model's thinking step (much faster on Qwen-style models)</label>
        </>
      )}
      <label className="f">{provider === "claude" ? "Claude API key" : "Token"}
        <input type="password" autoComplete="off" spellCheck={false} placeholder={provider === "claude" ? "sk-ant-…" : "Paste the token"} value={key} onChange={(e) => setKey(e.target.value)} />
      </label>
      <div className="row">
        <button className="btn primary" disabled={busy || !ready}>{busy ? "Checking…" : "Connect"}</button>
        {replacing && <button type="button" className="btn" onClick={() => { setReplacing(false); setKey(""); setError(""); }}>Cancel</button>}
      </div>
      {provider === "claude"
        ? <p className="quiet small">Get a key at console.anthropic.com (API keys). It is checked with Anthropic, stored encrypted, never shown again, and used only for your own messages to {name}. Those messages are billed to your Anthropic account.</p>
        : <p className="quiet small">For a model you host yourself, or any provider with an OpenAI-style API. The address is where its API answers, usually ending in /v1, and it has to be reachable from the internet. The token is checked by asking the model for one word, then stored encrypted and never shown again. {name} needs a model that supports tool calls to change your routine; one that does not can only answer questions.</p>}
    </form>
  );

  return (
    <div className="card stack connection">
      <div className="spread">
        <div>
          <h3><span className={`dot ${source ? "on" : ""}`} />{source ? `${name} is connected` : `Connect ${name}`}</h3>
          {source === "yours" && me.key.provider === "claude" && <p className="quiet">Using your Claude API key ending <span className="mono">{last4}</span>.</p>}
          {source === "yours" && me.key.provider === "other" && <p className="quiet">Using {me.key.name} at <span className="mono">{me.key.address}</span>, model <span className="mono">{me.key.model}</span>, {me.key.visionModel ? <>photos read by <span className="mono">{me.key.visionModel}</span>, </> : ""}token ending <span className="mono">{last4}</span>{me.key.noThink ? ", thinking step skipped" : ""}.</p>}
          {source === "site" && <p className="quiet">This site provides {name}, with a daily message limit. Connect your own model to use your own allowance instead.</p>}
          {!source && <p className="quiet">{name} needs a model to run on: Claude, or one you host yourself.</p>}
        </div>
        {source === "yours" && !replacing && (
          <div className="row">
            {me.key.provider === "other" && <button className="btn sm" onClick={() => setModels(models ? null : { model: me.key.model, visionModel: me.key.visionModel ?? "" })}>Models</button>}
            <button className="btn sm" onClick={() => setReplacing(true)}>Change</button>
            <button className="btn sm danger" disabled={busy} onClick={() => { if (confirm(`Disconnect? ${name} stops working until a model is connected again.`)) run(() => api("DELETE", "key"), "Disconnected"); }}>Disconnect</button>
          </div>
        )}
        {source === "site" && !replacing && <button className="btn sm" onClick={() => setReplacing(true)}>Use my own</button>}
      </div>
      {models && source === "yours" && me.key.provider === "other" && !replacing && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); run(async () => { await api("PUT", "key/models", models); setModels(null); return {}; }, "Models saved"); }}>
          <div className="grid2">
            {field("Model", models.model, (v) => setModels({ ...models, model: v }), "", 120)}
            {field("Model for photos (optional)", models.visionModel, (v) => setModels({ ...models, visionModel: v }), "a model that can see", 120)}
          </div>
          <div className="row"><button className="btn primary" disabled={busy || !models.model.trim()}>{busy ? "Trying the models…" : "Save"}</button><button type="button" className="btn" onClick={() => setModels(null)}>Cancel</button></div>
          <p className="quiet small">Messages with photos go to the model for photos; everything else goes to the main model. Leave the photo model empty to send everything to one model. A new name is tried before it is saved, which can take a minute on a machine that has to load it.</p>
        </form>
      )}
      {(!source || replacing) && form}
      {error && <p className="problem" role="alert">{error}</p>}
    </div>
  );
}
