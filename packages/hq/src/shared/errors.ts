// How a verb says that it did not do what was asked. `main` prints it and exits with its code.

/** A failure in one line. */
export class Failure extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

/** A command line that cannot be read, answered with the usage. */
export class UsageError extends Failure {
  readonly usage: string;
  constructor(message: string, usage: string) {
    super(message, 2);
    this.usage = usage;
  }
}

/** The system's code of an error (`ENOENT`), when it has one. */
export const codeOf = (e: unknown): unknown =>
  e instanceof Error && "code" in e ? e.code : undefined;
