import { WorkbenchSessionProvider } from "./pages/WorkbenchSession";
import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, parsePath } from "react-router-dom";
import { startOverviewRequests } from "./pages/report-preview-data";
import "./base.css";
const legacy = import.meta.env.MODE === "legacy";
const Site = legacy
  ? lazy(() => import("./App"))
  : lazy(() => import("./pages/DocxPreview"));
const path = parsePath(window.location.hash.slice(1)).pathname || "/";
const initialOverview = !legacy && path === "/" ? startOverviewRequests() : undefined;
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HashRouter>
      <WorkbenchSessionProvider><Suspense fallback={<p role="status">正在打开社区研报…</p>}>
        <Site initialOverview={initialOverview} />
      </Suspense></WorkbenchSessionProvider>
    </HashRouter>
  </React.StrictMode>,
);
