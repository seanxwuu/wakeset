import * as webpush from "web-push";
import { z } from "zod";
import * as store from "./store";

// Notifications to a phone or computer when the assistant finishes while the
// site is not on screen. This is standard Web Push: the browser gives the
// site an address at its own push service, and the server sends a short
// encrypted message there, signed with a key pair made on first use.
type Keys = { publicKey: string; privateKey: string };
type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };

// The address comes from the browser, so it is only ever used if it belongs to a real push service.
// Otherwise the server could be told to send requests anywhere.
const SERVICES = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "notify.windows.com", "push.services.mozilla.com"];
const allowed = (endpoint: string) => {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && SERVICES.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
};

const Sub = z.object({ endpoint: z.string().max(1000).refine(allowed, "That is not a push service this site knows."), keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }) });

function keys(): Keys {
  let saved = store.read<Keys | null>(store.SYSTEM, "push-keys", null);
  if (!saved) store.write(store.SYSTEM, "push-keys", (saved = webpush.generateVAPIDKeys()));
  return saved;
}
export const publicKey = () => keys().publicKey;

const subs = (owner: string) => store.read<Subscription[]>(owner, "push", []);
export const subscribed = (owner: string) => subs(owner).length > 0;

/** Remembers a browser to notify. The newest five are kept. */
export function subscribe(owner: string, input: unknown, site: string) {
  const parsed = Sub.safeParse(input);
  if (!parsed.success) throw new Error("This browser's notification address could not be used.");
  const sub = parsed.data;
  store.write(owner, "push", [...subs(owner).filter((s) => s.endpoint !== sub.endpoint), sub].slice(-5));
  // Push services want to know which site is sending. Remembered from the first browser that subscribes.
  if (!store.read<string>(store.SYSTEM, "push-site", "") && /^[\w.-]+(:\d+)?$/.test(site)) store.write(store.SYSTEM, "push-site", site);
}
export function unsubscribe(owner: string, endpoint: unknown) {
  store.write(owner, "push", subs(owner).filter((s) => s.endpoint !== String(endpoint ?? "")));
}

/** Sends a notification to every browser the person turned notifications on in. A browser that has gone is forgotten. */
export async function notify(owner: string, message: { title: string; body: string; url: string; tag: string }) {
  const list = subs(owner);
  if (!list.length) return;
  const { publicKey: pub, privateKey } = keys();
  const site = store.read<string>(store.SYSTEM, "push-site", "") || "wakeset.invalid";
  await Promise.all(list.map(async (sub) => {
    if (!allowed(sub.endpoint)) return unsubscribe(owner, sub.endpoint);
    try {
      await webpush.sendNotification(sub, JSON.stringify(message), { vapidDetails: { subject: `https://${site}`, publicKey: pub, privateKey }, TTL: 3600, urgency: "normal", timeout: 15_000 });
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) unsubscribe(owner, sub.endpoint);
      else console.error("push failed", status ?? error);
    }
  }));
}
