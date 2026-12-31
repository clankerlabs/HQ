import {
  transition,
  type Lifecycle,
  type TransitionResult,
} from "../../../common/src/core/lifecycle.ts";

/**
 * Moves `holder.state` by one event and answers what the step says: whether it was allowed, and the effects
 * the caller performs. A refusal changes nothing. Never throws.
 */
export function move<S extends string, E extends string, C>(
  lifecycle: Lifecycle<S, E, C>,
  holder: { state: S },
  event: E,
  ctx?: C,
): TransitionResult<S> {
  const r = transition(lifecycle, holder.state, event, ctx);
  if (r.ok) holder.state = r.state;
  return r;
}
