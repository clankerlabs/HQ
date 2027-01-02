# The check cache

An agent runs the tests before it pushes, and then the pipeline runs the same tests again on the same files. The check cache
ends that. What passed is recorded on your own host, and the pipeline skips a check that is recorded for exactly the
files it has.

It is a [Turborepo](https://github.com/vercel/turborepo) remote cache, served by
[Turborepo Remote Cache](https://github.com/ducktors/turborepo-remote-cache). Any repository that uses Turborepo can use
it, with nothing of HQ in it.

It is off until a host spec turns it on.

## What it does and does not do

- **Only a check that passed is recorded.** A failure is never saved, so it always runs again.
- **A changed file is another check.** So is a changed setting the check reads. Nothing is compared by date or by branch.
- **Nothing waits for it.** When the cache is down, or refuses the key, every check runs as it does without it.
- **Whoever has the key can record that a check passed.** Give it only to what may push to your main branch.
- **The operating system is not compared.** A test that passes on the machine that pushed and fails on the pipeline's
  runner is not noticed while its result is recorded. Run the whole pipeline by hand now and then: a run started by hand asks no
  cache.

## Turn it on

You need a host that runs a [gateway](hosts.md#gateway) and has a public name (`ingress.provider` `cloudflare-tunnel`, `direct` or
`caddy-direct`).

1. **Make the key** in your own terminal, and keep it in your password manager:

   ```sh
   openssl rand -hex 32
   ```

2. **Store it for the host.** The command reads the value from standard input:

   ```sh
   hq secrets set checkCacheToken --host <id>
   ```

   Without a terminal at hand, ask your agent for a link to [the seal page](hosts.md#store-a-secret-from-a-phone) for
   `checkCacheToken`.

3. **Add the block** to the host spec, with a name of its own, and converge. The gateway restarts once:

   ```yaml
   gateway:
     checkCache:
       host: cache.example.com
   ```

   ```sh
   hq host converge --host <id>
   ```

4. **Give the pipeline the key**: a repository secret `TURBO_TOKEN`.
5. **Give your sandboxes the key** as a network secret for that one host: header `Authorization`, value `Bearer <the key>`.
   The platform adds it to the request, so no agent sees it. On a machine of your own, set `TURBO_TOKEN` in the shell
   instead.

The block's other keys are in [the host spec](hosts.md#gatewaycheckcache-a-check-cache).

## Use it in a repository

Any Turborepo client reads three variables:

| Variable      | Value                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `TURBO_API`   | `https://cache.example.com`                                                                      |
| `TURBO_TEAM`  | A name for the folder the results go in, for example your repository's                           |
| `TURBO_TOKEN` | The key. In a sandbox whose platform adds it, any word: the client only starts when there is one |

`turbo run <task>` then saves what passes. `turbo run <task> --dry=json` says `HIT` or `MISS` for each task and runs nothing,
which is how a pipeline's first job can decide not to start a large one.

**Declare all a check reads.** A task sees only the environment `turbo.json` names, and its result counts for the files
in its `inputs` (every file git tracks, when it names none). A file a test reads and the task does not name is a change
nobody notices.

## How this repository uses it

- `turbo.json` has one task for each of two jobs of `ci.yml`: the suites of the root and of the gateway. The scripts in
  `scripts/checks/` run the job's own steps, and a test fails when the two differ.
- `pnpm run verify`, which the push hook runs, runs those two like the pipeline does and saves them, when a host spec has
  `gateway.checkCache`, the cache answers, and everything is committed. `scripts/checks/like-github.sh` makes the surroundings: a
  fresh clone with its whole history, a user of its own when the session is root, and an empty `/tmp`. As root it installs `ip`
  and `ssh-keygen` when they are missing. Where it cannot do this, the ordinary tests run and nothing is saved.
- The first job of `ci.yml` asks the cache (`scripts/check-cache.ts`) about the jobs its path gate opened, and closes the gate of
  one that already passed. A run started by hand, and one with no release to compare with, run everything.
