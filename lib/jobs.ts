import crypto from "node:crypto";
import * as store from "./store";

// Work the assistant does is a job on the server, not something a page waits
// on: it carries on after the person leaves the page or closes the browser,
// and its result is kept until they come back for it.
export type Job = {
  id: string;
  /** "chat" is a message to the assistant; "food" is logging food from the Calorie page. */
  kind: "chat" | "food";
  status: "running" | "done" | "error";
  startedAt: string;
  finishedAt?: string;
  reply?: string;
  changed?: boolean;
  error?: string;
  /** A page that was on screen has picked up the result, so no notification is needed. */
  seen?: boolean;
};
type Result = { reply: string; changed: boolean };

const KEEP = 20;
/** Longer than any request to a model is allowed to run. A job still "running" after this was cut off by a restart. */
const LOST_AFTER = 12 * 60_000;
/** At once, per person. A small self-hosted model can only do one thing at a time anyway. */
const AT_ONCE = 3;

const running = ((globalThis as { __wakesetJobs?: Map<string, AbortController> }).__wakesetJobs ??= new Map());
const read = (owner: string) => store.read<Job[]>(owner, "jobs", []);
const write = (owner: string, jobs: Job[]) => store.write(owner, "jobs", jobs.slice(-KEEP));
const change = (owner: string, id: string, fields: Partial<Job>) => write(owner, read(owner).map((j) => (j.id === id ? { ...j, ...fields } : j)));

/** A person's recent jobs, oldest first. One that a restart cut off is reported as failed. */
export function listJobs(owner: string, onScreen = false): Job[] {
  const jobs = read(owner);
  let dirty = false;
  for (const job of jobs) {
    if (job.status === "running" && !running.has(job.id) && Date.now() - Date.parse(job.startedAt) > 5_000) {
      Object.assign(job, { status: "error", error: Date.now() - Date.parse(job.startedAt) > LOST_AFTER ? "That took too long and was stopped." : "The server restarted before this finished. Send it again.", finishedAt: new Date().toISOString() });
      dirty = true;
    }
    if (onScreen && job.status !== "running" && !job.seen) { job.seen = true; dirty = true; }
  }
  if (dirty) write(owner, jobs);
  return jobs;
}

/**
 * Starts work in the background and returns its job at once. `after` runs
 * when it has finished, a few seconds later, with whether a page on screen
 * has already shown the result.
 */
export function startJob(owner: string, kind: Job["kind"], work: (signal: AbortSignal) => Promise<Result>, explain: (error: unknown) => string, after?: (job: Job) => void): Job {
  if (read(owner).filter((j) => j.status === "running" && running.has(j.id)).length >= AT_ONCE) throw new Error("A few requests are still being worked on. Wait for one to finish.");
  const job: Job = { id: crypto.randomBytes(8).toString("hex"), kind, status: "running", startedAt: new Date().toISOString() };
  write(owner, [...read(owner), job]);
  const control = new AbortController();
  running.set(job.id, control);
  void (async () => {
    let fields: Partial<Job>;
    try {
      fields = { status: "done", ...(await work(control.signal)) };
    } catch (error) {
      if (!control.signal.aborted) console.error("job failed", error);
      fields = { status: "error", error: control.signal.aborted ? "Stopped." : explain(error) };
    }
    running.delete(job.id);
    change(owner, job.id, { ...fields, finishedAt: new Date().toISOString() });
    if (after && !control.signal.aborted) {
      // Give a page that is on screen a moment to pick the result up; only if none does is a notification worth sending.
      setTimeout(() => { const now = read(owner).find((j) => j.id === job.id); if (now) after(now); }, 6_000);
    }
  })();
  return job;
}

export function cancelJob(owner: string, id: string) {
  if (!read(owner).some((j) => j.id === id)) return;
  running.get(id)?.abort();
}
