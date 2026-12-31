// src/api/single-flight.ts -- a read that is asked on a timer must not be asked again while it is being
// answered: a slow answer would pile requests up behind a slow server. The second asker gets the
// first one's answer. Plain TypeScript (single-flight.test.ts).

export function singleFlight<A extends unknown[], R>(
  read: (...args: A) => R | Promise<R>,
): (...args: A) => Promise<R> {
  let flight: Promise<R> | null = null;
  return (...args: A): Promise<R> => {
    if (flight) return flight;
    let p: Promise<R>;
    try {
      p = Promise.resolve(read(...args));
    } catch (e) {
      p = Promise.reject(e);
    }
    flight = p;
    const done = () => {
      if (flight === p) flight = null;
    };
    p.then(done, done);
    return p;
  };
}
