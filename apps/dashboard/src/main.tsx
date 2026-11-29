import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { reportError, startObservability } from "./observe.ts";
import "./styles.css";

startObservability();

createRoot(document.getElementById("root")!, {
  onUncaughtError: (error) => reportError(error, { source: "react" }),
  onRecoverableError: (error) => reportError(error, { source: "react.recoverable" }),
}).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
