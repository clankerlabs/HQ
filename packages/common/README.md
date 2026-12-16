# @clankerlabs/common

What the repositories built on this engine share, as one package with one entry per concern:

| Entry                       | Holds                                                                                                                                                                                                                                                                                  | Runs on                                 |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `./core`                    | the error envelope and its codes, `ApiError`, the theme contract, the SSE parser, relative time, colour contrast, short codes, the access refusals                                                                                                                                     | anything with `fetch` and `URL`: no DOM |
| `./react`                   | the hooks over `./core` (`useTheme`, `useMedia`, `useNow`, `useRelativeTimeTick`)                                                                                                                                                                                                      | React 19, web or native                 |
| `./auth`                    | the ONE auth stack's runtime-neutral half: the admission gate at Better Auth's boundary (`accessGate` and the two hooks), the session bridge that mints a product's own hashed token, the tokens, the GitHub exchange reason, GitHub identity reads; no `better-auth` import but types | Node, a Worker, workerd (WebCrypto)     |
| `./auth/better-auth`        | `createAuth`: Better Auth as the login layer, built the family's way (imports `better-auth`, ESM-only)                                                                                                                                                                                 | wherever Better Auth runs               |
| `./auth/adapters/do-sqlite` | Better Auth's storage on a Durable Object's SQLite: a Kysely dialect over `ctx.storage.sql` (`doSqliteDialect`) and the core tables' DDL (`ensureBetterAuthTables`), pinned equal to Better Auth's own migration by a test                                                             | a Worker (the gateway's `Auth` object)  |

Brand data (names, domains, palettes, copy) is never in here: a consumer passes it in.
The web kit (`./ui`: the shadcn-style React components) holds no look of its own: its colours are the theme's
CSS variables, and a label's font, case and tracking are `--font-label`, `--label-case` and `--label-tracking`. A
consumer's theme sets them (the contract is listed in `apps/client/brands/README.md`), and
`test/ui-tokens.test.ts` fails on a literal colour, case or tracking class in `src/ui`.
The owner-literals test scans this package like the engine.

Installed by another repository as a git dependency pinned by commit:

```sh
pnpm add "git+https://github.com/<engine repository>.git#<commit>&path:packages/common"
```

and by this repository's own standalone units as `"@clankerlabs/common": "link:../../packages/common"`.
