import assert from 'node:assert/strict';
import { test } from 'node:test';

import { askSubject, askWords, guestQuestion, signInWords } from './ask-text.ts';

const HOW = 'Only ada can answer. Reply to this message with the number of your choice (or `allow`, `always`, `deny`).';
const asks = (title: string, input: unknown, list = '1. Allow\n2. Reject') =>
  `**Permission needed:** ${title}\n\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\`\n\n${list}\n\n${HOW}`;

test('askWords: a command is shown as the command, without how to type an answer', () => {
  assert.equal(askWords(asks('npm test', { command: 'cd web &&\nnpm test -- "a b"', description: 'Run it' })), '**Wants to run a command:** npm test\n\n```sh\ncd web &&\nnpm test -- "a b"\n```');
});

test('askWords: an input that is more than a command stays whole', () => {
  const more = { command: 'npm test', timeout: 5 };
  assert.ok(askWords(asks('npm test', more)).includes(JSON.stringify(more, null, 2)));
  const cut = '**Permission needed:** x\n\n```json\n{ "command": "npm te…\n```';
  assert.equal(askWords(cut), cut.replace('Permission needed:', 'Wants to use:'));
  assert.equal(askWords(asks('npm test', { command: 'npm test' })), '**Wants to run a command:**\n\n```sh\nnpm test\n```', 'said once');
  const ticks = asks('x', { command: 'echo "```"' });
  assert.ok(askWords(ticks).includes('```json'));
});

test('askWords: a long list of answers stays, and so do a list and words that are not the last ones', () => {
  const four = '1. Allow\n2. Always\n3. Reject\n4. Reject and stop';
  assert.ok(askWords(asks('x', { a: 1 }, four)).includes('4. Reject and stop'));
  const inside = `**Permission needed:** x\n\n1. rm this\n\nOnly bob can answer. No.\n\nand more`;
  assert.equal(askWords(inside), inside.replace('Permission needed:', 'Wants to use:'));
});

test('askSubject: the command, or what the first line says', () => {
  assert.equal(askSubject(asks('Run the tests', { command: 'npm test' })), 'npm test');
  assert.equal(askSubject(asks('Edit src/a.ts', { path: 'src/a.ts' })), 'Edit src/a.ts');
  assert.equal(askSubject('**Keep going?** 8 turns in a row.\n\n1. Go on\n2. Stop'), 'Keep going? 8 turns in a row.');
});

test('signInWords: the page and the code have their own button and field', () => {
  const url = 'https://example.test/login?x=1';
  const end = 'Only ada can do this. Reply to this message with `cancel` to call it off.';
  const paste = `**Sign in to Claude**\n\n${url}\n\nOpen the page and approve. It shows you a code: hand it to your agent in the app.\n\n${end}`;
  assert.equal(signInWords(paste, { url, field: true }), '**Sign in to Claude**');
  const enter = `**Sign in to Codex**\n\n${url}\n\nOpen the page and enter the code \`AB-12\`. The agent carries on when you approve.\n\n${end}`;
  assert.equal(signInWords(enter, { url, field: false }), '**Sign in to Codex**\n\nOpen the page and enter the code `AB-12`. The agent carries on when you approve.');
});

test('guestQuestion: what a teammate asked, whole, without the runner\'s words around it', () => {
  const q = 'where is it?\n\n1. the login\n2. the price list\n\nThanks';
  assert.equal(guestQuestion(`**kim asks me:** ${q}\n\n1. Let it answer\n2. Not now\n\nOnly ada can answer. Reply to this message with the number of your choice (or \`allow\`, \`deny\`).`), q);
});
