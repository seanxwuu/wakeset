// WakeSet's service worker. Its only job is notifications: it shows one when
// the server says the assistant has finished, and opens the right page when
// it is tapped. It caches nothing, so the site is always the live one.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch { /* a push with no readable body still gets a notification */ }
  const title = typeof message.title === "string" ? message.title : "WakeSet";
  event.waitUntil(self.registration.showNotification(title, {
    body: typeof message.body === "string" ? message.body : "Spotter has finished.",
    tag: typeof message.tag === "string" ? message.tag : undefined,
    icon: "/icon.png",
    badge: "/icon.png",
    data: { url: typeof message.url === "string" && message.url.startsWith("/") ? message.url : "/" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // A WakeSet page that is already open is brought forward and sent to the right place.
    for (const page of pages) {
      if ("focus" in page) { await page.focus(); if ("navigate" in page) await page.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
