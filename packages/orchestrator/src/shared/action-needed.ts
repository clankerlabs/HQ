/**
 * A state the person running a verb fixes by doing something named in the message: a key to store, a file to
 * create, a spec to correct. It is not a fault of the engine, so the command line prints the message alone and
 * exits 1; any other error escapes with its stack, because that one is ours to read.
 */
export class ActionNeededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionNeededError";
  }
}
