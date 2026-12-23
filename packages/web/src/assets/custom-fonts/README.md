# Custom Local Fonts (Gitignored)

Place any personal or licensed font files (`.woff2`, `.ttf`, `.otf`) in this
directory to bundle them into local Web or Electron builds of Mare GUI.

Files in this directory are ignored by Git and are never committed to the
repository.

## Usage

1. Copy [`packages/web/src/styles/local-fonts.example.css`](../../styles/local-fonts.example.css)
   to `packages/web/src/styles/local-fonts.css` (also gitignored).
2. Add `@font-face` rules pointing to `url("../assets/custom-fonts/<your-font>")`
   and override `--cds-font-sans`, `--cds-font-voice`, and/or `--cds-font-mono`
   in `:root`.
3. Run `npm run dev:web`, `npm run dev:desktop`, or `npm run build` as usual.
   Vite automatically detects `local-fonts.css` and bundles the referenced font
   assets.
