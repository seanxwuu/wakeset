import * as store from "./store";
import { EMPTY, State, uniqueIds } from "./types";

export class Conflict extends Error {
  constructor(public state: State) {
    super("This routine was changed somewhere else. Showing the latest version.");
  }
}

/** A person's saved state. Anything saved before a field existed gets that field's empty value. */
export const getState = (owner: string): State => ({ ...EMPTY, ...store.read<Partial<State>>(owner, "state", {}) });

/** Saves what the browser sent, unless someone saved after the copy it started from. */
export function putState(owner: string, input: unknown): State {
  const current = getState(owner);
  // A tab still running an older version of the page does not know the newer fields. Keep what is saved for those, so it cannot wipe them.
  const raw = (input ?? {}) as Record<string, unknown>;
  const filled = { ...raw, profile: raw.profile ?? current.profile, food: raw.food ?? current.food, checkedOn: raw.checkedOn ?? current.checkedOn, burned: raw.burned ?? current.burned };
  const parsed = State.safeParse(filled);
  if (!parsed.success) throw new Error("That routine could not be saved: " + (parsed.error.issues[0]?.message ?? "it is not in the expected shape") + ".");
  if (parsed.data.rev !== current.rev) throw new Conflict(current);
  return save(owner, parsed.data);
}

/** Writes a state as the next revision, dropping checks and weights for exercises that no longer exist. */
export function save(owner: string, state: State): State {
  const routine = state.routine ? uniqueIds(state.routine) : null;
  const ids = new Set(routine?.days.flatMap((d) => d.blocks.flatMap((b) => b.exercises.map((e) => e.id))) ?? []);
  const keep = <T,>(map: Record<string, T>) => Object.fromEntries(Object.entries(map).filter(([id]) => ids.has(id)));
  const next: State = {
    routine,
    week: state.week,
    day: routine?.days.some((d) => d.id === state.day) ? state.day : (routine?.days[0]?.id ?? ""),
    checks: keep(state.checks),
    weights: keep(state.weights),
    rev: getState(owner).rev + 1,
    profile: state.profile,
    // Newest first when trimming, so a long history drops its oldest days.
    food: [...state.food].sort((a, b) => a.date.localeCompare(b.date)).slice(-2000),
    checkedOn: keep(state.checkedOn),
    burned: Object.fromEntries(Object.entries(state.burned).sort(([a], [b]) => a.localeCompare(b)).slice(-120).map(([d, n]) => [d, Math.round(n)])),
  };
  store.write(owner, "state", next);
  return next;
}
