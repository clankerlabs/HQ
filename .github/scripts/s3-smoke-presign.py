"""Presigned-URL client for CI's object-store smoke (.github/workflows/ci.yml).

    python s3-smoke-presign.py buckets|put|get

Stands in for the callers a real pod has: a server that hands presigned
uploads to clients, and a client that fetches them. boto3 is an independent,
authoritative SigV4 implementation, so it proves the store is S3-compatible,
not merely compatible with this repository's own signing code.

Two things here are not incidental:

  * path-style addressing (`{endpoint}/{bucket}/{key}`): the form R2 and the
    container-local store both accept, so one client reads both;
  * credential-scope region `auto`: what R2 expects, and what the gateway is
    started with (`--region`, engine `S3_REGION`). The gateway compares the
    scope's region for string equality and answers
    `AuthorizationQueryParametersError` on any other.

The secret is read from the 0600 compose env file rather than the process
environment, which is where a real provision puts it and keeps it out of argv.
"""

import os
import sys

import boto3
from botocore.config import Config

SECRET_NAME = "FACTORY_S3_SECRET_ACCESS_KEY"
ENDPOINT = "http://127.0.0.1:9000"
ACCESS_KEY_ID = "factory"
REGION = "auto"


def secret_access_key(path: str) -> str:
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            if line.startswith(f"{SECRET_NAME}="):
                return line.split("=", 1)[1].strip().strip("'\"")
    raise SystemExit(f"{path} carries no {SECRET_NAME}")


def main() -> None:
    if len(sys.argv) != 2 or sys.argv[1] not in ("buckets", "put", "get"):
        raise SystemExit("usage: s3-smoke-presign.py buckets|put|get")
    operation = sys.argv[1]
    client = boto3.client(
        "s3",
        endpoint_url=ENDPOINT,
        aws_access_key_id=ACCESS_KEY_ID,
        aws_secret_access_key=secret_access_key(os.environ["COMPOSE_ENV"]),
        region_name=REGION,
        config=Config(
            signature_version="s3v4", s3={"addressing_style": "path"}
        ),
    )
    if operation == "buckets":
        print(" ".join(b["Name"] for b in client.list_buckets()["Buckets"]))
        return
    print(
        client.generate_presigned_url(
            "put_object" if operation == "put" else "get_object",
            Params={
                "Bucket": os.environ["BUCKET"],
                "Key": os.environ["OBJECT_KEY"],
            },
            ExpiresIn=300,
        )
    )


main()
