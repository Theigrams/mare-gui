# Bundled & Custom Local Fonts

`mare-gui` ships with open-source variable fonts out of the box and supports optional, gitignored local font overrides for users who want to build with custom or locally licensed typefaces.

## 1. Bundled Open-Source Fonts (Default)

By default, `@mare-gui/web` bundles two **SIL Open Font License 1.1** variable typefaces via npm:

- **UI Sans**: [`@fontsource-variable/inter`](https://fontsource.org/fonts/inter) (`"Inter Variable"`, `wght` 100–900)
- **Editorial / Voice Serif**: [`@fontsource-variable/newsreader`](https://fontsource.org/fonts/newsreader) (`"Newsreader Variable"`, `wght` 200–800, `opsz` 6–72)
- **Code / Monospace**: System & developer monospace stack (`"SF Mono"`, `"JetBrains Mono"`, `ui-monospace`, `Menlo`, `Consolas`, `monospace`), configurable at runtime via **Settings -> Code Font** (`--cds-code-font`).

Both Inter Variable and Newsreader Variable natively support the continuous `wght` axis used by `mare-gui`'s dark-mode optical weight adjustment (`360` / `460` / `540` / `560`). Full license notices are recorded in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

## 2. Optional Local Custom Fonts (Zero-Leak Hook)

If you prefer different fonts — including system-installed typefaces or locally owned commercial variable fonts — you can configure them locally without touching tracked source files or committing font binaries.

### How It Works

1. `packages/web/vite.config.ts` registers a virtual CSS module plugin (`virtual:mare-local-fonts.css`), imported in `packages/web/src/app/main.tsx` right after `packages/web/src/styles/index.css`.
2. When `packages/web/src/styles/local-fonts.css` does **not** exist (default repository & CI builds), the virtual module resolves to an empty stylesheet with zero warnings or errors.
3. When `packages/web/src/styles/local-fonts.css` **does** exist, Vite resolves directly to that file, processes its `@font-face` declarations, and automatically bundles any relative `url("../assets/custom-fonts/...")` font assets (`.woff2`, `.woff`, `.ttf`, `.otf`) into `packages/web/dist/` (and into `Mare.app` when running `npm run package:mac`).
4. Both paths are listed in `.gitignore`:
   - `packages/web/src/styles/local-fonts.css`
   - `packages/web/src/assets/custom-fonts/`

### Step-by-Step Setup

1. **Copy the example override stylesheet**:

   ```bash
   cp packages/web/src/styles/local-fonts.example.css packages/web/src/styles/local-fonts.css
   ```

2. **(Optional) Place your local font files in `packages/web/src/assets/custom-fonts/`**:

   Drop `.woff2`, `.ttf`, or `.otf` files into `packages/web/src/assets/custom-fonts/`. Everything in that directory (except its `README.md`) is gitignored and will not appear in `git status`.

   > If your fonts are already installed in macOS/Linux system fonts, you can reference them directly with `local("...")` in `local-fonts.css` without copying files.

3. **Define `@font-face` rules and override the semantic tokens in `packages/web/src/styles/local-fonts.css`**:

   ```css
   @font-face {
     font-family: "My Custom Sans";
     src: url("../assets/custom-fonts/MyCustomSans-Variable.woff2") format("woff2");
     font-weight: 300 800;
     font-style: normal;
     font-display: swap;
   }

   @font-face {
     font-family: "My Custom Serif";
     src: url("../assets/custom-fonts/MyCustomSerif-Variable.woff2") format("woff2");
     font-weight: 300 800;
     font-style: normal;
     font-display: swap;
   }

   :root {
     /* Keep Latin system fallbacks before CJK fallbacks via var(--font-sans-fallbacks). */
     --cds-font-sans: "My Custom Sans", var(--font-sans-fallbacks);
     --cds-font-sans-display: var(--cds-font-sans);
     --cds-font-voice: "My Custom Serif", Georgia, ui-serif, var(--font-cjk-sans-fallback), serif;
     /* Optional: override default monospace while preserving the Settings -> Code Font hook. */
     --font-ui-mono: "My Custom Mono", "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
   }
   ```

4. **Run or rebuild**:

   ```bash
   npm run dev:web        # Immediate HMR preview
   npm run build          # Production web + Electron build
   npm run package:mac    # Self-contained Mare.app with your local fonts bundled
   ```

## 3. Licensing Note

Never commit third-party commercial, proprietary, or unlicensed font files into git history. Verify `git status` is clean before opening a pull request; `.gitignore` protects `local-fonts.css` and `custom-fonts/` automatically unless force-added.
