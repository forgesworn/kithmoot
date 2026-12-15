# Themes

Every colour in the web app is a token in `tokens.json`. `npm run theme`
generates `app/src/theme-tokens.css` from it (`--check` fails if the committed
file is stale). Android reads the same file.

## What is in the file

- `themes`: `dark`, `light`, `contrast-dark`, `contrast-light`. Each lists every
  colour token, with no inheritance, so a new theme cannot silently miss one.
- `moreContrast`: small bumps applied to `dark` and `light` when the OS asks for
  more contrast. The high contrast themes ignore it.
- `palettes`: the colour vision palette (`blue-yellow`), as overrides over each
  theme. It is a modifier, not a theme, so it works over all of them.
- `aliases`, `aliasKeywords`: names kept from before the calm shell.
- `forcedColors`: system colours for Windows contrast themes. They always win.
- `checks`, `separation`: the contrast and colour separation rules the tests
  enforce for every combination.

Non-colour tokens (type, space, radius, control height) stay in `style.css`.

## Adding a skin

1. Add a theme object to `themes` with every token and its `colorScheme`, and
   its overrides to each entry in `palettes`.
2. Add its id to `APPEARANCES` in `app/src/appearance.ts`, and to the
   `kithmoot.appearance` allowlist in `app/src/ordinary-physical-snapshot.ts`
   (with a test in its test file).
3. Add a radio and its label to Settings > Display in `app/index.html`.
4. Add it to the generator's block list in `scripts/theme-tokens.mjs` and to
   the desktop menu in `desktop/app-menu.mjs`.
5. Run `npm run theme` and `npm test`. The contrast test refuses a skin that
   fails a check, and the cascade test proves the generated sheet resolves to
   exactly the values in the file.

## Rules

- No new colour literals in CSS: `literals.test.ts` counts them per file.
- Anything other people see (share marks, recording frames, the poll card)
  must not read the theme: `never-themed.test.ts`.
- Imported skins are out of scope. A future import must accept token values
  only (hex colours), validated against the token list and the contrast test
  before it is applied; arbitrary CSS could load `url()`s.
