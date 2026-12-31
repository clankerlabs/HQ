/** Why a connection could not be made: a short code the app words, and a sentence for the log. */
export type FailureCode =
  | "discovery"
  | "unsupported"
  | "bad_code"
  | "access"
  | "token"
  | "mint";

export class ConnectFailure extends Error {
  readonly code: FailureCode;
  constructor(code: FailureCode, detail: string) {
    super(detail);
    this.code = code;
  }
}
