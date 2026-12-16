import test from 'node:test';
import assert from 'node:assert/strict';

import { singleFlight } from './single-flight.ts';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('a poll that is still being answered is not asked again: one request in flight at a time', async () => {
  let calls = 0;
  const gate = deferred<string>();
  const read = singleFlight(() => {
    calls += 1;
    return gate.promise;
  });
  const a = read();
  const b = read(); // the timer fired again before the answer came
  assert.equal(calls, 1);
  assert.equal(a, b, 'the second asker gets the first answer');
  gate.resolve('x');
  assert.equal(await a, 'x');
  await tick();
  read();
  assert.equal(calls, 2, 'asked again once it was answered');
});

test('a read that failed lets the next one go, and the failure still reaches its asker', async () => {
  let calls = 0;
  const read = singleFlight(async () => {
    calls += 1;
    if (calls === 1) throw new Error('down');
    return 'ok';
  });
  await assert.rejects(read(), /down/);
  assert.equal(await read(), 'ok');
});
