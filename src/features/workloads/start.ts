import { startDistribution } from "./distribution";
import { researchRoute, workspaceRoute } from "./route";

// Keep this entry independent of React and the virtual document. On a slow
// connection the user may have navigated away before the module arrives.
if (window.readerWorkload === location.pathname) {
  startDistribution(researchRoute(workspaceRoute(location.pathname, true)));
}
