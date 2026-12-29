// src/copy.test.ts -- the words the app shows are the ones a person
// already has (channel, thread, reply, agent, inbox, connector, space, automation, project, preview, version), and none
// of the words that name how it is built. This reads EVERY string of copy.ts
// (a function is called with sample arguments) and fails on a banned word, an
// overlong sentence or a dash used as punctuation, outside a short allow-list.
// The vocabulary is the words of apps/client/src/copy.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as copy from './copy.ts';

// LIST A: how the app is built, never said to a person. Matched as a word, any case.
const BANNED: ReadonlyArray<readonly [string, RegExp]> = [
  ['workspace', /\bworkspaces?\b/i],
  ['server', /\bservers?\b/i],
  ['coordination', /\bcoordination\b/i],
  ['fleet', /\bfleet\b/i],
  ['dev host', /\bdev[ -]hosts?\b/i],
  ['plumbing', /\bplumbing\b/i],
];

// LIST B: what only a developer says. Banned in every label, button, empty state
// and error; allowed in DETAILS only (the strings behind "Dev URL and log" /
// "Details": repositories, the dev URL, the agent log), where naming them is the point.
const TECHNICAL: ReadonlyArray<readonly [string, RegExp]> = [
  ['repository', /\b(repositor(y|ies)|repos?)\b/i],
  ['branch', /\bbranch(es)?\b/i],
  ['commit', /\bcommit(s|ted)?\b/i],
  ['push', /\bpush(ed|es|ing)?\b/i],
  ['pull', /\bpull(ed|s|ing)?\b/i],
  ['diff', /\bdiffs?\b/i],
  ['merge', /\bmerg(e|es|ed|ing)\b/i],
  ['checkout', /\bcheck-?outs?\b/i],
  ['pod', /\bpods?\b/i],
  ['dev URL', /\bdev[ -]urls?\b/i],
  ['ssh', /\bssh\b/i],
  ['MCP', /\bmcp\b/i],
  ['token', /\btokens?\b/i],
  ['session', /\bsessions?\b/i],
  ['API', /\bapi\b/i],
  ['webhook', /\bwebhooks?\b/i],
  ['tunnel', /\btunnels?\b/i],
  ['container', /\bcontainers?\b/i],
  ['host', /\bhosts?\b/i],
  ['orchestrator', /\borchestrator\b/i],
  ['gateway', /\bgateway\b/i],
  ['harness', /\bharness\b/i],
  ['ACP', /\bacp\b/i],
  ['stdout', /\bstd(out|err)\b/i],
  ['an HTTP status', /\b[45]\d\d\b|\bhttp\b/i],
  ['JSON', /\bjson\b/i],
  ['stack trace', /\bstack trace\b/i],
];

// Jargon abbreviations a person has to look up.
const ABBREVIATIONS = /\b(URL|PR|CI|OAuth|SSO|CLI|UI|e\.g\.|i\.e\.|etc\.)/;

// Where a banned word is allowed outside DETAILS, and why. A key is the string's path in copy.ts.
const ALLOWED: Record<string, { words: string[]; why: string }> = {
  'CONNECTORS.projectsPick': { words: ['repository'], why: 'it quotes the button a person has to find on GitHub’s own page' },
};

// A sentence this long is two; a primary string this long is a paragraph.
const MAX_WORDS = 25;
const MAX_CHARS = 140;
const LONG_OK: Record<string, boolean> = {};

// Sample arguments for the copy that takes a name, a count or a list.
const SAMPLES: unknown[][] = [['x'], [3], [['A', 'B']], ['x', 'app'], ['x', 'agents'], ['x', 'y'], [2, 'x']];

function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') {
    yield [path, value];
  } else if (typeof value === 'function') {
    let got = false;
    const call = value as (...args: unknown[]) => unknown;
    for (const args of SAMPLES) {
      let out;
      try {
        out = call(...args);
      } catch {
        continue;
      }
      if (typeof out === 'string') {
        got = true;
        yield [`${path}()`, out];
      }
    }
    assert.ok(got, `${path} is a function that none of the sample arguments could call`);
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) yield* strings(value[i], `${path}[${i}]`);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) yield* strings(v, `${path}.${k}`);
  }
}

// What a person reads: every export but the app's own name, the docs address and the login path.
const SKIP = new Set(['APP_NAME', 'DOCS_URL', 'docsPage', 'LOGIN_PATH']);
const all: [string, string][] = []; // every string a person reads on the surface
const details: [string, string][] = []; // the strings behind "Dev URL and log" / "Details"
for (const [name, value] of Object.entries(copy)) {
  if (SKIP.has(name)) continue;
  (name === 'DETAILS' ? details : all).push(...strings(value, name));
}

const allowed = (path: string, word: string) => {
  const key = path.replace(/\(\)$/, '');
  const a = ALLOWED[key];
  return !!a && a.words.includes(word);
};

test('a docs page is the page of a docs site, or the file where the docs are read on GitHub', () => {
  assert.equal(copy.docsPage('quickstart', 'https://example.com/docs/'), 'https://example.com/docs/quickstart');
  assert.equal(copy.docsPage('quickstart', 'https://github.com/acme/hq/blob/main/docs/'), 'https://github.com/acme/hq/blob/main/docs/quickstart.md');
  assert.equal(copy.docsPage('quickstart', ''), '');
});

test('copy.ts holds strings (the guard reads something)', () => {
  assert.ok(all.length > 200, `only ${all.length} strings were read`);
});

test('copy.ts holds strings (the guard reads something)', () => {
  assert.ok(all.length > 200, `only ${all.length} strings were read`);
  assert.ok(details.length > 10, 'the developer strings are read too');
});

test('no string names how the app is built (workspace, server, coordination, fleet, dev host, plumbing) -- not even under Details', () => {
  const found = [];
  for (const [path, text] of [...all, ...details]) {
    for (const [word, re] of BANNED) if (re.test(text) && !allowed(path, word)) found.push(`${path}: "${word}" in "${text}"`);
  }
  assert.deepEqual(found, []);
});

// LIST C: names a thing had before it got the one a person already knows (Connector, Space, Automation, Project,
// Preview, What your agent did, Version). Refused everywhere, Details included.
const OLD_NAMES: ReadonlyArray<readonly [string, RegExp]> = [
  ['integration', /\bintegrations?\b/i],
  ['team apps', /\bteam.s? apps?\b/i],
  ['board', /\bboards?\b/i],
  ['workflow', /\bworkflows?\b/i],
  ['agent log', /\b(agent|event) logs?\b/i],
  ['revision', /\brevisions?\b/i],
];

test('one name for each thing: a name that was retired is not said again, not even under Details', () => {
  const found = [];
  for (const [path, text] of [...all, ...details]) for (const [word, re] of OLD_NAMES) if (re.test(text)) found.push(`${path}: "${word}" in "${text}"`);
  assert.deepEqual(found, []);
});

test('a sentence names what it is about: none sends a person "there", and none begins with "It"', () => {
  const found = [];
  for (const [path, text] of all) {
    for (const sentence of text.split(/(?<=[.!?])\s+/).slice(0, 1)) if (/^It\b/.test(sentence)) found.push(`${path}: "${text}"`);
    if (/\bthere\b(?!’s| (is|are|was|were)\b)/i.test(text)) found.push(`${path}: "${text}"`);
  }
  assert.deepEqual(found, []);
});

// What an error asks for: one thing a person can do about it.
const NEXT = /(^|[.,] |then )(Try|Check|Ask|Press|Open|Choose|Connect|Go back|Look|Sign in|Start|Use|Send|Remove|Keep|Request|Write)\b|try again|nothing left to do|Settings, under/i;

test('an error says what happened and one thing to do about it', () => {
  const found = [];
  let read = 0;
  for (const [path, text] of all) {
    if (!/^(ERRORS\.(?!byCode)|\w+\.(errors|signOutErrors)\.|\w+\.errorOther$)/.test(path)) continue;
    read += 1;
    if (!NEXT.test(text)) found.push(`${path}: "${text}"`);
  }
  assert.ok(read > 60, `only ${read} errors were read`);
  assert.deepEqual(found, []);
});

test('no label, button, empty state or error says a developer word (repository, branch, commit, push, pod, dev URL, token, API, host, HTTP codes...): those live under Details', () => {
  const found = [];
  for (const [path, text] of all) {
    for (const [word, re] of TECHNICAL) if (re.test(text) && !allowed(path, word)) found.push(`${path}: "${word}" in "${text}"`);
  }
  assert.deepEqual(found, []);
});

test('the technical words are where they belong: the strings under Details do use them (or the group is not needed)', () => {
  const said = details.filter(([, text]) => TECHNICAL.some(([, re]) => re.test(text)));
  assert.ok(said.length >= 1, 'DETAILS says how a project’s code stands: its branch, and that it needs merging');
});

test('every allow-list entry still excuses something', () => {
  for (const [key, a] of Object.entries(ALLOWED)) {
    const hits = all.filter(([path]) => path.replace(/\(\)$/, '') === key);
    assert.ok(hits.length, `${key} is not a string of copy.ts any more`);
    assert.ok(a.why, `${key} needs a reason`);
    for (const word of a.words) {
      const re = [...BANNED, ...TECHNICAL].find(([w]) => w === word)?.[1];
      assert.ok(re, `${word} is not a word of the lists`);
      assert.ok(hits.some(([, text]) => re.test(text)), `${key} no longer says "${word}": remove it from the allow-list`);
    }
  }
});

test('short: no string over 140 characters, no sentence over 25 words, no dash as punctuation, no jargon abbreviation', () => {
  const long = [];
  const dashes = [];
  const jargon = [];
  for (const [path, text] of all) {
    const key = path.replace(/\(\)$/, '');
    if (/ -- |\u2014|\u2013/.test(text)) dashes.push(`${path}: "${text}"`);
    if (ABBREVIATIONS.test(text)) jargon.push(`${path}: "${text}"`);
    if (LONG_OK[key]) continue;
    if (text.length > MAX_CHARS) long.push(`${path}: ${text.length} characters: "${text}"`);
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const words = sentence.trim().split(/\s+/).filter(Boolean).length;
      if (words > MAX_WORDS) long.push(`${path}: ${words} words: "${sentence}"`);
    }
  }
  assert.deepEqual(dashes, []);
  assert.deepEqual(jargon, []);
  assert.deepEqual(long, []);
});

test('the three places have their own words', () => {
  assert.deepEqual(Object.keys(copy.TABS).sort(), ['home', 'label', 'team', 'you']);
  const words = [copy.TABS.home, copy.TABS.team, copy.TABS.you, copy.TEAM.people, copy.CHAT.channels, copy.TASKS.title, copy.CONNECT.title, copy.RUNS.title, copy.YOURS.agent, copy.HOME.needs, copy.HOME.working, copy.HOME.done];
  assert.equal(new Set(words).size, words.length, 'no two places or parts share a name');
});

test('before a yes to a teammate, only what holds for that coding agent is promised about connectors', () => {
  const note = (name: string, harness: string | null) => copy.CHAT.guestNote(name, harness);
  assert.equal(note('Claude Code', 'claude'), 'Claude Code reads the code on your computer to answer, without your connectors here or in Claude.');
  assert.match(note('Codex', 'codex'), /without your connectors here or in ChatGPT\.$/);
  assert.match(note('Antigravity', 'antigravity'), /can use the plugins you installed in it\.$/);
  assert.equal(note('dev', null), 'dev reads the code on your computer to answer.');
});
