import type { Block, Day, Food, Profile } from "./types";

// The calorie arithmetic, shared by the page, the board and the assistant.
// Every number here is an estimate from standard formulas, good to within
// perhaps ten or fifteen percent for most people, and the page says so.

const KG = 0.45359237;
const CM = 2.54;
export const KCAL_PER_LB = 3500;

export const ACTIVITY: Record<Profile["activity"], { label: string; factor: number }> = {
  desk: { label: "Mostly sitting", factor: 1.2 },
  feet: { label: "On my feet much of the day", factor: 1.375 },
  physical: { label: "Physical job", factor: 1.55 },
};

export const complete = (p: Profile): p is Profile & { age: number; heightIn: number; weightLb: number } => p.age != null && p.heightIn != null && p.weightLb != null;

const bmiAt = (lb: number, inches: number) => (lb * KG) / ((inches * CM) / 100) ** 2;
const lbAtBmi = (bmi: number, inches: number) => (bmi * ((inches * CM) / 100) ** 2) / KG;

/** Calories burned at complete rest (Mifflin-St Jeor). With no sex given, the midpoint of the two formulas. */
function restingBurn(p: { sex: Profile["sex"]; age: number; heightIn: number; weightLb: number }) {
  const offset = p.sex === "male" ? 5 : p.sex === "female" ? -161 : -78;
  return 10 * p.weightLb * KG + 6.25 * p.heightIn * CM - 5 * p.age + offset;
}

/** The lightest weight this site will aim for: the bottom of the healthy range for the height. */
export const lightestLb = (heightIn: number) => Math.ceil(lbAtBmi(18.5, heightIn));

/** A first target from the profile alone: toward the middle of the healthy range, but no more than a tenth of body weight at a time. */
export function suggestedTarget(p: Profile): number | null {
  if (!complete(p)) return null;
  const middle = lbAtBmi(22, p.heightIn);
  if (p.weightLb <= middle) return Math.round(p.weightLb);
  return Math.round(Math.max(middle, p.weightLb * 0.9));
}

export type Plan = {
  /** Calories to stay the same weight on a day with no workout. */
  maintenance: number;
  /** The largest daily shortfall worth running: fast enough to see, slow enough to keep muscle and energy. Zero when there is nothing to lose. */
  deficit: number;
  /** What to eat on a day with no workout: maintenance less the deficit. */
  eat: number;
  /** Never eat below this, whatever the arithmetic says. */
  floor: number;
  bmi: number;
  target: number | null;
  /** Pounds a week at this deficit, and how long the target takes. */
  perWeek: number;
  weeks: number | null;
  /** Protein to hold on to muscle while losing fat, in grams a day. */
  protein: number;
  /** Why the deficit is zero, when it is. */
  note: string;
};

export function plan(p: Profile): Plan | null {
  if (!complete(p)) return null;
  const maintenance = restingBurn(p) * ACTIVITY[p.activity].factor;
  const floor = p.sex === "male" ? 1500 : p.sex === "female" ? 1200 : 1350;
  const bmi = bmiAt(p.weightLb, p.heightIn);
  const target = p.targetLb ?? suggestedTarget(p);
  let note = "";
  let deficit = 0;
  if (bmi < 18.5) note = "You are below the healthy range for your height, so there is no deficit here. Eating at maintenance or above is the goal.";
  else if (target != null && target >= p.weightLb) note = "You are at your target, so there is no deficit: eat at maintenance to hold it.";
  else {
    // The smallest of: 1% of body weight a week, a quarter of maintenance, 1,000 a day, and whatever keeps eating above the floor.
    deficit = Math.max(0, Math.min((p.weightLb * 0.01 * KCAL_PER_LB) / 7, maintenance * 0.25, 1000, maintenance - floor));
    deficit = Math.floor(deficit / 50) * 50;
    if (deficit === 0) note = "Your maintenance is already close to the least anyone should eat, so the deficit has to come from moving more, not eating less.";
  }
  const perWeek = (deficit * 7) / KCAL_PER_LB;
  return {
    maintenance: Math.round(maintenance / 10) * 10,
    deficit,
    eat: Math.round((maintenance - deficit) / 10) * 10,
    floor, bmi, target, perWeek,
    weeks: target != null && perWeek > 0 && target < p.weightLb ? Math.ceil((p.weightLb - target) / perWeek) : null,
    protein: Math.round((p.weightLb * 0.8) / 5) * 5,
    note,
  };
}

// ---- Calories burned by a workout ----

/** Effort of a block in METs (multiples of resting burn), from the kind of block it is. */
function effort(block: Block): number {
  const title = block.title.toLowerCase();
  if (/cool|stretch|mobility/.test(title)) return 2.3;
  if (/warm/.test(title)) return 3;
  if (/condition|interval|cardio|hiit|finisher/.test(title)) return 8;
  return block.superset ? 6 : 5;
}

/** Minutes a session is written to take ("~30 min"); half an hour when it does not say. */
const minutes = (day: Day) => { const n = parseFloat(day.time.replace(/[^\d.]/g, " ").trim()); return n > 0 && n < 300 ? n : 30; };

/**
 * Calories each exercise in a day burns beyond resting, by exercise id. The
 * session's minutes are shared equally among its exercises; each burns its
 * block's effort for that long. Empty when the weight is not known.
 */
export function burnByExercise(day: Day, weightLb: number | null): Record<string, number> {
  const count = day.blocks.reduce((n, b) => n + b.exercises.length, 0);
  if (!weightLb || !count) return {};
  const hours = minutes(day) / count / 60;
  const out: Record<string, number> = {};
  for (const block of day.blocks) for (const e of block.exercises) out[e.id] = Math.round((effort(block) - 1) * weightLb * KG * hours);
  return out;
}
export const total = (numbers: Record<string, number>) => Object.values(numbers).reduce((a, b) => a + b, 0);

// ---- The food log ----

export const eatenOn = (food: Food[], date: string) => food.filter((f) => f.date === date);
export const calories = (food: Food[]) => Math.round(food.reduce((n, f) => n + f.calories, 0));
export const grams = (food: Food[], key: "protein" | "carbs" | "fat") => Math.round(food.reduce((n, f) => n + (f[key] ?? 0), 0));

/** The seven dates of the Monday-to-Sunday week that holds a date. */
export function weekOf(date: string): string[] {
  const [y, m, d] = date.split("-").map(Number);
  const day = new Date(y, m - 1, d);
  const monday = new Date(y, m - 1, d - ((day.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => {
    const x = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  });
}
export const shiftDate = (date: string, days: number) => { const [y, m, d] = date.split("-").map(Number); const x = new Date(y, m - 1, d + days); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
