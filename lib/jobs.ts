import crypto from "node:crypto";
import * as store from "./store";

// Work the assistant does is a job on the server, not something a page waits
// on: it carries on after the person leaves the page or closes the browser,
// and its result is kept until they come back for it. A job can be told to
// wait for another, which is how follow-up messages queue up behind the one
// being answered.
export type Job = {
  id: string;
  /** "chat" is a message to the assistant; "food" is logging food from the Calorie page. */
  kind: "chat" | "food";
  /** "queued" is waiting for the job before it. */
  status: "queued" | "running" | "done" | "error";
  startedAt: string;
  finishedAt?: string;
  reply?: string;
  changed?: boolean;
  error?: string;
  /** A page that was on screen has picked up the result, so no notification is needed. */
  seen?: boolean;
  /** While running: the answer as far as it has been written. Not stored; it lives only as long as the job runs. */
  partial?: string;
};
type Result = { reply: string; changed: boolean };
/** `say` reports the answer so far, while it is still being written. */
type Work = (signal: AbortSignal, say: (soFar: string) => void) => Promise<Result>;
/** Builds a job's work when it is about to start, given the job it waited for, if any. May throw if the request is no good. */
type Make = (job: Job, previous?: Job) => Work;
type Waiting = { owner: string; after: string; make: Make; explain: (error: unknown) => string; done?: (job: Job) => void };

const KEEP = 30;
/** Longer than any request to a model is allowed to run. A job still "running" after this was cut off by a restart. */
const LOST_AFTER = 12 * 60_000;
/** Running at once, per person, and waiting in line. A small self-hosted model can only do one thing at a time anyway. */
const AT_ONCE = 3;
const IN_LINE = 8;
export const STOPPED = "Stopped.";

const g = globalThis as { __wakesetJobs?: Map<string, AbortController>; __wakesetQueue?: Map<string, Waiting>; __wakesetSoFar?: Map<string, string> };
const soFar = (g.__wakesetSoFar ??= new Map());
const running = (g.__wakesetJobs ??= new Map());
const waiting = (g.__wakesetQueue ??= new Map());
const read = (owner: string) => store.read<Job[]>(owner, "jobs", []);
const write = (owner: string, jobs: Job[]) => store.write(owner, "jobs", jobs.slice(-KEEP));
const change = (owner: string, id: string, fields: Partial<Job>) => write(owner, read(owner).map((j) => (j.id === id ? { ...j, ...fields } : j)));
const now = () => new Date().toISOString();

/** A person's recent jobs, oldest first. One that a restart cut off is reported as failed. */
export function listJobs(owner: string, onScreen = false): Job[] {
  const jobs = read(owner);
  let dirty = false;
  for (const job of jobs) {
    const alive = job.status === "running" ? running.has(job.id) : job.status === "queued" ? waiting.has(job.id) : true;
    if (!alive && Date.now() - Date.parse(job.startedAt) > 5_000) {
      Object.assign(job, { status: "error", error: Date.now() - Date.parse(job.startedAt) > LOST_AFTER ? "That took too long and was stopped." : "The server restarted before this finished. Send it again.", finishedAt: now() });
      dirty = true;
    }
    if (onScreen && (job.status === "done" || job.status === "error") && !job.seen) { job.seen = true; dirty = true; }
  }
  if (dirty) write(owner, jobs);
  return jobs.map((job) => (job.status === "running" && soFar.get(job.id) ? { ...job, partial: soFar.get(job.id) } : job));
}

/** Runs a job's work, records how it ended, then starts whatever was waiting for it. */
function run(owner: string, job: Job, work: Work, explain: (error: unknown) => string, done?: (job: Job) => void) {
  const control = new AbortController();
  running.set(job.id, control);
  void (async () => {
    let fields: Partial<Job>;
    try {
      fields = { status: "done", ...(await work(control.signal, (text) => soFar.set(job.id, text))) };
    } catch (error) {
      if (!control.signal.aborted) console.error("job failed", error);
      fields = { status: "error", error: control.signal.aborted ? STOPPED : explain(error) };
    }
    running.delete(job.id);
    soFar.delete(job.id);
    change(owner, job.id, { ...fields, finishedAt: now() });
    const finished = { ...job, ...fields } as Job;
    next(finished);
    if (done && !control.signal.aborted) {
      // Give a page that is on screen a moment to pick the result up; only if none does is a notification worth sending.
      setTimeout(() => { const latest = read(owner).find((j) => j.id === job.id); if (latest) done(latest); }, 6_000);
    }
  })();
}

/** Starts the jobs that were waiting for this one. Stopping a job stops the ones lined up behind it too. */
function next(finished: Job) {
  for (const [id, entry] of [...waiting]) {
    if (entry.after !== finished.id) continue;
    waiting.delete(id);
    const job = read(entry.owner).find((j) => j.id === id);
    if (!job) continue;
    if (finished.error === STOPPED) {
      change(entry.owner, id, { status: "error", error: STOPPED, finishedAt: now() });
      next({ ...job, status: "error", error: STOPPED });
      continue;
    }
    begin(entry.owner, job, entry.make, entry.explain, entry.done, finished);
  }
}

function begin(owner: string, job: Job, make: Make, explain: (error: unknown) => string, done: ((job: Job) => void) | undefined, previous?: Job) {
  let work: Work;
  try {
    work = make(job, previous);
  } catch (error) {
    // The request itself was no good. Whatever was waiting behind it still gets its turn.
    const fields = { status: "error" as const, error: explain(error), finishedAt: now() };
    change(owner, job.id, fields);
    next({ ...job, ...fields });
    return;
  }
  change(owner, job.id, { status: "running" });
  run(owner, { ...job, status: "running" }, work, explain, done);
}

/**
 * Starts work in the background and returns its job at once. With `after`,
 * the job waits in line until that job has finished. `done` runs a few
 * seconds after the job ends, with whether a page on screen has shown the result.
 * A request that is no good from the start is thrown here, not made into a job.
 */
export function startJob(owner: string, kind: Job["kind"], make: Make, explain: (error: unknown) => string, done?: (job: Job) => void, after?: string): Job {
  const jobs = read(owner);
  const ahead = after ? jobs.find((j) => j.id === after) : undefined;
  const mustWait = Boolean(ahead && ((ahead.status === "running" && running.has(ahead.id)) || (ahead.status === "queued" && waiting.has(ahead.id))));
  const job: Job = { id: crypto.randomBytes(8).toString("hex"), kind, status: mustWait ? "queued" : "running", startedAt: now() };
  if (mustWait) {
    if (jobs.filter((j) => j.status === "queued" && waiting.has(j.id)).length >= IN_LINE) throw new Error("That is a lot waiting in line. Let some of it finish first.");
    write(owner, [...jobs, job]);
    waiting.set(job.id, { owner, after: after!, make, explain, done });
    return job;
  }
  if (jobs.filter((j) => j.status === "running" && running.has(j.id)).length >= AT_ONCE) throw new Error("A few requests are still being worked on. Wait for one to finish.");
  const work = make(job, ahead);
  write(owner, [...jobs, job]);
  run(owner, job, work, explain, done);
  return job;
}

/** Stops a job, and with it everything lined up behind it. */
export function cancelJob(owner: string, id: string) {
  const job = read(owner).find((j) => j.id === id);
  if (!job) return;
  if (waiting.has(id)) {
    waiting.delete(id);
    change(owner, id, { status: "error", error: STOPPED, finishedAt: now() });
    next({ ...job, status: "error", error: STOPPED });
  } else running.get(id)?.abort();
}
