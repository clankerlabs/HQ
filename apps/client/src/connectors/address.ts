// src/connectors/address.ts -- a site my agent needs and its computer does not let it reach. It says so in a block of its answer
// (packages/coordinator/src/agent/prompt.ts tells it to); the app shows a card in its place, and only my own tap there allows it.
// Plain TypeScript (address.test.ts).

import { cutBlock } from "../chat/answer-block.ts";

export interface AskedAddress {
  readonly host: string;
  /** What it is for, in the agent's words. */
  readonly why: string;
}

/** One whole name, as the gateway takes it (apps/gateway/src/connect/addresses.ts). */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

function read(value: unknown): AskedAddress | null {
  const v = value as Partial<AskedAddress> | null;
  const host = typeof v?.host === "string" ? v.host.trim().toLowerCase() : "";
  const why = typeof v?.why === "string" ? v.why.trim() : "";
  return HOST.test(host) ? { host, why } : null;
}

/** An answer without the block, and the site it asks for (src/chat/answer-block.ts). */
export const addressIn = (answer: string, going = false) =>
  cutBlock(answer, "address", read, going);
