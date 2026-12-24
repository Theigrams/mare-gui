# Bundled & Custom Fonts Guide

`mare-gui` ships with open-source **SIL Open Font License 1.1** variable fonts out of the box and supports **three** ways to customize typography — including two **zero-rebuild** runtime methods that work directly with prebuilt `Mare.app` `.dmg` / `.zip` releases and web builds.

---

## 1. Default Bundled Fonts vs. Custom Fonts

Out of the box, `@mare-gui/web` bundles two high-craft open-source variable typefaces:

- **UI Sans (`--cds-font-sans`, `--cds-font-sans-display`)**: [`Inter Variable`](https://fontsource.org/fonts/inter) (`opsz` 14–32, `wght` 100–900, Roman & Italic, SIL OFL 1.1)
- **Prose / Voice Serif (`--cds-font-voice`)**: [`Newsreader Variable`](https://fontsource.org/fonts/newsreader) (`opsz` 6–72, `wght` 200–800, Roman & Italic, SIL OFL 1.1)
- **Code / Monospace (`--cds-code-font`, `--cds-font-mono`)**: System & developer monospace stack (`"SF Mono"`, `"JetBrains Mono"`, `ui-monospace`, `Menlo`, `Consolas`, `monospace`)

Both Inter Variable and Newsreader Variable natively support the continuous `wght` axis used by `mare-gui`'s dark-mode optical weight adjustment (`360` / `460` / `540` / `560`). Full copyright notices and license text are included in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

### Visual Comparison

The comparison below shows the bundled open-source pair (**Inter Variable + Newsreader Variable**) alongside a user-supplied custom variable pair (**Anthropic Sans + Anthropic Serif**):

![Typography comparison: Inter + Newsreader vs Anthropic Sans + Serif](./assets/font-comparison.png)

**Key visual takeaways:**

1. **CJK text (Chinese / Japanese / Korean) is identical**: Both stacks place Latin faces before the system CJK fallback (`PingFang SC` / `PingFang TC` / `Hiragino Sans GB` / `Noto Sans SC`), so CJK rendering has **zero difference**.
2. **UI Sans is a very close match**: Inter Variable and custom humanist sans-serifs like Anthropic Sans share similar legibility and variable-weight crispness, with only subtle (~6%) differences in character width and warmth.
3. **Prose Serif is the main visual difference**: Compared to Newsreader Variable's slender, high-contrast editorial book serif, wider humanist serifs (such as Anthropic Serif) have a larger x-height and warmer, fuller strokes at body reading sizes.

> **Licensing note:** `mare-gui` does **not** bundle or distribute proprietary or commercial fonts (such as Anthropic Sans / Anthropic Serif). To use commercial or third-party fonts, supply font files that you already own or have installed locally on your machine.

---

## Which Customization Method Should I Use?

| Method | Rebuild Required? | Survives `Mare.app` Upgrades? | Best For |
| --- | --- | --- | --- |
| **Method 1: Settings UI inputs** | No | Yes | System fonts installed in Font Book / OS fonts |
| **Method 2: `~/.config/mare/gui/custom.css` + `fonts/`** *(Recommended)* | No | Yes | Variable `.woff2`/`.ttf`/`.otf` font files, Roman + Italic pairs, full `@font-face` control |
| **Method 3: Build-time `local-fonts.css`** | Yes (`npm run build`) | Bundled into your local build | Developers self-building a portable local `Mare.app` |

### Precedence Order (Highest Wins)

1. **Settings UI runtime inputs** (`UI font`, `Prose font`, `Code font` — when non-empty)
2. **Runtime local stylesheet** (`~/.config/mare/gui/custom.css`, served live from `/user-assets/custom.css`)
3. **Build-time local override** (`packages/web/src/styles/local-fonts.css`, gitignored)
4. **Bundled SIL OFL defaults** (`Inter Variable` + `Newsreader Variable` + system monospace)

---

## Method 1 — Settings UI Runtime Inputs (Fastest, Zero Rebuild)

Use this method if your desired fonts are already installed in **macOS Font Book** (or your Linux system fonts):

1. Open **Settings** (`⌘,` on macOS, `Ctrl+,` on Linux/Windows) and go to the **Appearance** tab.
2. Scroll to the font inputs:
   - **UI font** — sets `--cds-font-sans` and `--cds-font-sans-display`
   - **Prose font** — sets `--cds-font-voice`
   - **Code font** — sets `--cds-code-font` / `--cds-font-mono`
   - Each input dynamically displays the **currently active resolved font family** as its placeholder (e.g. `Inter Variable`, `Newsreader Variable`, `SF Mono` by default, or your active family from `custom.css` as soon as it loads or reloads), while leaving the stored override empty so `custom.css` is never shadowed.
3. Type a font family name (for example, `IBM Plex Sans`, `Charter`, or `JetBrains Mono`) — changes apply **immediately** as you type:
   - Entering a single family name automatically appends Latin-before-CJK fallbacks so English text never falls back to a CJK font.
   - Entering a comma-separated CSS stack (e.g. `"My Sans", "Helvetica Neue", sans-serif`) uses your stack verbatim.
4. Click **Reset** next to any field to clear the inline override and fall back to Method 2 (`custom.css`) or bundled defaults.

---

## Method 2 — `~/.config/mare/gui/custom.css` + `fonts/` (Recommended for Variable Fonts)

This method requires **zero Node.js setup**, works directly with downloaded `Mare.app` `.dmg` / `.zip` releases and the Web Gateway, supports full variable-font `@font-face` rules (Roman + Italic, `font-weight: 300 800`, `font-feature-settings`), and **survives `Mare.app` upgrades**.

### Directory Resolution Order

`mare-gui` resolves your runtime style folder in this order:

1. `$MARE_GUI_CONFIG_DIR` (if set)
2. `$MARE_HOME/config/gui` (if `MARE_HOME` is set)
3. `$XDG_CONFIG_HOME/mare/gui` (if `XDG_CONFIG_HOME` is set)
4. `~/.config/mare/gui` (default on macOS & Linux)

### Step-by-Step Setup

1. **Open the local config folder from Settings**:
   - Open **Settings -> Appearance -> Custom CSS & local fonts** and click **Open folder**.
   - `mare-gui` creates `~/.config/mare/gui/` and `~/.config/mare/gui/fonts/`, writes a commented starter `custom.css` (only if one does not already exist — existing edits are never overwritten), and reveals the folder in Finder / your OS file manager.
2. **Copy your font files into `fonts/`**:
   - Copy your `.woff2`, `.woff`, `.ttf`, or `.otf` files into `~/.config/mare/gui/fonts/`.
   - For example, if you have a 4-file variable Sans + Serif pair (such as user-supplied `AnthropicSans-*.ttf` / `AnthropicSerif-*.ttf` or any other custom variable fonts), drop all 4 files into `~/.config/mare/gui/fonts/`:
     ```text
     ~/.config/mare/gui/
     ├── custom.css
     └── fonts/
         ├── CustomSans-Roman-Variable.ttf     (or AnthropicSans-Romans-Variable.ttf)
         ├── CustomSans-Italic-Variable.ttf    (or AnthropicSans-Italics-Variable.ttf)
         ├── CustomSerif-Roman-Variable.ttf    (or AnthropicSerif-Romans-Variable.ttf)
         └── CustomSerif-Italic-Variable.ttf   (or AnthropicSerif-Italics-Variable.ttf)
     ```
3. **Paste `@font-face` + `:root` overrides into `~/.config/mare/gui/custom.css`**:

   Replace the filenames below with the exact filenames you placed inside `fonts/` (use `format("woff2")` for `.woff2`, `format("truetype")` for `.ttf`, or `format("opentype")` for `.otf`):

   ```css
   /* 4-file variable Sans + Serif example (e.g. user-supplied Anthropic Sans/Serif or any variable pair) */
   @font-face {
     font-family: "Custom UI Sans";
     src: url("./fonts/CustomSans-Roman-Variable.ttf") format("truetype");
     font-weight: 300 800;
     font-style: normal;
     font-display: swap;
     font-feature-settings: "dlig" 0;
   }

   @font-face {
     font-family: "Custom UI Sans";
     src: url("./fonts/CustomSans-Italic-Variable.ttf") format("truetype");
     font-weight: 300 800;
     font-style: italic;
     font-display: swap;
     font-feature-settings: "dlig" 0;
   }

   @font-face {
     font-family: "Custom Prose Serif";
     src: url("./fonts/CustomSerif-Roman-Variable.ttf") format("truetype");
     font-weight: 300 800;
     font-style: normal;
     font-display: swap;
     font-feature-settings: "dlig" 0;
   }

   @font-face {
     font-family: "Custom Prose Serif";
     src: url("./fonts/CustomSerif-Italic-Variable.ttf") format("truetype");
     font-weight: 300 800;
     font-style: italic;
     font-display: swap;
     font-feature-settings: "dlig" 0;
   }

   :root {
     /* Keep Latin system fallbacks before CJK fallbacks via var(--font-sans-fallbacks). */
     --cds-font-sans: "Custom UI Sans", var(--font-sans-fallbacks);
     --cds-font-sans-display: var(--cds-font-sans);
     --cds-font-voice:
       "Custom Prose Serif", ui-serif, Georgia, "Times New Roman",
       var(--font-cjk-sans-fallback), serif;
     /* Optional: customize default monospace while preserving Settings -> Code font. */
     /* --font-ui-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace; */
   }
   ```

4. **Click "Reload CSS" in Settings**:
   - Return to **Settings -> Appearance -> Custom CSS & local fonts** and click **Reload CSS**.
   - Your fonts load **immediately without restarting `Mare.app`**, and the status badge updates to show `custom.css active` and the detected font file count.
   - **Important:** Make sure the **UI font**, **Prose font**, and **Code font** text inputs above it are blank (click **Reset** if needed), because non-empty Method 1 inputs take precedence over `custom.css`.

### Security & Serving Notes

- Both Electron (`mare-gui://app/user-assets/*`) and the loopback Web Gateway (`/user-assets/*`, proxied automatically in `npm run dev:web`) serve only allowlisted extensions (`.css`, `.woff2`, `.woff`, `.ttf`, `.otf`) with symlink-safe `realpath` containment inside your config directory and `Cache-Control: no-store`.
- When `custom.css` does not exist yet, `/user-assets/custom.css` returns `200 OK` with an empty CSS response so fresh installs have zero console errors.

---

## Method 3 — Build-Time Local Override (For Developers Building from Source)

If you build `mare-gui` from source and want custom fonts bundled directly inside `packages/web/dist/` and `Mare.app` without touching tracked files:

1. **Copy the example override stylesheet**:

   ```bash
   cp packages/web/src/styles/local-fonts.example.css packages/web/src/styles/local-fonts.css
   ```

2. **Place local font files in `packages/web/src/assets/custom-fonts/`** (optional if using `local("...")` system fonts). Both `packages/web/src/styles/local-fonts.css` and `packages/web/src/assets/custom-fonts/*` (except `README.md`) are protected by `.gitignore`.
3. **Edit `packages/web/src/styles/local-fonts.css`** to declare `@font-face` rules pointing to `url("../assets/custom-fonts/...")` and override `--cds-font-sans`, `--cds-font-sans-display`, `--cds-font-voice`, and/or `--font-ui-mono`.
4. **Run or rebuild**:

   ```bash
   npm run dev:web        # Immediate HMR preview
   npm run build          # Production web + Electron build
   npm run package:mac    # Self-contained Mare.app with your local fonts bundled
   ```

When `packages/web/src/styles/local-fonts.css` is absent (default OSS & CI builds), Vite's `virtual:mare-local-fonts.css` plugin loads an empty stylesheet with zero warnings or errors.

---

## Licensing Reminder

Never commit third-party commercial, proprietary, or unlicensed font binaries into git history. Verify `git status` is clean before opening a pull request; `.gitignore` protects `local-fonts.css` and `custom-fonts/` automatically unless force-added.
