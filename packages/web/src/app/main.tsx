import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/standard.css";
import "@fontsource-variable/inter/standard-italic.css";
import "@fontsource-variable/newsreader/standard.css";
import "@fontsource-variable/newsreader/standard-italic.css";
import "../styles/index.css";
import "virtual:mare-local-fonts.css";
import "katex/dist/katex.min.css";
import "../conversation/prose.css";
import "../diff-panel/diff.css";
import "../composer/composer.css";
import "../interactions/interactions.css";
import { initUserCustomCss } from "../settings/userCustomCss.js";
import { App } from "./App.js";

initUserCustomCss();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
