import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/index.css";
import "katex/dist/katex.min.css";
import "../conversation/prose.css";
import "../diff-panel/diff.css";
import "../composer/composer.css";
import "../interactions/interactions.css";
import { App } from "./App.js";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
