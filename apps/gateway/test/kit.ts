import { createHmac, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

// `expectTable` of the lifecycle kit: a table that decides every (state, event) pair of a lifecycle.
export { expectTable } from "@clankerlabs/common/core/lifecycle-test";

/** The key pair of a GitHub App. */
export const appKeys = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

/** The database files of one kind of Durable Object. */
export const objectFiles = (dataDir: string, key: string) => {
  const dir = path.join(dataDir, "objects", key);
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
        .map((f) => path.join(dir, f))
    : [];
};

/** One cell of a lifecycle table. */
export const to = (state: string, effects?: string[]) =>
  effects ? { to: state, effects } : { to: state };

/** What a pod shows the broker: its subject and its repositories, signed as the engine signs them. */
export const podCapability = (
  secret: string,
  subject: string,
  repos: string[],
) => {
  const canonical = [...new Set(repos.map((r) => r.toLowerCase()))].sort();
  const key = createHmac("sha256", secret)
    .update("factory-git-broker")
    .digest("hex");
  return createHmac("sha256", key)
    .update(`pod-repos-v1\n${subject}\n${canonical.join(",")}`)
    .digest("hex");
};
