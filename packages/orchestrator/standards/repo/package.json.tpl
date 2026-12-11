{
  "name": "%%name%%",
  "private": true,
  "packageManager": "%%packageManager%%",
  "scripts": {
    "lint": "pnpm -r --if-present run lint",
    "check:types": "pnpm -r --if-present run check:types",
    "test": "pnpm -r --if-present run test"
  },
  "devDependencies": {
    "typescript": "%%typescript%%"
  }
}
