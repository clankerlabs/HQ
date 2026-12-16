# Brand packs

The web app's name and look are data: one folder here per brand, and `replica.json` `brand.id` names the one a
build wears. No component knows a brand, and nothing in `packages/common` is configured for one.

```
brands/<id>/
  brand.json     name, description and the two theme colours (the page head, the web manifest, the app's name)
  theme.css      the token contract below
  public/        icon.png (1024 px), apple-touch-icon.png (180 px) and any fonts: served from /
```

## Give the app your name and look

1. Copy a pack: `cp -r apps/client/brands/hq apps/client/brands/acme`.
2. Edit `brands/acme/brand.json`, replace the two icons, and change the colours and fonts in `theme.css`.
3. Set `"brand": { "id": "acme" }` in `replica.json`.
4. `pnpm --dir apps/client test` checks the pack is whole and that its text reads at 4.5:1 on every surface, in
   both themes; `pnpm --dir apps/client run build` then wears it.

Nothing outside the new folder and `replica.json` changes. A missing or misspelled id stops the build and names the
folder it looked for.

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

A pack whose palette misses the 4.5:1 floor lists exactly what it misses in `contrast-exceptions.json`
(`{ ":root": ["text on surface: ratio"], ".dark": [...] }`), so the list can only shrink.
