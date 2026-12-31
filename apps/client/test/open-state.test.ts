import test from "node:test";
import assert from "node:assert/strict";

import { ApiError } from "../src/api/api.ts";
import { openFailure } from "../src/app/open-state.ts";

test('a channel or a thread the board does not have is "not here"; a network failure is "could not load", with a retry', () => {
  assert.equal(
    openFailure(new ApiError(404, "channel_not_found", "no such channel")),
    "missing",
  );
  assert.equal(
    openFailure(new ApiError(404, "message_not_found", "no such message")),
    "missing",
  );
  assert.equal(
    openFailure(new ApiError(403, "forbidden", "no")),
    "missing",
    "a place you may not read is not a place to retry",
  );
  assert.equal(
    openFailure(new ApiError(0, "offline", "Failed to fetch")),
    "retry",
  );
  assert.equal(openFailure(new ApiError(0, "timeout", "no answer")), "retry");
  assert.equal(
    openFailure(new ApiError(502, "unreachable", "bad gateway")),
    "retry",
  );
  assert.equal(openFailure(new ApiError(500, "internal", "down")), "retry");
  assert.equal(
    openFailure(new ApiError(429, "rate_limited", "slow down")),
    "retry",
  );
  assert.equal(openFailure(new TypeError("Failed to fetch")), "retry");
  assert.equal(openFailure(null), "retry");
});
