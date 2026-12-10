import { api } from "./board";

// Turning phone and desktop notifications on and off for this browser.
export type PushState = "unsupported" | "blocked" | "off" | "on";

const supported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** The service worker, registered on first need. */
const worker = () => navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready);

export async function pushState(): Promise<PushState> {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  const registration = await navigator.serviceWorker.getRegistration("/sw.js");
  return (await registration?.pushManager.getSubscription()) ? "on" : "off";
}

/** Asks for permission, subscribes this browser and tells the server. Throws with a message a person can act on. */
export async function enablePush(): Promise<void> {
  if (!supported()) throw new Error("This browser cannot show notifications from a website. On an iPhone, add WakeSet to your home screen first (Share, then Add to Home Screen) and open it from there.");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this site. Allow them in the browser's site settings, then try again.");
  const registration = await worker();
  const { key } = await api<{ key: string }>("GET", "push");
  const subscription = (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  await api("POST", "push", { subscription: subscription.toJSON() });
}

export async function disablePush(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration("/sw.js");
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await api("DELETE", "push", { endpoint: subscription.endpoint }).catch(() => {});
  await subscription.unsubscribe();
}
