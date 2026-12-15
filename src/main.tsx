import { WorkbenchSessionProvider } from "./pages/WorkbenchSession";
import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import "./base.css";
if (import.meta.env.VITE_WORKBENCH_MODE === "enabled") document.documentElement.dataset.edition = "workbench";
const Site = import.meta.env.MODE === "legacy"
  ? lazy(() => import("./App"))
  : lazy(() => import("./pages/DocxPreview"));
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HashRouter>
      <WorkbenchSessionProvider><Suspense fallback={<p role="status">正在打开社区研报…</p>}>
        <Site />
      </Suspense></WorkbenchSessionProvider>
    </HashRouter>
  </React.StrictMode>,
);
