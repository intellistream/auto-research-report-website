import React, { lazy, Suspense } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { BrowserRouter, HashRouter } from "react-router-dom";
import "./base.css";
import { ReaderApp } from "./ReaderApp";
import { prepareHydration } from "./pages/reader-pages";
import { preloadSection } from "./pages/navigation-pages";
import { usesPaths } from "./features/reader/links";
import { RoutePending } from "./shell/LoadingSkeleton";
import { PageLoadError } from "./shell/AsyncLoadBoundary";

const paths = usesPaths();
if (import.meta.env.VITE_WORKBENCH_MODE === "enabled") document.documentElement.dataset.edition = "workbench";
const root = document.getElementById("root")!;
const Router = paths ? BrowserRouter : HashRouter;
const Legacy = import.meta.env.MODE === "legacy" ? lazy(() => import("./App")) : undefined;
// A module entry runs after the parser's blocking stylesheets have settled.
// Vite only reports dynamic import failures for *later* route stylesheets.
const missingStyles = Array.from(document.querySelectorAll<HTMLLinkElement>("link[data-site-style]"))
  // Chromium also exposes an empty CSSStyleSheet on a same-origin HTTP 404.
  .some(link => !link.sheet?.cssRules.length);
const restored = !missingStyles && paths && root.dataset.route === location.pathname + location.search && root.hasChildNodes();
const embedded = restored && document.getElementById("reader-report")?.textContent;
const report = embedded ? JSON.parse(embedded) : undefined;
const app = (
  <React.StrictMode>
    <Router>
      {missingStyles ? <PageLoadError siteUnavailable />
        : Legacy ? <Suspense fallback={<RoutePending label="正在打开研报…" />}><Legacy /></Suspense>
        : <ReaderApp report={report} />}
    </Router>
  </React.StrictMode>
);
async function start() {
  if (restored) await prepareHydration(location.pathname, location.search);
  if (restored && root.dataset.route === location.pathname + location.search) {
    hydrateRoot(root, app);
  } else {
    if (paths && !missingStyles) preloadSection(location.pathname);
    root.replaceChildren();
    document.documentElement.removeAttribute("data-route-changed");
    createRoot(root).render(app);
  }
}
void start();
