// src/dev-switch.machine.js -- switching which dev container the dev URL shows, as ONE machine.
// A switch is `/select <name>` written in the agent's own channel: the agent runs the pod's own
// switch and its next heartbeat carries the new selection. Nothing confirms it but that selection
// changing, so a request nobody answers (the agent is offline, busy or gone) must not wait for
// ever, and must not stay queued to fire by itself later.
//
//   idle       nothing asked
//   sending    the `/select` message is being posted
//   waiting    posted; the pod has not shown the new one yet (up to SWITCH_WAIT_MS)
//   no_change  the window passed: "no change yet", with Cancel; the request is still queued
//
// Events: pick, sent, send_failed, landed (the pod shows it), timeout (the window passed), cancel.
// Cancel (and a new pick) withdraw the queued request: the message is deleted, so an agent that comes
// back later does not switch a dev URL the person gave up on.

import { defineMachine, step } from '@clankerlabs/common/core/machine';

export const SWITCH_WAIT_MS = 90_000;

export const devSwitch = defineMachine({
  name: 'dev_switch',
  initial: 'idle',
  events: ['pick', 'sent', 'send_failed', 'landed', 'timeout', 'cancel'],
  states: {
    idle: { on: { pick: { to: 'sending' } } },
    sending: { on: { sent: { to: 'waiting' }, send_failed: { to: 'idle' } } },
    waiting: { on: { landed: { to: 'idle' }, timeout: { to: 'no_change' }, cancel: { to: 'idle', effects: ['withdraw'] } } },
    no_change: { on: { landed: { to: 'idle' }, pick: { to: 'sending', effects: ['withdraw'] }, cancel: { to: 'idle', effects: ['withdraw'] } } },
  },
});

const IDLE = { state: 'idle', slug: null, at: 0, request: null };
export const idleSwitch = () => IDLE;

/**
 * The switch after an event: `{state, slug, at, request, withdraw?}`, or the same record when the machine
 * refuses it. `withdraw` is the queued request the caller must take back (delete). Data by event:
 * pick {slug, now}, sent {request, now}, tick {selected, now} (turns into landed or timeout).
 */
export function nextSwitch(sw, event, data = {}) {
  let e = event;
  if (e === 'tick') {
    if (data.selected !== undefined && data.selected === sw.slug) e = 'landed';
    else if (sw.state === 'waiting' && data.now - sw.at >= SWITCH_WAIT_MS) e = 'timeout';
    else return sw;
  }
  const r = step(devSwitch, sw.state, e);
  if (!r.ok) return sw;
  const withdraw = r.effects.includes('withdraw') ? sw.request : null;
  const out = { state: r.state, slug: sw.slug, at: sw.at, request: sw.request };
  if (e === 'pick') Object.assign(out, { slug: data.slug, at: data.now, request: null });
  if (e === 'sent') Object.assign(out, { request: data.request || null, at: data.now });
  if (r.state === 'idle') Object.assign(out, { slug: null, request: null, at: 0 });
  if (withdraw) out.withdraw = withdraw;
  return out;
}
