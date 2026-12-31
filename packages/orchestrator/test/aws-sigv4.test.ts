import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { amzDate, signV4 } from "../src/providers/secrets/aws-sigv4.ts";

/**
 * The signature against the vectors AWS publishes for Signature Version 4
 * (`get-vanilla` of the signing test suite, and the `ListUsers` example of the
 * signing documentation): the keys in them are the documentation's own, not
 * credentials.
 */
const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const now = new Date("2015-08-30T12:36:00Z");

describe("signV4", () => {
  it("formats the request date the way the signature wants", () => {
    assert.equal(amzDate(now), "20150830T123600Z");
  });

  it("matches the published `get-vanilla` vector", () => {
    const { headers } = signV4({
      method: "GET",
      url: "https://example.amazonaws.com/",
      headers: {},
      body: "",
      region: "us-east-1",
      service: "service",
      credentials,
      now,
    });
    assert.equal(
      headers.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    assert.equal(headers["x-amz-date"], "20150830T123600Z");
    // `host` is signed but left for the client to set from the URL.
    assert.equal(headers.host, undefined);
  });

  it("matches the documented `ListUsers` example: a query, a content type, the service's name", () => {
    const { headers } = signV4({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: "",
      region: "us-east-1",
      service: "iam",
      credentials,
      now,
    });
    assert.equal(
      headers.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  it("a session token is sent and signed; a different body changes the signature", () => {
    const a = signV4({
      method: "POST",
      url: "https://secretsmanager.eu-west-1.amazonaws.com/",
      headers: { "x-amz-target": "secretsmanager.GetSecretValue" },
      body: '{"SecretId":"a"}',
      region: "eu-west-1",
      service: "secretsmanager",
      credentials: { ...credentials, sessionToken: "TOKEN" },
      now,
    });
    assert.equal(a.headers["x-amz-security-token"], "TOKEN");
    assert.ok(
      a.headers.authorization?.includes(
        "SignedHeaders=host;x-amz-date;x-amz-security-token;x-amz-target",
      ),
      a.headers.authorization,
    );
    const b = signV4({
      method: "POST",
      url: "https://secretsmanager.eu-west-1.amazonaws.com/",
      headers: { "x-amz-target": "secretsmanager.GetSecretValue" },
      body: '{"SecretId":"b"}',
      region: "eu-west-1",
      service: "secretsmanager",
      credentials: { ...credentials, sessionToken: "TOKEN" },
      now,
    });
    assert.notEqual(b.headers.authorization, a.headers.authorization);
  });
});
