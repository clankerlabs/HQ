// sw.js -- the app's part that runs with the app closed. It does one thing: it shows the alert the gateway
// sent (apps/gateway/src/push) and opens what it is about when it is tapped. It keeps no copy of the app
// and answers no request, so it can never serve an old version of anything.
//
// The body is "declarative" web push: `{web_push: 8030, notification: {title, body, navigate, tag}}`. A
// browser that knows it (iOS 18.4 and later) shows it even without this file.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

const windows = () =>
  self.clients.matchAll({ type: "window", includeUncontrolled: true });

// Safari takes the permission away from an app that hears an alert and shows none, so there it always shows.
const MUST_SHOW =
  /apple/i.test(self.navigator.vendor || "") ||
  /iPhone|iPad/.test(self.navigator.userAgent);

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let note = null;
      try {
        note = event.data.json().notification;
      } catch {
        // not a note of this app
      }
      if (!note || !note.title)
        note = {
          title: "Something needs you",
          body: "",
          navigate: `${self.location.origin}/`,
          tag: "news",
        };
      // The person is looking at the app: Home and its count have already changed in front of them.
      if (!MUST_SHOW && (await windows()).some((w) => w.focused)) return;
      await self.registration.showNotification(note.title, {
        body: note.body,
        tag: note.tag,
        renotify: Boolean(note.tag),
        icon: "/icon.png",
        data: { navigate: note.navigate },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      let to;
      try {
        to = new URL(event.notification.data.navigate, self.location.origin);
      } catch {
        to = new URL("/", self.location.origin);
      }
      if (to.origin !== self.location.origin) return;
      const [open] = await windows();
      if (!open) return void (await self.clients.openWindow(to.href));
      // The app is open somewhere: it goes there itself, and keeps what is typed in it.
      // A browser may refuse the focus; the app still goes to what was tapped.
      await open.focus().catch(() => {});
      open.postMessage({ type: "open", path: `${to.pathname}${to.search}` });
    })(),
  );
});
