import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./ErrorBoundary";

window.addEventListener("error", (e) => {
  console.error("[window.error]", e.message, e.error);
});

window.addEventListener("unhandledrejection", (e) => {
  console.error("[unhandledrejection]", e.reason);
});

// Suppress webkit2gtk's native context menu (Inspect Element, Reload, …) so
// our own React-rendered menus aren't preempted by it. Allow the native menu
// inside text inputs / textareas / contenteditable areas so paste-from-system
// + spellcheck suggestions still work.
window.addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;
  if (t.matches("input, textarea")) return;
  if (t.closest("[contenteditable], [contenteditable='true']")) return;
  e.preventDefault();
});

const root = document.getElementById("root");
if (!root) {
  document.body.innerText = "Fatal: #root not found in index.html";
} else {
  ReactDOM.createRoot(root as HTMLElement).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}
