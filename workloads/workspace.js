import {configId} from "./shared.js";
import {build,dataset,useSpec,mountResult} from "./recipe.js";
import {traffic} from "./traffic.js";
import {records} from "./notebook.js";
import {inspect} from "./analysis.js";
import {forecast} from "./growth.js";
import {mountTrends} from "./workload-trends.js";
import {board} from "./exchange.js";
import {prepare,explain,launch} from "./launch.js";
import {guide} from "./guide.js";
import {activate} from "./workspace-context.js";

export function workspaceTools(body, scope) {
  const root = body.querySelector("#view-guide");
  const help = guide(body);
  let quick;
  function show(key, id, step) {
    if (key === "runs") records(root, id, step, () => scope.history.replaceState(null, "", "#runs"));
    else if (["recipe", "preview", "local"].includes(key)) build(root, id === "own" ? null : id, quick);
    else if (key === "growth" && id === "self") forecast(root);
    else if (key === "report" && ["sessions", "agent"].includes(id)) inspect(root, id);
    else if (key === "report" || key === "analysis") traffic(root);
    else return false;
    return true;
  }
  return {
    site: {show, dataset, useSpec, board, forecast,launch},
    quickResult(tools, spec){
      const output=document.createElement("div");
      tools.append(output);
      const make=document.createElement("button");
      make.type="button";make.textContent="在网站构造并查看实际分布";
      const note=document.createElement("p");
      output.append(make,note);
      make.onclick=async()=>{
        make.disabled=true;
        note.textContent="正在核验请求…";
        try{
          const id=await configId(spec);
          const row=await prepare({config:id,recipe:spec,preview:true},output);
          if(!row||!output.isConnected)return;
          output.replaceChildren();mountResult(output,spec,id,null,row.profile);
        }catch(err){note.textContent=explain(err);make.disabled=false;}
      };
    },
    attach(studio, initial) {
      quick=initial;
      return activate({Studio: studio, studioSnapshot: scope.studioSnapshot});
    },
    trends(studio, snapshot) { mountTrends(body.querySelector("#view-growth"), studio, snapshot); },
    help,
  };
}
