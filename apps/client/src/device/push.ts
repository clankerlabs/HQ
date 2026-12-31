// src/device/push.ts -- alerts on this device with the app closed: the browser's subscription, kept in step
// with the person's choice and the permission. The gateway sends them (apps/gateway/src/push), src/sw.js
// shows them. A browser that has none keeps the notifications the open page shows by itself.
import { useEffect } from "react";

import type { Api } from "@/api/api.ts";
import { useApp } from "../app/app-context.tsx";
import { notificationsAllowed } from "../app/hooks.ts";
import { readQuiet } from "./quiet.ts";

let on = false;
let synced = "";

/** Does this device hear from the gateway with the app closed? */
export const pushOn = (): boolean => on;

const supported = () =>
  "serviceWorker" in navigator && "PushManager" in globalThis;
const keyOf = (s: PushSubscription): string => {
  const raw = s.options.applicationServerKey;
  return raw
    ? btoa(String.fromCharCode(...new Uint8Array(raw)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")
    : "";
};

async function subscribe(api: Api, workspace: string): Promise<void> {
  const [reg, { key }] = await Promise.all([
    navigator.serviceWorker
      .register("/sw.js")
      .then(() => navigator.serviceWorker.ready),
    api.pushKey(workspace),
  ]);
  let sub = await reg.pushManager.getSubscription();
  // Another gateway's key, or this one's before it was made anew: nothing sent with the present key would arrive.
  if (sub && keyOf(sub) !== key) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key,
  });
  await api.pushAdd(workspace, sub.toJSON(), globalThis.location.origin);
}

/** This device stops hearing: the choice was turned off, or the person signs out. Never throws. */
export async function dropPush(api: Api, workspace: string): Promise<void> {
  synced = "";
  on = false;
  if (!supported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    await Promise.allSettled([
      api.pushDrop(workspace, sub.endpoint),
      sub.unsubscribe(),
    ]);
  } catch {
    /* a browser that keeps no subscriptions has none to end */
  }
}

/** Keeps this device's subscription as the person wants it, and opens what a tapped alert is about. */
export function usePush(): void {
  const { api, settings, workspace, me, gateway, go } = useApp();
  const login = me?.login;
  useEffect(() => {
    if (!gateway && login && workspace) void readQuiet(api, workspace);
  }, [api, workspace, login, gateway]);
  useEffect(() => {
    // The app's own gateway only: a browser keeps one subscription for an app, signed by one gateway.
    if (gateway || !login || !workspace || !settings || !supported()) return;
    const wanted = notificationsAllowed(settings.notifications);
    const now = `${login}:${workspace}:${wanted}`;
    if (now === synced) return;
    synced = now;
    if (!wanted) {
      void dropPush(api, workspace).then(() => (synced = now));
      return;
    }
    subscribe(api, workspace).then(
      () => (on = true),
      // Tried again at the next start of the app; until then the open page shows its own.
      () => (on = false),
    );
  }, [api, settings, workspace, login, gateway]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return undefined;
    const open = (e: MessageEvent) => {
      if (
        e.data?.type === "open" &&
        typeof e.data.path === "string" &&
        /^\/(?!\/)/.test(e.data.path)
      )
        go(e.data.path);
    };
    navigator.serviceWorker.addEventListener("message", open);
    return () => navigator.serviceWorker.removeEventListener("message", open);
  }, [go]);
}
