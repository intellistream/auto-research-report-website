import {workspace} from "./workspace-context.js";
import {timeline} from "./history.js";

export function records(root,id,step,finishTransfer){
  if(id==="compare"){
    root.innerHTML='<section class="portal-form notebook"><h1>比较详细报告</h1><div class="intake"></div></section>';
    workspace.Studio.experiment.intake(root.querySelector(".intake"));
    return;
  }
  const submit=id==="submit";
  root.innerHTML='<section class="portal-form notebook"><h1>'+(submit?"补交实验摘要":"实验记录")+'</h1><div class="record-host"></div></section>';
  timeline(root.querySelector(".record-host"),id==="receive"?step:null,submit,finishTransfer);
}
