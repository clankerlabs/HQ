# Brand packs

A new HQ wears `hq`: plain greys, light and dark, with round corners and the device's own font. It is meant to
suit any team as it is, and to be easy to replace. Its logo is the black and white mark of Clanker Labs, who make HQ.

The web app's name and look are data: one folder here per brand, and `replica.json` `brand.id` names the one a
build wears. No component knows a brand, and nothing in `packages/common` is configured for one.

```
brands/<id>/
  brand.json     name, description and the two theme colours (the page head, the web manifest, the app's name)
  theme.css      the token contract below
  public/        icon.png (1024 px, the logo), apple-touch-icon.png (180 px) and any fonts: served from /
```

## Give the app your name and look

1. Copy a pack: `cp -r apps/client/brands/hq apps/client/brands/acme`.
2. Edit `brands/acme/brand.json`, replace the two icons, and change the colours and fonts in `theme.css`.
3. Set `"brand": { "id": "acme" }` in `replica.json`.
4. `pnpm --dir apps/client test` checks the pack is whole and that its text reads at 4.5:1 on every surface, in
   both themes; `pnpm --dir apps/client run build` then wears it.

Nothing outside the new folder and `replica.json` changes. A missing or misspelled id stops the build and names the
folder it looked for.

### Only the logo

The logo is one square picture, `public/icon.png`. The sign-in screen and the top bar show it before the app's name, and
the browser tab, the installed app and its alerts use it too. An iPhone's Home Screen takes `public/apple-touch-icon.png`.

To show your own, do steps 1 and 3 above, then replace those two files in your folder and keep their names. The
name beside the logo is `name` in `brand.json`. In your own folder, an upgrade of HQ does not put the old logo back.

## The token contract

`theme.css` sets, in `:root` (light) and `.dark`, every colour the kit reads: `--background`, `--foreground`,
`--body`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`,
`--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--subtle-foreground`, `--dim`,
`--accent`, `--accent-foreground`, `--destructive`, `--success`, `--warning`, `--rule`, `--border`, `--input`,
`--ring`, `--code`, `--sidebar` (hex values).

The shape is set once: `--label-case` and `--label-tracking` (how a label, a button or a badge is written) in
`:root`, and in `@theme inline` the fonts `--font-sans`, `--font-mono`, `--font-brand` (the wordmark) and
`--font-label`, and the radii. A font a pack names but does not ship falls back to the device's; a font it ships
goes in `public/` and is declared with `@font-face` (the app's content security policy allows no font host).

These may be left out (`src/app/brand-defaults.css` holds what the app wears then: square, with `// ` before a
section's name):

| Token                                    | What it sets                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `--radius-control`                       | the corners of a button, a field, a badge, a picture's frame               |
| `--radius-panel`                         | the corners of a card, a menu, a dialog, a sheet                           |
| `--radius-pill`                          | a status dot, a switch, the count on a tab                                 |
| `--radius-inline`                        | code and a name inside a sentence                                          |
| `--panel-edge`, `--panel-edge-color`     | the line on top of a dialog, a menu and the sign-in card: width and colour |
| `--label-size`                           | the size of a label                                                        |
| `--eyebrow-mark`                         | what stands before a section's name                                        |
| `--font-meta` (in `@theme inline`)       | the font of a time, a count and other data beside the words                |

A pack whose palette misses the 4.5:1 floor lists exactly what it misses in `contrast-exceptions.json`
(`{ ":root": ["text on surface: ratio"], ".dark": [...] }`), so the list can only shrink.
