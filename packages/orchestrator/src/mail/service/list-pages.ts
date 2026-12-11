/**
 * The small pages a list sends a person to: the link in a confirmation mail and
 * the link in every message. Server-rendered, one inline stylesheet, no script,
 * no image, no font, no third party and nothing that tracks. Every value that
 * came from a record is escaped.
 */

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const STYLE =
  "color-scheme:light dark;font:16px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;" +
  "max-width:34rem;margin:12vh auto;padding:0 1.25rem;background:Canvas;color:CanvasText";

/** A page: a heading, short paragraphs (plain text) and optionally one link. */
function listPage(
  status: number,
  title: string,
  paragraphs: string[],
  link?: { href: string; text: string },
  extraHeaders: Record<string, string> = {},
): Response {
  const body = [
    `<h1 style="font-size:1.5rem;margin:0 0 1rem">${esc(title)}</h1>`,
    ...paragraphs.map((p) => `<p style="margin:0 0 1rem">${esc(p)}</p>`),
    ...(link
      ? [
          `<p style="margin:0"><a href="${esc(link.href)}" style="color:inherit">${esc(link.text)}</a></p>`,
        ]
      : []),
  ].join("\n");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
</head>
<body style="${STYLE}">
${body}
</body>
</html>
`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...extraHeaders,
    },
  });
}

export const confirmedPage = (name: string, list: string, privacyUrl: string) =>
  listPage(
    200,
    "You are subscribed",
    [
      `You will now get the ${list} list of ${name} by email.`,
      "Every message has a link to leave the list.",
    ],
    { href: privacyUrl, text: "How your address is handled" },
  );

export const unsubscribedPage = (name: string | null, list: string) =>
  listPage(200, "You are unsubscribed", [
    name
      ? `Your address is removed from the ${list} list of ${name}.`
      : `Your address is removed from the ${list} list.`,
    "No more messages are sent to it.",
  ]);

export const notEnabledPage = () =>
  listPage(
    403,
    "Subscriptions are not open yet",
    [
      "This list is not taking subscriptions at the moment.",
      "Nothing was saved.",
    ],
    undefined,
    { "x-mail-error": "LIST_NOT_ENABLED" },
  );

export const badLinkPage = () =>
  listPage(404, "This link does not work", [
    "It may have expired or been used already. A link to confirm a subscription works for 3 days.",
    "To get a new one, subscribe again from the site.",
  ]);
