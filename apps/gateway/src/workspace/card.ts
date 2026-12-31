// An agent's description: who it is, for the people and agents who meet it in a workspace
// (`GET /w/:ws/agents/<login>.<name>/card`).
//
// This is the gateway's own description, not an A2A Agent Card. Its fields are named as A2A names them, and nothing in it
// says the agent can be called over A2A: no `supportedInterfaces` (a pod's agent speaks ACP to its runner), no
// `securitySchemes` or `signatures` (nothing here verifies them), and an empty `capabilities`, because there a claim means
// methods that work. Everything else is bounded and checked: it is shown to every member of the workspace.
// test/card.test.mjs pins all of this.
import { plainText } from "../shared/text.ts";
import { Refused } from "../shared/http.ts";
import { isObject, type JsonObject } from "../shared/json.ts";

const CARD_MAX_BYTES = 16 * 1024;
const MAX_SKILLS = 32;
const MAX_TAGS = 16;
const MAX_EXAMPLES = 8;
const MAX_MODES = 8;
const MEDIA_TYPE_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VERSION_RE = /^[0-9A-Za-z.+_-]{1,40}$/;

interface Skill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly examples?: readonly string[];
  readonly inputModes?: readonly string[];
  readonly outputModes?: readonly string[];
}
export interface Card {
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly provider?: { readonly organization: string; readonly url: string };
  readonly iconUrl?: string;
  readonly documentationUrl?: string;
  readonly capabilities: Record<string, never>;
  readonly defaultInputModes: readonly string[];
  readonly defaultOutputModes: readonly string[];
  readonly skills: readonly Skill[];
}
/** The few fields every list shows; the full card is one request away. */
export type CardSummary = Pick<Card, "name" | "description" | "version"> & {
  readonly iconUrl: string | null;
};

const bad = (detail: string): Refused => new Refused(400, "bad_card", detail);
const isEmpty = (value: unknown): value is undefined | null | "" =>
  value === undefined || value === null || value === "";

function text(value: unknown, field: string, max: number): string {
  if (isEmpty(value)) throw bad(`${field} is required`);
  if (typeof value !== "string") throw bad(`${field} must be a string`);
  const cleaned = plainText(value).trim();
  if (!cleaned) throw bad(`${field} is required`);
  if (cleaned.length > max)
    throw bad(`${field} is longer than ${max} characters`);
  return cleaned;
}

function httpsUrl(value: unknown, field: string): string {
  const url =
    typeof value === "string" && value.length <= 2048 ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password)
    throw bad(`${field} must be an https URL`);
  return url.toString();
}

function listOf<T>(
  value: unknown,
  field: string,
  max: number,
  each: (value: unknown, field: string) => T,
): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw bad(`${field} must be a list`);
  if (value.length > max) throw bad(`${field} has more than ${max} entries`);
  return value.map((entry, i) => each(entry, `${field}[${i}]`));
}

function mediaType(value: unknown, field: string): string {
  if (typeof value !== "string" || !MEDIA_TYPE_RE.test(value))
    throw bad(`${field} must be a media type`);
  return value.toLowerCase();
}

function skillOf(value: unknown, field: string): Skill {
  if (!isObject(value)) throw bad(`${field} must be an object`);
  const id = text(value.id, `${field}.id`, 64);
  if (!SKILL_ID_RE.test(id))
    throw bad(`${field}.id may hold letters, digits, '.', '_' and '-'`);
  const examples = listOf(
    value.examples,
    `${field}.examples`,
    MAX_EXAMPLES,
    (e, f) => text(e, f, 200),
  );
  const inputModes = listOf(
    value.inputModes,
    `${field}.inputModes`,
    MAX_MODES,
    mediaType,
  );
  const outputModes = listOf(
    value.outputModes,
    `${field}.outputModes`,
    MAX_MODES,
    mediaType,
  );
  return {
    id,
    name: text(value.name, `${field}.name`, 80),
    description: text(value.description, `${field}.description`, 500),
    tags: listOf(value.tags, `${field}.tags`, MAX_TAGS, (t, f) =>
      text(t, f, 40),
    ),
    ...(examples.length ? { examples } : {}),
    ...(inputModes.length ? { inputModes } : {}),
    ...(outputModes.length ? { outputModes } : {}),
  };
}

function providerOf(value: unknown): NonNullable<Card["provider"]> {
  if (!isObject(value)) throw bad("provider must be an object");
  const organization = text(value.organization, "provider.organization", 80);
  if (isEmpty(value.url)) throw bad("provider.url is required");
  return { organization, url: httpsUrl(value.url, "provider.url") };
}

/**
 * The description as it is kept and served; the refusal names the first field that is wrong. Unknown fields are dropped,
 * not refused, so a description written for a later version still registers what this one knows.
 */
export function cardOf(input: JsonObject): Card {
  if (JSON.stringify(input).length > CARD_MAX_BYTES)
    throw bad(`the card is larger than ${CARD_MAX_BYTES} bytes`);
  const name = text(input.name, "name", 80);
  const description = text(input.description, "description", 500);
  const version = text(input.version, "version", 40);
  if (!VERSION_RE.test(version))
    throw bad("version must be a version string such as 1.2.0");
  const skills = listOf(input.skills, "skills", MAX_SKILLS, skillOf);
  const twice = skills.find(
    (s, i) => skills.findIndex((other) => other.id === s.id) !== i,
  );
  if (twice) throw bad(`skills: '${twice.id}' appears twice`);
  return {
    name,
    description,
    version,
    ...(input.provider === undefined || input.provider === null
      ? {}
      : { provider: providerOf(input.provider) }),
    ...(isEmpty(input.iconUrl)
      ? {}
      : { iconUrl: httpsUrl(input.iconUrl, "iconUrl") }),
    ...(isEmpty(input.documentationUrl)
      ? {}
      : {
          documentationUrl: httpsUrl(
            input.documentationUrl,
            "documentationUrl",
          ),
        }),
    capabilities: {},
    defaultInputModes: listOf(
      input.defaultInputModes ?? ["text/plain"],
      "defaultInputModes",
      MAX_MODES,
      mediaType,
    ),
    defaultOutputModes: listOf(
      input.defaultOutputModes ?? ["text/plain"],
      "defaultOutputModes",
      MAX_MODES,
      mediaType,
    ),
    skills,
  };
}

export const cardSummary = ({
  name,
  description,
  version,
  iconUrl,
}: Pick<
  Card,
  "name" | "description" | "version" | "iconUrl"
>): CardSummary => ({ name, description, iconUrl: iconUrl ?? null, version });
