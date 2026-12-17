import { WorkbenchSessionProvider } from "./pages/WorkbenchSession";
import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { AsyncLoadBoundary, PageLoadError } from "./shell/AsyncLoadBoundary";
import "./base.css";
import LoadingSkeleton from "./shell/LoadingSkeleton";
if (import.meta.env.VITE_WORKBENCH_MODE === "enabled") document.documentElement.dataset.edition = "workbench";
const Site = import.meta.env.MODE === "legacy"
  ? lazy(() => import("./App"))
  : lazy(() => import("./pages/DocxPreview"));
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HashRouter>
      <WorkbenchSessionProvider>
        <AsyncLoadBoundary fallback={<PageLoadError siteUnavailable />}>
          <Suspense fallback={<div className="site-boot"><LoadingSkeleton label="社区研报" layout="page" /></div>}>
            <Site />
          </Suspense>
        </AsyncLoadBoundary>
      </WorkbenchSessionProvider>
    </HashRouter>
  </React.StrictMode>,
);
