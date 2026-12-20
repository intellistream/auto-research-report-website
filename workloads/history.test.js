// @vitest-environment node
import assert from "node:assert/strict";
import {JSDOM} from "jsdom";
import {it} from "vitest";
import {timeline} from "./history.js";

it("never mixes drafts, local files or withdrawn receipts into server history", async () => {
  const {window} = new JSDOM("<main></main>", {url:"https://workbench.sage.org.ai/workloads/index.html#runs"});
  const sha="a".repeat(64), id="b".repeat(32);
  const receipt={version:2,study:id,run:id,config:sha,plan:sha,inputs:sha,environment:sha,conditions:sha,result:sha,
    arm:"off",mod:"baseline",group:null,planned:3,submitted:3,finished:3,success:2,correct:null,
    ttft_ms:1,tpot_ms:null,tail_ms:2,output_tokens:2,elapsed_ns:2000000};
  const store=window.localStorage, key="workload.experiment.timeline.2:";
  store.setItem(key+"p-"+id,JSON.stringify({plan:{study:id,steps:[{mod:"baseline"}]}}));
  store.setItem(key+"r-"+id,JSON.stringify({record:receipt}));
  window.Studio={instanceFinder:{entries:[]}};
  const root=window.document.querySelector("main");
  let items=[], writes=0;
  const fetch=async (url,init)=>{
    if(init.method!=="GET")writes++;
    return {ok:true,json:async()=>url==="/api/session"?{member:{user_id:"member"}}:{items,before:null,reviewer:false}};
  };
  const globals={window,document:window.document,location:window.location,localStorage:store,fetch};
  const backup=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const count=()=>root.querySelectorAll(".run-card").length;
  try{
    for(const [name,value] of Object.entries(globals))Object.defineProperty(globalThis,name,{configurable:true,value});
    timeline(root);
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(count(),0);
    const refresh=root.querySelector(".refresh");
    items=[{receipt,sequence:1,mine:true,saved_ms:1}];
    await refresh.onclick();
    assert.equal(count(),1);
    await refresh.onclick();
    assert.equal(count(),1);
    items=[];
    await refresh.onclick();
    assert.equal(count(),0);
    assert.equal(writes,0);
    assert.equal(store.length,2);
  }finally{
    for(const [name,old] of backup) {
      if(old)Object.defineProperty(globalThis,name,old);
      else delete globalThis[name];
    }
    window.close();
  }
});
