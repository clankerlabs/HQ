---
title: Mail
description: One mail service for many apps. Forms, outbound mail and inbound mail, each app registered from its own repository.
---

# Mail

A request form on a site, the mail an app sends, and the mail people send back
all go through **one mail service** that you run in your own account. Each app
**registers itself** from its own repository. Adding the twentieth app changes
nothing in the service's repository and does not redeploy it.

| Piece                      | Where it is declared                    | What it holds                                                                                                     |
| -------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `orchestrator.MailService` | the repository that runs the service    | the service, its registry, its two keys, the mail provider, the inbound domain                                    |
| `orchestrator.MailClient`  | each app's own `orchestrator.config.ts` | that app's registry entry, its token, its inbound address and anti-abuse widget, removed with the app's own stage |

## How it scales

- **An app is data, not code.** Its stage writes one registry entry: its forms,
  its operator inboxes, its webhook, its limits. The service reads it at run
  time.
- **One provider choice.** The service chooses how mail goes out: `cloudflare`,
  `aws-ses`, `http` (a mail API such as `resend` or `postmark`, or `generic`), or
  `log`. No app names a provider, so switching it is one line in one file.
- **Nothing shared between apps.** Each app's token is minted in its own stage
  and only its hash is registered. Webhooks are signed with the service's key,
  and apps verify with its public half. A secret the service must use for an app
  (the widget's key) is sealed so only the service can open it.
- **Limits per app.** Each app has its own rate limit, daily caps and delivery
  queue. One app reaching its cap does not affect another. The service sets the
  maximum; an app can only lower it.
- **Inbound with no rule to add by hand.** Each app gets `{alias}@{inbound domain}`
  from its own stage. Receiving is turned on for a subdomain, so the apex domain's
  own mail is never touched.

## Run the service

In the repository that runs it, once per stage:

```ts
const zoneId = "<the zone's id>";
const mail = new orchestrator.MailService("mail", {
  accountId: ACCOUNT_ID,
  scriptName: "example-mail", // never changes after the first deploy
  hostname: "mail.example.com",
  zoneId,
  from: "no-reply@in.example.com",
  outbound: { provider: "cloudflare", recipients: "verified" },
  inbound: { zoneId, domain: "in.example.com" },
  allowOpenRecipients: true, // apps may mail people other than their operators
  protect: ctx.protect,
});
return { ...mail.outputs }; // plain outputs only: the URL, ids, public keys
```

The service keeps its clients in a Durable Object, so after the first deploy add
`adoptedTag: "v1"` to the arguments: the platform refuses a content update that
does not name the migration tag the script is already at, and every release of
the service changes its content.

`recipients: "verified"` means the account can reach only its own verified
addresses: operator inboxes and inbound forwarding work, and mail to anyone else
(a confirmation to the person who asked) is **skipped**, never failed. To reach
any address use `recipients: "any"` (it needs a paid plan and a verified sending
domain), or `aws-ses` or `http`:

```ts
outbound: {
  provider: "aws-ses",
  region: "eu-west-1",
  accessKeyId: ctx.secret("mailSesAccessKeyId"),
  secretAccessKey: ctx.secret("mailSesSecretAccessKey"),
},
// or
outbound: { provider: "http", preset: "resend", token: ctx.secret("mailHttpToken") },
```

## Add an app

In the app's own `orchestrator.config.ts`, after the service's stage is deployed:

```ts
export default orchestrator.app({
  name: "acme",
  stages: { staging: {}, production: {} },
  // The service's plain outputs this config reads.
  dependsOn: orchestrator.mailServiceEdges("example", [
    "staging",
    "production",
  ]),
  run(ctx) {
    const mail = new orchestrator.MailClient("mail", {
      accountId: ACCOUNT_ID,
      app: ctx.app,
      stage: ctx.stage,
      service: orchestrator.mailServiceFrom(ctx, "example", ctx.stage),
      displayName: "Acme",
      origins: ["https://acme.example"],
      thanksUrl: "https://acme.example/demo/thanks",
      privacyUrl: "https://acme.example/privacy",
      notify: ["team@acme.example"], // verified operator inboxes
      webhook: { url: "https://api.acme.example/api/webhooks/mail" }, // optional
      forms: {
        demo: {
          workEmail: true,
          fields: [
            { name: "name", type: "text", required: true },
            { name: "email", type: "email", required: true },
            {
              name: "team_size",
              type: "select",
              options: ["1-10", "11-50", "51+"],
            },
            { name: "message", type: "textarea", max: 2000 },
          ],
        },
      },
      inbound: {}, // acme@in.example.com
    });
    return { demoFormUrl: mail.formUrl("demo") };
    // An app with a backend puts mail.env() in its stage's environment (__env):
    // MAIL_SERVICE_URL, MAIL_CLIENT_ID, MAIL_CLIENT_TOKEN.
  },
});
```

Then put the form on the site:

```html
<form
  method="post"
  action="https://mail.example.com/v1/forms/acme.production/demo"
  data-mail-form
>
  <input name="name" required />
  <p data-mail-error="name"></p>
  <input name="email" type="email" required />
  <p data-mail-error="email"></p>
  <input name="_hp" tabindex="-1" autocomplete="off" hidden />
  <p data-mail-error="_form"></p>
  <button type="submit">Send</button>
</form>
<div data-mail-thanks hidden>Thanks. Your request is in.</div>
<script src="https://mail.example.com/v1/kit.js" defer></script>
```

Without the script the form still posts and the visitor lands on `thanksUrl`.
With it, errors show inline and the widget is rendered. The anti-abuse check
needs the script, so keep an email address on the page as the alternative.

A registry entry takes up to a minute to reach every location after the app's
deploy.

## The wire, version 1

The definition is `packages/orchestrator/src/mail/contract.ts`; the shared test
vectors are `packages/orchestrator/src/mail/vectors.json`. A receiver in another
repository checks its verifier against a copy of them.

| Call                               | Who calls it        | Authentication                                                          |
| ---------------------------------- | ------------------- | ----------------------------------------------------------------------- |
| `GET /v1/forms/{clientId}/{form}`  | the form script     | none (public fields and the widget's public key)                        |
| `POST /v1/forms/{clientId}/{form}` | a browser           | the app's origins, the widget, limits                                   |
| `POST /v1/send/{clientId}`         | an app's backend    | `Authorization: Bearer mk_…`                                            |
| `/v1/lists/…`                      | see [Lists](#lists) | a browser, a link in a mail, or the app's bearer token                  |
| `POST {webhook.url}`               | the service         | `x-mail-signature` (Ed25519) over `v1.{ts}.{deliveryId}.{sha256(body)}` |
| mail to `{alias}@{inbound domain}` | anyone              | forwarded to `notify`, then a `kind: inbound` webhook                   |

A `clientId` is `{app}.{stage}`. Errors are `{ error: { code, message, details? } }`
and callers branch on `code`. A receiver refuses a webhook older than five
minutes or a `deliveryId` it has already stored.

## Lists

A client can keep one or more **named lists** in the service, so a static site can offer "get new posts by
email". The service holds the addresses, runs the double opt-in, mails each message once per address and
removes an address when its owner asks. The site holds no list and no secret.

### Declare a list

In the app's own `orchestrator.config.ts`, beside `forms`:

```ts
const mail = new orchestrator.MailClient("mail", {
  // ...
  lists: {
    blog: {
      enabled: true, // off unless true (default false): see "A list is off until it is enabled"
      from: "Acme Blog", // the sender's display name (required once enabled); the address is the service's own
      subjectPrefix: "[Blog]", // optional, put before every subject
      replyTo: "hello@acme.example", // optional, where a reply goes (default: none)
      thanksUrl: "https://acme.example/blog/thanks", // optional, default: the client's thanksUrl
    },
  },
});
// mail.listSubscribeUrl("blog")  the form's action
// mail.listUrl("blog")           the backend's base URL: GET counts, POST .../send mails
```

A client has at most five lists. A list name is lower-case letters, digits and `-`. The options of a list are
`{ enabled?: boolean, from?: string, subjectPrefix?: string, replyTo?: string, thanksUrl?: string }`.

### A list is off until it is enabled

Each list carries an explicit `enabled` flag that defaults to `false`, so a declared list never starts
mailing by accident. While it is `false`:

- sign-up (`POST` and the form's `GET` description) answers `403 LIST_NOT_ENABLED` (a form without the kit
  lands back on the page with `mail_error=LIST_NOT_ENABLED`), before the body is read;
- the confirm link answers a small `403` page ("Sign-up is not open yet.", header
  `x-mail-error: LIST_NOT_ENABLED`) and activates nothing, even for a sign-up that was pending before the list
  was switched off;
- send answers `403 LIST_NOT_ENABLED`;
- nothing is stored or queued: no pending address, no counter, no message.

A wrong token is still a plain `401`, so the flag tells a stranger nothing. Leaving still works: an
unsubscribe link deletes the address whatever the flag says. `GET /v1/lists/{clientId}/{list}` reports
`enabled` beside `active` and `mailable`. The flag is stored in the client's entry only when it is `true`.

A list that says `enabled: true` must also name its `from` (the program fails while it is built otherwise,
naming the field). `MailClient` reports why a list is not ready, too: a disabled list logs that it is not
enabled and what would still block it (the sender is missing, or the provider cannot reach arbitrary
addresses), and an enabled list that the service cannot mail fails the program with the same reasons instead
of publishing an entry that would only answer errors.

### What the service needs

Lists mail people who are not operators, so the service needs a provider that reaches any address
(`cloudflare` with `recipients: "any"`, `aws-ses` or `http`) and `allowOpenRecipients: true`. Lists are
provider-agnostic: they use the one outbound provider the service already has. An account whose mail plan
cannot send to arbitrary addresses uses the `http` provider, for example the `resend` preset, with the
sender address of its own domain. With `recipients: "verified"` a sign-up and a send answer
`501 LISTS_UNAVAILABLE` with `details.reason` (`provider_reaches_verified_only` or
`open_recipients_not_allowed`), and nothing is queued: they never skip silently.
`GET /v1/lists/{clientId}/{list}` answers `mailable` so a check can read it. To have the program check this
while it is built, read the service's `mailListsAvailable` output:

```ts
dependsOn: orchestrator.mailServiceEdges("example", ["production"], { lists: true }),
// ...
service: orchestrator.mailServiceFrom(ctx, "example", ctx.stage, { lists: true }),
```

A service stage that does not publish the output yet is not checked on the provider, and its clients keep
working.

### The sign-up form

```html
<form
  method="post"
  action="https://mail.example.com/v1/lists/acme.production/blog/subscribe"
  data-mail-form
>
  <input name="email" type="email" required />
  <p data-mail-error="email"></p>
  <input name="_hp" tabindex="-1" autocomplete="off" hidden />
  <p data-mail-error="_form"></p>
  <button type="submit">Subscribe</button>
</form>
<div data-mail-thanks hidden>Thanks. Check your inbox to confirm.</div>
<script src="https://mail.example.com/v1/kit.js" defer></script>
```

The form kit works as it does for a request form: it reads the form's description, renders the
anti-abuse widget and shows errors inline. Without the script the form posts and the visitor lands on the
list's `thanksUrl`. The field is `email`; `_hp` is the honeypot and `cf-turnstile-response` is the widget's
token.

### The endpoints

| Call                                         | Who calls it         | Answers                                                                               |
| -------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------- |
| `POST /v1/lists/{clientId}/{list}/subscribe` | a browser            | `202 {"accepted":true}` (JSON) or `303` to the thanks page; the same for any address  |
| `GET /v1/lists/{clientId}/{list}/subscribe`  | the form kit         | the form's public description (the `email` field, the widget's key, the privacy link) |
| `GET /v1/lists/confirm?t=`                   | a person             | a small page; makes a pending address active                                          |
| `GET` or `POST /v1/lists/unsubscribe?t=`     | a person, a mail app | a small page; deletes the address (RFC 8058 one-click on `POST`)                      |
| `GET /v1/lists/{clientId}/{list}`            | an app's backend     | `{"v":1,"list","enabled","active","mailable"}`                                        |
| `POST /v1/lists/{clientId}/{list}/send`      | an app's backend     | `{"v":1,"list","active","accepted","alreadySent","deferred"}`                         |

The two backend calls carry `Authorization: Bearer mk_…`, the client's own token. Sign-up needs an allowed
origin, like a form. No answer carries an address.

**Sign-up and double opt-in.** An address is lower-cased and checked. It is stored as pending with a random
token (256 bits; only its hash is stored, compared in constant time) and one message carries the link. Only
that link makes the address active. A pending address expires after 3 days and is deleted. A pending address
is mailed at most once an hour and at most three times, so the form cannot be used to mail a stranger
over and over, and a new link replaces the old one. A sign-up for an address that is active, or pending and
not yet due another mail, mails nothing and answers exactly as a new one does. The sign-up counts against the
same per-address hourly limit and per-day cap as the client's forms (`submissionsPerIpHour`,
`submissionsPerDay`).

**Send.** The body is `{ "subject", "text", "html"?, "idempotencyKey" }` (`text` up to 100000 characters,
`html` up to 200000). The service sends one message per active address through the configured provider and
records each send per (`idempotencyKey`, address) for 7 days, so a retry never sends twice and a new
subscriber is reached on the retry. Use one key per message, such as a post's id. Every message carries the
`subjectPrefix`, a footer with the unsubscribe link and the privacy link, the `List-Unsubscribe` and
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers, and `html` as an alternative when sent. The
sender's text cannot remove the footer.

The client's `sendsPerDay` cap counts one message per address. When it runs out the call answers
`429 QUOTA_EXCEEDED` with `Retry-After` and `details: { accepted, alreadySent, deferred }`: the first
addresses were taken, and a retry with the same `idempotencyKey` after the cap resets finishes the list.
Messages are delivered from the client's queue in small batches with retries for a failing provider, so
`accepted` means queued.

**Leaving.** The unsubscribe link in every message deletes the address, and no message after it is sent,
including one already queued. A link that is not valid changes nothing. Unsubscribe links are a keyed MAC
over the subscriber's id, because every message must carry one and a stored hash cannot be given back.

**What the service keeps.** The address, and when it joined, in the client's own object; nothing of one client
is visible to another. An address is never written to a log, a webhook, an error or an answer. The confirm
and unsubscribe pages have no script, no image, no font, no tracking and no third party.

## Rotate

- **An app's token:** replace the stage's generated token (a new value) and
  deploy the app. The entry holds up to two hashes, so a rolling restart
  overlaps.
- **The service's keys:** replace a seed and deploy the service, then redeploy
  every app (the sealed widget keys are re-sealed) and update every webhook
  receiver's public key. Replacing the signing seed also ends the unsubscribe links
  already mailed (a subscriber can leave from any message sent afterwards).

## When something is refused

The service logs one line per refusal, `{"event":"mail.refused","clientId","reason"}`,
and never logs a token, an address list or a field. The reasons are the error
codes: `UNKNOWN_CLIENT` (no entry yet, or not propagated), `ORIGIN_NOT_ALLOWED`
(add the origin), `CAPTCHA_FAILED`, `INVALID_FIELD`, `RATE_LIMITED`,
`QUOTA_EXCEEDED`, `UNAUTHORIZED` (a wrong token) and `RECIPIENT_NOT_ALLOWED` (the
provider cannot reach that address, or the app may mail only its operators),
`UNKNOWN_LIST` (the client declares no such list), `LIST_NOT_ENABLED` (the list
does not say `enabled: true`: see [Lists](#a-list-is-off-until-it-is-enabled)) and
`LISTS_UNAVAILABLE` (the provider cannot mail subscribers: see [Lists](#lists)).
