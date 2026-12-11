// src/card.js -- an agent's description: who it is, for the people and agents
// who meet it in a workspace.
//
// This is gateway's own description of an agent, not an A2A Agent Card. Its
// fields are named as A2A's AgentCard names them (`name`, `description`,
// `version`, `provider`, `iconUrl`, `documentationUrl`, `defaultInputModes`,
// `defaultOutputModes`, `skills`), and nothing in it says the agent can be
// called over A2A.
// The description of `<login>.<name>` is `GET /w/:ws/agents/<login>.<name>/card`
// (the path keeps the name the app and the runner already use).
//
// What a description deliberately does NOT carry is anything that claims the
// agent can be called over A2A: no `supportedInterfaces` (A2A requires each
// entry to name an endpoint that really speaks A2A, and a pod's agent speaks
// ACP to its runner and chat to gateway), no `securitySchemes`,
// `securityRequirements` or `signatures` (nothing here verifies them), and an
// empty `capabilities`: a `streaming` or `pushNotifications` claim handed in is
// dropped, because in A2A it means methods that work. Everything else is
// bounded and checked: a description is shown to every member of the
// workspace. `apps/gateway/test/card.test.mjs` pins all of this, and that the
// official AgentCard definition's required-field check refuses the result.

const MAX_CARD_BYTES = 16 * 1024;
const MAX_SKILLS = 32;
const MAX_TAGS = 16;
const MAX_EXAMPLES = 8;
const MAX_MODES = 8;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const SKILL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VERSION = /^[0-9A-Za-z.+_-]{1,40}$/;

class CardError extends Error {}

const fail = (msg) => {
  throw new CardError(msg);
};

function text(v, field, max, { required = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) fail(`${field} is required`);
    return undefined;
  }
  if (typeof v !== "string") fail(`${field} must be a string`);
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (required && !s) fail(`${field} is required`);
  if (s.length > max) fail(`${field} is longer than ${max} characters`);
  return s || undefined;
}

function httpsUrl(v, field) {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > 2048) fail(`${field} must be an https URL`);
  let u;
  try {
    u = new URL(v);
  } catch {
    fail(`${field} must be an https URL`);
  }
  if (u.protocol !== "https:" || u.username || u.password) fail(`${field} must be an https URL`);
  return u.toString();
}

function list(v, field, max, each) {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) fail(`${field} must be a list`);
  if (v.length > max) fail(`${field} has more than ${max} entries`);
  return v.map((x, i) => each(x, `${field}[${i}]`));
}

const mode = (x, f) => {
  if (typeof x !== "string" || !MEDIA_TYPE.test(x)) fail(`${f} must be a media type`);
  return x.toLowerCase();
};

function skill(s, f) {
  if (!s || typeof s !== "object" || Array.isArray(s)) fail(`${f} must be an object`);
  const id = text(s.id, `${f}.id`, 64, { required: true });
  if (!SKILL_ID.test(id)) fail(`${f}.id may hold letters, digits, '.', '_' and '-'`);
  const out = {
    id,
    name: text(s.name, `${f}.name`, 80, { required: true }),
    description: text(s.description, `${f}.description`, 500, { required: true }),
    tags: list(s.tags ?? [], `${f}.tags`, MAX_TAGS, (t, g) => text(t, g, 40, { required: true })),
  };
  const examples = list(s.examples, `${f}.examples`, MAX_EXAMPLES, (t, g) => text(t, g, 200, { required: true }));
  if (examples?.length) out.examples = examples;
  const inModes = list(s.inputModes, `${f}.inputModes`, MAX_MODES, mode);
  if (inModes?.length) out.inputModes = inModes;
  const outModes = list(s.outputModes, `${f}.outputModes`, MAX_MODES, mode);
  if (outModes?.length) out.outputModes = outModes;
  return out;
}

/**
 * The description as gateway keeps and serves it, or throws CardError naming
 * the first field that is wrong. Unknown fields are dropped, not refused, so a
 * description written for a later version still registers what this one knows.
 * A capability claim is one of those: `capabilities` is always `{}`.
 */
export function normalizeCard(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("the card must be a JSON object");
  if (JSON.stringify(input).length > MAX_CARD_BYTES) fail(`the card is larger than ${MAX_CARD_BYTES} bytes`);
  const card = {
    name: text(input.name, "name", 80, { required: true }),
    description: text(input.description, "description", 500, { required: true }),
    version: text(input.version, "version", 40, { required: true }),
  };
  if (!VERSION.test(card.version)) fail("version must be a version string such as 1.2.0");
  if (input.provider !== undefined && input.provider !== null) {
    const p = input.provider;
    if (typeof p !== "object" || Array.isArray(p)) fail("provider must be an object");
    card.provider = {
      organization: text(p.organization, "provider.organization", 80, { required: true }),
      url: httpsUrl(p.url, "provider.url") ?? fail("provider.url is required"),
    };
  }
  const icon = httpsUrl(input.iconUrl, "iconUrl");
  if (icon) card.iconUrl = icon;
  const docs = httpsUrl(input.documentationUrl, "documentationUrl");
  if (docs) card.documentationUrl = docs;
  // No capability is claimed here, whatever is handed in: a capability is a promise about an endpoint.
  card.capabilities = {};
  card.defaultInputModes = list(input.defaultInputModes ?? ["text/plain"], "defaultInputModes", MAX_MODES, mode);
  card.defaultOutputModes = list(input.defaultOutputModes ?? ["text/plain"], "defaultOutputModes", MAX_MODES, mode);
  card.skills = list(input.skills ?? [], "skills", MAX_SKILLS, skill);
  const ids = new Set();
  for (const s of card.skills) {
    if (ids.has(s.id)) fail(`skills: '${s.id}' appears twice`);
    ids.add(s.id);
  }
  return card;
}

/**
 * A description as it is served: the one that was stored, with no capability claimed. A description kept
 * before capabilities were dropped may still hold a `streaming` or `pushNotifications` claim; it is not
 * served, whatever the row says.
 */
export function servedCard(stored) {
  return { ...stored, capabilities: {} };
}

/** The few fields every list shows; the full card is one request away. */
export function cardSummary(card) {
  if (!card) return null;
  return { name: card.name, description: card.description, iconUrl: card.iconUrl ?? null, version: card.version };
}

export { CardError };
