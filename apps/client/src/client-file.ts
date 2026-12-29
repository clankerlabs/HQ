// src/client-file.ts -- the file a service gives for the app a manager made there, read instead of typed (Google's
// "Download JSON"). Plain TypeScript (client-file.test.ts); the button is in app/TeamApp.tsx.

import { CONNECTORS } from './copy.ts';

export type ClientFile = { clientId: string; clientSecret: string; error?: undefined } | { error: string };

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const objectOf = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : null);

/** What the file says, or the sentence about what is wrong with it. `redirectUri`: the address the app must send people back to. */
export function clientOf(file: string, redirectUri: string): ClientFile {
  let all: Record<string, unknown> | null;
  try {
    all = objectOf(JSON.parse(file));
  } catch {
    all = null;
  }
  if (all && 'installed' in all) return { error: CONNECTORS.fileNotWeb };
  const web = objectOf(all?.web);
  const clientId = text(web?.client_id);
  const clientSecret = text(web?.client_secret);
  if (!clientId || !clientSecret) return { error: CONNECTORS.fileOther };
  // Said now: otherwise the first person who signs in finds out, at a page of the service's.
  if (!Array.isArray(web?.redirect_uris) || !web.redirect_uris.includes(redirectUri)) return { error: CONNECTORS.fileNoAddress };
  return { clientId, clientSecret };
}
