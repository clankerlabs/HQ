{
  "name": "%%name%%",
  "private": true,
  "packageManager": "%%packageManager%%",
  "scripts": {
    "lint": "oxlint --deny-warnings",
    "check:types": "pnpm -r --if-present run check:types",
    "test": "pnpm -r --if-present run test",
    "knip": "knip --include dependencies,unlisted,binaries",
    "scan:secrets": "DO_NOT_TRACK=1 varlock scan"
  },
  "devDependencies": {
    "knip": "%%knip%%",
    "oxlint": "%%oxlint%%",
    "typescript": "%%typescript%%",
    "varlock": "%%varlock%%"
  }
}
