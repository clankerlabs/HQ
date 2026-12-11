// src/single-flight.js -- a read that is asked on a timer must not be asked again while it is being
// answered: a slow answer would pile requests up behind a slow server. The second asker gets the
// first one's answer. Plain JavaScript (single-flight.test.js).

export function singleFlight(read) {
  let flight = null;
  return (...args) => {
    if (flight) return flight;
    let p;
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
