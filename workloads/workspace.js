import {build,dataset,useSpec} from "./recipe.js";
import {traffic} from "./traffic.js";
import {records} from "./notebook.js";
import {inspect} from "./analysis.js";
import {forecast} from "./growth.js";
import {mountTrends} from "./workload-trends.js";
import {board} from "./exchange.js";
import {guide} from "./guide.js";
import {activate} from "./workspace-context.js";

export function workspaceTools(body, scope) {
  const root = body.querySelector("#view-guide");
  const help = guide(body);
  function show(key, id, step) {
    if (key === "runs") records(root, id, step);
    else if (["recipe", "preview", "local"].includes(key)) build(root, id === "own" ? null : id);
    else if (key === "growth" && id === "self") forecast(root);
    else if (key === "report" && ["sessions", "agent"].includes(id)) inspect(root, id);
    else if (key === "report" || key === "analysis") traffic(root);
    else return false;
    return true;
  }
  return {
    site: {show, dataset, useSpec, board, forecast},
    attach(studio) { return activate({Studio: studio, studioSnapshot: scope.studioSnapshot}); },
    trends(studio, snapshot) { mountTrends(body.querySelector("#view-growth"), studio, snapshot); },
    help,
  };
}
