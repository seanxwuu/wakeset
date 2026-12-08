"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { api, useBoard } from "@/components/board";
import { addPhotos, MOST_PHOTOS, type Photo } from "@/components/photo";
import { Thinking } from "@/components/Rope";
import { Formatted } from "@/components/spotter";
import { ACTIVITY, calories, complete, eatenOn, grams, KCAL_PER_LB, lightestLb, plan, shiftDate, suggestedTarget, weekOf } from "@/lib/nutrition";
import { localDate, uid, type Profile } from "@/lib/types";

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const dayName = (date: string, long = false) => { const [y, m, d] = date.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, long ? { weekday: "long", month: "short", day: "numeric" } : { weekday: "short" }); };
/** A number from a text box, or null when it is empty or not a number. */
const num = (v: string) => (v.trim() === "" || Number.isNaN(Number(v)) ? null : Number(v));

/** Age, height, weight and so on. Saved as typed; what is out of range is said, not silently changed. */
function AboutYou({ onDone }: { onDone?: () => void }) {
  const { state, update, toast } = useBoard();
  const p = state!.profile;
  const [form, setForm] = useState({ sex: p.sex ?? "", age: p.age?.toString() ?? "", feet: p.heightIn ? String(Math.floor(p.heightIn / 12)) : "", inches: p.heightIn ? String(Math.round(p.heightIn % 12)) : "", weight: p.weightLb?.toString() ?? "", activity: p.activity });
  const [error, setError] = useState("");
  const set = (key: keyof typeof form, value: string) => setForm({ ...form, [key]: value });

  const save = () => {
    const age = num(form.age), feet = num(form.feet), inches = num(form.inches) ?? 0, weight = num(form.weight);
    if (age == null || feet == null || weight == null) return setError("Age, height and weight are all needed.");
    if (age < 18) return setError("Calorie targets here are for adults. If you are under 18, please plan this with a doctor or a parent.");
    if (age > 100 || !Number.isInteger(age)) return setError("Enter your age in whole years.");
    const heightIn = feet * 12 + inches;
    if (heightIn < 48 || heightIn > 96) return setError("Enter your height in feet and inches, for example 5 and 10.");
    if (weight < 70 || weight > 700) return setError("Enter your weight in pounds.");
    update((s) => {
      s.profile = { ...s.profile, sex: form.sex === "male" || form.sex === "female" ? form.sex : null, age, heightIn, weightLb: weight, activity: form.activity as Profile["activity"] };
      // A target nobody chose follows the profile.
      if (s.profile.targetBy !== "you" && s.profile.targetBy !== "spotter") { s.profile.targetLb = suggestedTarget(s.profile); s.profile.targetBy = s.profile.targetLb == null ? null : "suggested"; }
    });
    setError("");
    toast("Saved");
    onDone?.();
  };

  return (
    <form className="card stack" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <div><h2>About you</h2><p className="sub">Your calorie numbers are worked out from these. They stay in your account and go to Spotter only when you ask him something.</p></div>
      <div className="about-grid">
        <label className="f">Sex (for the formula)
          <select value={form.sex} onChange={(e) => set("sex", e.target.value)}><option value="">Prefer not to say</option><option value="male">Male</option><option value="female">Female</option></select>
        </label>
        <label className="f">Age<input inputMode="numeric" value={form.age} onChange={(e) => set("age", e.target.value)} /></label>
        <label className="f">Height
          <span className="row" style={{ flexWrap: "nowrap" }}><input inputMode="numeric" aria-label="Height, feet" placeholder="ft" value={form.feet} onChange={(e) => set("feet", e.target.value)} /><input inputMode="decimal" aria-label="Height, inches" placeholder="in" value={form.inches} onChange={(e) => set("inches", e.target.value)} /></span>
        </label>
        <label className="f">Weight (lb)<input inputMode="decimal" value={form.weight} onChange={(e) => set("weight", e.target.value)} /></label>
        <label className="f wide">A normal day, not counting workouts
          <select value={form.activity} onChange={(e) => set("activity", e.target.value)}>{Object.entries(ACTIVITY).map(([key, a]) => <option key={key} value={key}>{a.label}</option>)}</select>
        </label>
      </div>
      {error && <p className="problem" role="alert">{error}</p>}
      <div className="row"><button className="btn primary">Save</button>{onDone && <button type="button" className="btn" onClick={onDone}>Cancel</button>}</div>
    </form>
  );
}

export default function Calorie() {
  const { state, me, update, flush, reload, toast } = useBoard();
  const [date, setDate] = useState(localDate());
  const [editing, setEditing] = useState(false);
  const [said, setSaid] = useState("");
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [byHand, setByHand] = useState({ name: "", kcal: "" });
  const [targetDraft, setTargetDraft] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  if (!state || !me) return <Thinking>Loading…</Thinking>;
  const p = state.profile;
  const numbers = plan(p);
  const today = localDate();
  const week = weekOf(date);
  const eaten = eatenOn(state.food, date);
  const burned = state.burned[date] ?? 0;
  const name = me.assistant;

  // What can still be eaten on the chosen day: the plan, plus what the workout burned, less what is logged.
  const budget = numbers ? numbers.eat + burned : 0;
  const left = budget - calories(eaten);

  const ask = async () => {
    if (busy || (!said.trim() && !photos.length)) return;
    setBusy(true);
    setNote(null);
    try {
      await flush();
      const when = date === today ? "today" : `on ${date}`;
      const content = `Log what I ate ${when}${said.trim() ? `: ${said.trim()}` : photos.length > 1 ? ". It is in the photos." : ". It is in the photo."}`;
      const { reply, changed } = await api<{ reply: string; changed: boolean }>("POST", "chat", { history: [{ role: "user", content }], today, ...(photos.length ? { images: photos.map(({ type, data }) => ({ type, data })) } : {}) });
      if (changed) await reload();
      setNote({ text: reply, bad: !changed });
      if (changed) { setSaid(""); setPhotos([]); }
    } catch (e) {
      setNote({ text: (e as Error).message, bad: true });
    } finally {
      setBusy(false);
    }
  };
  const addByHand = () => {
    const kcal = num(byHand.kcal);
    if (!byHand.name.trim() || kcal == null || kcal < 0 || kcal > 10000) return setNote({ text: "Give the food a name and its calories.", bad: true });
    update((s) => { s.food.push({ id: uid(), date, name: byHand.name.trim().slice(0, 120), calories: Math.round(kcal), by: "you" }); });
    setByHand({ name: "", kcal: "" });
    setNote(null);
  };
  const saveTarget = () => {
    const lb = num(targetDraft ?? "");
    setTargetDraft(null);
    if (lb == null || !complete(p)) return;
    const least = lightestLb(p.heightIn);
    if (lb < least) return toast(`The lightest target for your height is ${least} lb`);
    if (lb > 700) return;
    update((s) => { s.profile.targetLb = Math.round(lb); s.profile.targetBy = "you"; });
  };

  if (!numbers || editing) {
    return (
      <>
        <header className="top"><h1>Calorie</h1></header>
        {!numbers && <p className="lede">Keep track of what you eat through the week, and see how much to eat to lose fat without losing muscle. Start with a few numbers.</p>}
        <AboutYou onDone={numbers ? () => setEditing(false) : undefined} />
      </>
    );
  }

  const weekEaten = week.map((d) => calories(eatenOn(state.food, d)));
  const logged = week.filter((d, i) => weekEaten[i] > 0 && d <= today);
  // Over the days that have food logged: what was needed to hold weight, less what was eaten.
  const shortfall = logged.reduce((n, d) => n + numbers.maintenance + (state.burned[d] ?? 0) - calories(eatenOn(state.food, d)), 0);
  const top = Math.max(numbers.maintenance, ...weekEaten, 1);

  return (
    <>
      <header className="top">
        <h1>Calorie</h1>
        <button className="btn sm" onClick={() => setEditing(true)}>About you</button>
      </header>

      <div className="stats">
        <div className="stat"><span>Maintenance</span><b>{fmt(numbers.maintenance)}</b><em>kcal to stay at {p.weightLb} lb on a day with no workout</em></div>
        <div className="stat accent"><span>Largest deficit</span><b>{fmt(numbers.deficit)}</b><em>{numbers.deficit ? `kcal a day, about ${numbers.perWeek.toFixed(1)} lb a week` : "no deficit right now"}</em></div>
        <div className="stat"><span>Eat about</span><b>{fmt(numbers.eat)}</b><em>kcal a day, plus whatever a workout burns. Never under {fmt(numbers.floor)}</em></div>
        <div className="stat">
          <span>Target weight</span>
          {targetDraft == null
            ? <b><button className="target" onClick={() => setTargetDraft(String(numbers.target ?? ""))} title="Change your target weight">{numbers.target ?? "–"} lb</button></b>
            : <b><input className="target-input" autoFocus inputMode="decimal" value={targetDraft} aria-label="Target weight in pounds" onChange={(e) => setTargetDraft(e.target.value)} onBlur={saveTarget} onKeyDown={(e) => { if (e.key === "Enter") saveTarget(); if (e.key === "Escape") setTargetDraft(null); }} /></b>}
          <em>{p.targetBy === "you" ? "set by you" : p.targetBy === "spotter" ? `set by ${name}` : "suggested from your height and weight"}{numbers.weeks ? `, about ${numbers.weeks} weeks away` : ""}. Tap to change</em>
        </div>
      </div>
      {numbers.note && <p className="note">{numbers.note}</p>}

      <div className="card">
        <div className="card-head">
          <div className="row">
            <button className="icon" aria-label="Previous week" onClick={() => setDate(shiftDate(date, -7))}>‹</button>
            <h2>{dayName(date, true)}{date === today ? " · today" : ""}</h2>
            <button className="icon" aria-label="Next week" disabled={shiftDate(week[0], 7) > today} onClick={() => setDate(shiftDate(date, 7))}>›</button>
          </div>
          {date !== today && <button className="btn sm" onClick={() => setDate(today)}>Today</button>}
        </div>

        <div className="weekbars" role="tablist" aria-label="Days of the week">
          {week.map((d, i) => {
            const burn = state.burned[d] ?? 0;
            return (
              <button key={d} role="tab" aria-selected={d === date} className={d === date ? "on" : ""} disabled={d > today} onClick={() => setDate(d)}>
                <span className="col" aria-hidden>
                  <i className={"eat" + (weekEaten[i] > numbers.eat + burn ? " over" : "")} style={{ height: `${(weekEaten[i] / top) * 100}%` }} />
                  <u style={{ bottom: `${(numbers.eat / top) * 100}%` }} />
                </span>
                <span className="d">{dayName(d)}</span>
                <span className="n">{weekEaten[i] ? fmt(weekEaten[i]) : "–"}</span>
                {burn > 0 && <span className="k">−{fmt(burn)} workout</span>}
              </button>
            );
          })}
        </div>

        <div className="today">
          <div><b>{fmt(calories(eaten))}</b><span>eaten</span></div>
          <div><b>{fmt(burned)}</b><span>burned in workout</span></div>
          <div className={left < 0 ? "over" : ""}><b>{fmt(Math.abs(left))}</b><span>{left < 0 ? "over for the day" : "left for the day"}</span></div>
          <div><b>{grams(eaten, "protein")} g</b><span>protein, of about {numbers.protein} g</span></div>
        </div>
        <div className="bar" aria-hidden><i className={left < 0 ? "over" : ""} style={{ width: `${Math.min(100, (calories(eaten) / Math.max(budget, 1)) * 100)}%` }} /></div>

        <form className="chat-box logbox" onSubmit={(e) => { e.preventDefault(); ask(); }}>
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
            <button type="button" className="attach" aria-label="Take or choose photos of your food" title={`Take or choose up to ${MOST_PHOTOS} photos of your food`} disabled={!me.spotter} onClick={() => picker.current?.click()}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 8h3l2-3h6l2 3h3v11H4zM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6" /></svg>
            </button>
            <input ref={picker} type="file" accept="image/*" multiple hidden onChange={async (e) => { const added = await addPhotos(photos, e.target.files); e.target.value = ""; setPhotos(added.photos); setNote(added.note ? { text: added.note, bad: true } : null); }} />
            <textarea rows={1} value={said} maxLength={2000} disabled={!me.spotter} placeholder={me.spotter ? "What did you eat? Type it, paste a list, or add photos" : `Connect ${name} to log by typing or photo`} aria-label="What you ate"
              onChange={(e) => setSaid(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } }} />
            <button className="btn primary" disabled={busy || !me.spotter || (!said.trim() && !photos.length)}>Log it</button>
          </div>
        </form>
        {busy && <p style={{ marginTop: 10 }}><Thinking>{name} is working out the calories…</Thinking></p>}
        {note && <div className={note.bad ? "problem" : "note"} style={{ marginTop: 10 }}><Formatted text={note.text} /></div>}
        {!me.spotter && <p className="quiet small" style={{ marginTop: 8 }}><Link href="/spotter">Connect {name}</Link> and he works out the calories from what you type or photograph. Until then, add food by hand below.</p>}

        <div className="foods">
          {eaten.length === 0 && <p className="quiet">Nothing logged for this day yet.</p>}
          {eaten.map((f) => (
            <div className="food" key={f.id}>
              <div><b>{f.name}</b><span>{[f.portion, f.protein != null ? `${f.protein} g protein` : "", f.by === "spotter" ? `estimated by ${name}` : ""].filter(Boolean).join(" · ")}</span></div>
              <span className="kc">{fmt(f.calories)}</span>
              <button className="past-x" aria-label={`Remove ${f.name}`} onClick={() => update((s) => { s.food = s.food.filter((x) => x.id !== f.id); })}>×</button>
            </div>
          ))}
          <form className="food add" onSubmit={(e) => { e.preventDefault(); addByHand(); }}>
            <input placeholder="Add by hand: food" maxLength={120} value={byHand.name} aria-label="Food" onChange={(e) => setByHand({ ...byHand, name: e.target.value })} />
            <input placeholder="kcal" inputMode="numeric" value={byHand.kcal} aria-label="Calories" onChange={(e) => setByHand({ ...byHand, kcal: e.target.value })} />
            <button className="btn sm">Add</button>
          </form>
        </div>
      </div>

      <div className="card">
        <div className="card-head"><h2>This week</h2><span className="small quiet">{logged.length} of 7 days logged</span></div>
        {logged.length === 0
          ? <p className="quiet">Log a day of eating and this shows how the week is going.</p>
          : <p>Across the {logged.length} day{logged.length === 1 ? "" : "s"} you logged, you ate about <b>{fmt(Math.abs(shortfall))} kcal {shortfall >= 0 ? "less" : "more"}</b> than you burned, which is roughly <b>{(Math.abs(shortfall) / KCAL_PER_LB).toFixed(1)} lb</b> of fat {shortfall >= 0 ? "lost" : "gained"}. The plan for those days was a deficit of {fmt(numbers.deficit * logged.length)}.</p>}
        <p className="quiet small" style={{ marginTop: 10 }}>All of these are estimates: maintenance from a standard formula, food from typical portions, workouts from how long and how hard a session is. Treat them as a guide and watch the trend on the scale. This is not medical advice.</p>
      </div>
    </>
  );
}
