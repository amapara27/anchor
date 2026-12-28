import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// The Mac web view hands an Escape back to the page with the same time stamp until something
// handles it, so one press would close a dialog and then the panel behind it.
let lastEscape = -1;
window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (e.timeStamp === lastEscape) { e.preventDefault(); e.stopImmediatePropagation(); }
  lastEscape = e.timeStamp;
}, true);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
