// What a service says beside the key it mints: no secret, kept with the sealed key and shown in Settings.
import { isObject } from "@clankerlabs/common/core/values";
import { hasControls } from "../shared/text.ts";
import { list, parseJson } from "../shared/json.ts";
import { type ConnectServer, discoveredUrl, httpsUrl } from "./servers.ts";

interface Named {
  readonly id: string;
  readonly label: string;
}
export interface Summary {
  /** Whose account at the service. */
  readonly account?: Named;
  /** What the key covers there, chosen at the service. */
  readonly workspaces?: readonly Named[];
  /** Where to change that. */
  readonly manageUrl?: string;
}

/** The most workspaces a summary lists; an answer naming more keeps none. */
export const MAX_WORKSPACES = 100;
const MAX_ID = 128;
const MAX_LABEL = 120;
const MAX_MANAGE_URL = 2048;

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= max && !hasControls(text) ? text : null;
}

function namedOf(value: unknown): Named | null {
  if (!isObject(value)) return null;
  const id = cleanText(
    Number.isSafeInteger(value.id) ? String(value.id) : value.id,
    MAX_ID,
  );
  const label = cleanText(value.label, MAX_LABEL);
  return id && label ? { id, label } : null;
}

/** Each part checked on its own, and left out when it is not one. */
function summaryOf(
  value: unknown,
  manageUrl: (value: unknown) => string | null,
): Summary {
  if (!isObject(value)) return {};
  const account = namedOf(value.account);
  const workspaces = list(value.workspaces).map(namedOf);
  const manage =
    typeof value.manageUrl === "string" &&
    value.manageUrl.length <= MAX_MANAGE_URL
      ? manageUrl(value.manageUrl)
      : null;
  return {
    ...(account ? { account } : {}),
    ...(Array.isArray(value.workspaces) &&
    workspaces.length <= MAX_WORKSPACES &&
    workspaces.every((w) => w !== null)
      ? { workspaces }
      : {}),
    ...(manage ? { manageUrl: manage } : {}),
  };
}

// The site a host is on: an IP address or a name of one or two labels is its own; a longer name drops its first label (so
// api.example.com and app.example.com are one site). No public-suffix list: what remains is compared exactly.
function siteOf(hostname: string): string {
  if (hostname.startsWith("[") || /^\d+(\.\d+){3}$/.test(hostname))
    return hostname;
  const labels = hostname.split(".");
  return labels.length >= 3 ? labels.slice(1).join(".") : hostname;
}

/**
 * The summary of a mint answer, or null when there is nothing to keep. Its manage page must be on the site of the service
 * or of its `issuer`. Never reads `key`.
 */
export function mintSummary(
  body: unknown,
  server: Pick<ConnectServer, "url">,
  issuer: string,
): Summary | null {
  const sites = [server.url, issuer].map((url) =>
    siteOf(new URL(url).hostname),
  );
  const summary = summaryOf(body, (value) => {
    const url = discoveredUrl(value, server.url);
    return url && sites.includes(siteOf(new URL(url).hostname)) ? url : null;
  });
  return Object.keys(summary).length ? summary : null;
}

/** A stored summary, checked again as it is read. */
export const storedSummary = (text: string | null): Summary =>
  text ? summaryOf(parseJson(text), httpsUrl) : {};
