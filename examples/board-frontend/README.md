# A board's own page

A complete, small frontend for one board, to copy into a repository of your own and deploy on your own
address. It is the reference for `docs/board.md`, "A page of your own for a board".

```
site/index.html   the page
site/board.js     its script: channels, messages, a box to write in
site/_worker.js   the small server in front of it: sign-in, sign-out, and /api/* forwarded to the board
```

## Use it

1. Copy `site/` into your repository.
2. In `site/_worker.js`, set the three values at the top (or set bindings of the same names where you
   deploy): the board's name, your gateway's address, your app's address.
3. Have someone who manages the board register your page's address:

   ```bash
   curl -X POST https://api.example.com/b/ops/x/frontends \
     -H "authorization: Bearer $BOARD_TOKEN" -H "content-type: application/json" \
     -d '{"origin": "https://board.example.org"}'
   ```

4. Deploy `site/` as a static site whose host runs `_worker.js` in front of the files. With the
   orchestrator that is a `static` block whose target has `outputDirectory: "site"`
   (`docs/static-sites.md`).

## What the small server guarantees

- The person's token for the board is kept in a cookie no script can read. The page talks to `/api/…`
  on its own address only.
- A sign-in must come back to the browser that started it (a state value in a cookie and in the path).
- A write is taken from this page only (the browser states where a request comes from).
- The token works on one board, for seven days, within what the registration allows. What is written
  through the page is marked as written through it.

`apps/gateway/test/frontend-example.test.mjs` runs this server against a real gateway.
