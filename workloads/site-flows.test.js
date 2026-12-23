import {readFileSync} from "node:fs";
import {expect,it} from "vitest";
import {allocate,parseIntent} from "./recipe.js";
import {readTrace} from "./traffic.js";
import {checkRecord} from "./history.js";

it("rejects invented successes, private fields and ambiguous receipts",()=>{
  const sha="0".repeat(64),id="1".repeat(32);
  const r={version:2,submitted:4,finished:4,study:id,run:id,config:sha,plan:sha,inputs:sha,environment:sha,conditions:sha,result:sha,
    arm:"off",mod:"baseline",group:null,planned:4,success:2,correct:2,ttft_ms:1,tpot_ms:null,tail_ms:2,output_tokens:2,elapsed_ns:2000000};
  expect(checkRecord(r)).toEqual(r);
  const {submitted,finished,...legacy}=r;
  expect(()=>checkRecord({...legacy,version:1})).toThrow();
  expect(checkRecord({...legacy,version:1,success:4,output_tokens:4}).finished).toEqual(finished);
  expect(checkRecord({...r,group:"baseline.requests.jsonl"}).submitted).toEqual(submitted);
  for(const patch of [{finished:3},{submitted:3},{elapsed_ns:0},{elapsed_ns:1},{ttft_ms:3},{tpot_ms:1},{correct:4},{success:5},{prompt:"unsafe"},{ttft_ms:null},{arm:"on"},{study:null}]){
    expect(()=>checkRecord({...r,...patch})).toThrow();
  }
});

it("keeps the experimental notebook and the actual public recorder in the release",()=>{
  expect(readFileSync("workloads/index.html","utf8")).toContain('data-view="runs">实验记录');
  expect(readFileSync("workloads/assets/capture_trace.py","utf8")).toContain("class GatewayTrace:");
});

const ids=["GSM8K","LONGBENCH","LOCOMO","DOCVQA","CHARTQA"];
it("preserves counts and timing in the editable recipe and refuses unsupported clauses",()=>{
  const spec=parseIntent("GSM8K 占60%，LongBench 占40%，共20条，每秒4条，突发，输出上限256",ids);
  expect(allocate(spec)).toEqual([["GSM8K",12],["LONGBENCH",8]]);
  expect(spec).toMatchObject({timing:"burst",rate_rps:4,max_new_tokens:256});
  const revised=parseIntent("改成10条，输入长度 512 到 2048 token",ids,spec);
  expect(allocate(revised)).toEqual([["GSM8K",6],["LONGBENCH",4]]);
  expect(revised.filters).toEqual({min_input_tokens:512,max_input_tokens:2048});
  expect(()=>parseIntent("GSM8K 和未知来源各 5 条",ids)).toThrow();
  expect(()=>allocate(parseIntent("GSM8K 60%，LongBench 50%，共20条",ids))).toThrow();
  expect(allocate(parseIntent("DocVQA 和 ChartQA 各4条",ids))).toEqual([["DOCVQA",4],["CHARTQA",4]]);
  expect(parseIntent("LoCoMo 8条，共享前缀32 token，共享4对",ids).mix.sharing.pairs).toBe(4);
});

it("accepts recorder output and CSV, rejects personal and raw content fields",()=>{
  const rows=[{request_id:"1".repeat(32),arrival_ms:0,status:"completed",input_tokens:50,output_tokens:20,prefix_group:"g1"},
              {request_id:"2".repeat(32),arrival_ms:100,status:"failed"}];
  expect(readTrace(rows.map(r=>JSON.stringify(r)).join("\n")).data).toEqual(rows);
  expect(readTrace("arrival_ms,input_tokens\n10,128").data[0].input_tokens).toBe(128);
  expect(()=>readTrace('{"arrival_ms":10,"input_tokens":128,"prompt":"reject"}')).toThrow();
  expect(()=>readTrace('{"arrival_ms":10,"input_tokens":128,"user_id":"reject"}')).toThrow();
  expect(()=>readTrace("arrival_ms,input_tokens\n10,-128")).toThrow();
  expect(()=>readTrace(JSON.stringify([rows[0],rows[0]]))).toThrow();
});

import {gunzipSync} from "node:zlib";
import {imageSlots,validateRows} from "./materials.js";
import {agent,sessions} from "./analysis.js";
import {rolling} from "./growth.js";
import examples from "./examples.json";

it("ships the public scope consistently in the catalog, screening, evidence and charts",()=>{
  const data=JSON.parse(gunzipSync(readFileSync("workloads/assets/catalog.json.gz")));
  const ids=data.sources.map(r=>r.id).sort();
  expect(ids.length).toBe(110);
  expect(data.sources.every(r=>r.scope==="public")).toBe(true);
  expect([...data.source_screen.roster].sort()).toEqual(ids);
  for(const bySource of Object.values(data.source_screen.rows))expect(Object.keys(bySource).sort()).toEqual(ids);
  const app=readFileSync("workloads/assets/app.js","utf8");
  const dataSection=app.split("Studio.datasetData=")[1].split(";\n")[0];
  expect(Object.keys(JSON.parse(dataSection).items).sort()).toEqual(ids);
  expect(Object.keys(data.service_studies.router.datasets)).toEqual(["longbench-v2"]);
  expect(Object.hasOwn(data.service_studies.router,"replay")).toBe(false);
});

it("keeps session order and excludes answer columns",()=>{
  const rows=[{id:"a",source_id:"test",session_id:"s",turn:0,prompt:"one",arrival_ms:10},
              {id:"b",source_id:"test",session_id:"s",turn:1,prompt:"two",parent_id:"a",arrival_ms:17}];
  expect(validateRows(JSON.stringify(rows),true,true).sessions).toBe(1);
  expect(()=>validateRows(JSON.stringify([...rows].reverse()),true,true)).toThrow();
  expect(()=>validateRows(JSON.stringify({...rows[0],answer:42}),true,true)).toThrow();
  expect(imageSlots(100,20,false).spread.length).toBe(20);
  expect(()=>imageSlots(100,41,false)).toThrow();
});

it("separates overlapping tools, missing periods and observed spans",()=>{
  expect(agent(examples.agent,50)).toEqual([[1,4,140,100,260,215]]);
  expect(sessions(examples.sessions)[0]).toEqual([1,"完整",2,1,245,250]);
  const data=Array.from({length:18},(_,i)=>100+i*12);
  expect(rolling(data,3,1).forecast).toBe(316);
  data[17]=null;
  expect(rolling(data,3,1).forecast).toBe(null);
  expect(rolling(Array(20).fill(100),3,1).forecast).toBe(null);
});

import {installPlan,installer} from "./install.js";
import {createHash} from "node:crypto";
it("launches a pinned read-only MCP with matching editor and terminal options",()=>{
  const vs=installPlan("vscode");
  const cfg=JSON.parse(decodeURIComponent(vs.link.split("?")[1]));
  expect(cfg.name).toBe("workload-public");
  expect(cfg.args).toEqual(vs.cfg.args);
  expect(cfg.command).toBe("uv");
  const cursor=new URL(installPlan("cursor").link);
  const decoded=JSON.parse(Buffer.from(cursor.searchParams.get("config"),"base64").toString("utf8"));
  expect(decoded).toEqual(vs.cfg);
  expect(/^https:\/\/raw\.githubusercontent\.com\/intellistream\/auto-research-report-website\/[a-f0-9]{40}\/workloads\/workload_mcp\.py$/.test(cfg.args.at(-1))).toBe(true);
  for(const client of ["codex","gemini","claude"]){
    expect(installer(client,true)).toContain(installPlan(client).cli);
    expect(installer(client,false)).toContain(installPlan(client).cli);
  }
  expect(()=>installPlan("codex","local","x;echo invalid")).toThrow();
  expect(installPlan("codex","full","/opt/studio/python").cfg.args).toEqual(["-I","-m","llm_serving_workloads.studio.mcp_server"]);
  const raw=readFileSync("workloads/workload_mcp.py");
  const digest=createHash("sha256").update(raw).digest("hex");
  expect(readFileSync("workloads/install.js","utf8")).toContain(digest);
  const embedded=JSON.parse(gunzipSync(Buffer.from(raw.toString().match(/^BLOB = b'(.+)'$/m)[1],"base64")));
  expect(embedded.source.length).toBe(110);
  expect(embedded.workload.length).toBe(1397);
  expect(embedded.source.map(r=>r.id).sort()).toEqual(JSON.parse(gunzipSync(readFileSync("workloads/assets/catalog.json.gz"))).sources.map(s=>s.id).sort());
});

import {validateProfile,suggestMix} from "./local-profile.js";

it("keeps single-source edits and rejects contradictory prefix and exact output",()=>{
  const prior=parseIntent("GSM8K 20条，输入至少300，输出最多90",ids);
  expect(parseIntent("GSM8K 每秒2条",ids,prior)).toMatchObject({count:20,filters:{min_input_tokens:300},max_new_tokens:90,rate_rps:2});
  expect(()=>parseIntent("共享前缀32 token，共享前缀64 token，共享4对",ids)).toThrow();
  expect(()=>parseIntent("输出长度为512 token",ids)).toThrow();
  expect(parseIntent("输出最多512 token",ids).max_new_tokens).toBe(512);
});
it("conserves sample counts across length bands and rejects foreign profiles",()=>{
  const rows=[100,100,2000,5000].map(input_tokens=>({input_tokens}));
  const m=suggestMix(rows,{A:{hist:[[100,2]]},B:{hist:[[2100,3]]},C:{hist:[[5000,4]]}});
  expect(allocate(m.spec)).toEqual([["A",2],["B",1],["C",1]]);
  expect(suggestMix([{input_tokens:1,prefix_group:"g1"}],{})).toBe(null);
  const p={schema:"studio-local-profile/1",config_id:"b".repeat(64),manifest_sha256:"a".repeat(64),count:2,lengths:{A:[[110,2]]},runtime:"not_executed",peaks:[{width_ms:1000,requests:1}]};
  expect(validateProfile(p,p.config_id,[["A",2]]).rows.length).toBe(1);
  expect(()=>validateProfile(p,"c".repeat(64),[["A",2]])).toThrow();
  expect(()=>validateProfile(p,p.config_id,[["A",3]])).toThrow();
});

import {alignment,inherit} from "./local-profile.js";
it("assigns scarce pools jointly and keeps time and length paired",()=>{
  const rows=[{arrival_ms:1000,input_tokens:610},{arrival_ms:100,input_tokens:100}];
  const fit=suggestMix(rows,{A:{hist:[[100,1],[610,1]]},B:{hist:[[120,1]]}});
  expect(fit.spec.pool).toBe("B+A");
  expect(alignment(rows,fit.selected)).toEqual([[0,0,100],[900,1,610]]);
  expect(suggestMix([{input_tokens:30,status:"timeout"}],{})).toBe(null);
});
it("requires an observed witness to inherit a specific recommendation",()=>{
  const mods=["prefix","compression","mixed"].map(match_rule=>({id:match_rule,match_rule,role:"optimization",evidence:{visibility:"public"}}));
  const refs=[{source:"A",ids:["prefix","compression"]},{source:"B",ids:["mixed","compression"]}];
  const rows=[{key:"A",length:10,count:1},{key:"B",length:5000,count:2}];
  const result=inherit(rows,refs,mods,{mixed_pairs_1s:0,repeated_first32:0});
  expect(result.passed.map(x=>x.m.id)).toEqual(["compression"]);
  expect(result.passed[0].related).toEqual(["B"]);
  expect(inherit(rows,refs,mods,{mixed_pairs_1s:2,repeated_first32:1}).passed.length).toBe(3);
  expect(inherit(rows,refs.map(r=>({...r,cross:true})),mods,{mixed_pairs_1s:2,repeated_first32:1}).passed.length).toBe(1);
});

import {median} from "./traffic.js";
import {validateSuggestion} from "./recipe.js";

it("rejects changes to explicitly requested rates, sources, proportions and length bounds",()=>{
  const req="GSM8K 60%，LongBench 40%，共20条，每秒4条，突发，输出上限256";
  expect(validateSuggestion(req,req,ids).count).toBe(20);
  for(const v of [req.replace("20条","19条"),req.replace("4条","6条"),req.replace("60%","50%").replace("40%","50%"),req.replace("GSM8K","LOCOMO")])expect(()=>validateSuggestion(req,v,ids)).toThrow();
  expect(()=>validateSuggestion("输入至少4096",req,ids)).toThrow();
});
it("accepts bounded measurements but never raw fields",()=>{
  const row=[0,120,12,0,...Array(12).fill(null)];
  const capture={layer:0,rows:[row]};
  expect(readTrace(JSON.stringify(capture)).data[0].input_tokens).toBe(120);
  expect(()=>readTrace(JSON.stringify({...capture,account:"abc"}))).toThrow();
  expect(()=>readTrace(JSON.stringify({...capture,layer:2}))).toThrow();
  expect(median([100,200,400,100])).toBe(150);
});

import {catalog,collector} from "./collection.js";
import {analyzeSelected} from "./observations.js";
it("accepts a single measurement, while keeping time and missing values unknown",()=>{
  const one=readTrace('output_tokens\n23\n45');
  expect(one.data).toEqual([{output_tokens:23},{output_tokens:45}]);
  const selected={version:2,scope:"sample",fields:["input_tokens","session","tool_ms"],skipped:1,rows:[[125,1,0],[300,1,null]]};
  const decoded=readTrace(JSON.stringify(selected));
  expect(decoded.data[1]).toEqual({input_tokens:300,session:1});
  expect(analyzeSelected(decoded)).toContain("1 / 2");
  expect(()=>readTrace(JSON.stringify({...selected,fields:["input_tokens","session","session"]}))).toThrow();
  expect(()=>readTrace(JSON.stringify({...selected,fields:["input_tokens","user_id","tool_ms"]}))).toThrow();
  expect(()=>readTrace(JSON.stringify({...selected,rows:[[125,1,-1]]}))).toThrow();
});
it("keeps the collector restricted to the selected business fields",()=>{
  expect(collector(["image_count","turn"],"all")).toContain('SELECTED = {"image_count":"count","turn":"count"}');
  expect([...catalog.keys()].includes("batch_size")).toBe(false);
  expect(()=>collector(["queue_ms"],"all")).toThrow();
  expect(()=>collector([],"all")).toThrow();
});

it("keeps first-token observations distinct from completed generations",()=>{
  const h="a".repeat(64),id="2".repeat(32);
  const r={version:3,diagnostic:"prefill-1",at_limit:1,input_tokens:65,submitted:3,finished:3,study:id,run:id,
    config:h,plan:h,inputs:h,environment:h,conditions:h,result:h,arm:"off",mod:"baseline",group:null,planned:3,
    success:2,correct:null,ttft_ms:3,tpot_ms:null,tail_ms:4,output_tokens:2,elapsed_ns:5000000,goal:"ttft:30"};
  expect(checkRecord(r)).toEqual(r);
  for(const patch of [{version:2},{at_limit:3},{diagnostic:null},{correct:0},{goal:"correct:100"},{input_tokens:1},{tpot_ms:0},{output_tokens:3}]){
    expect(()=>checkRecord({...r,...patch})).toThrow();
  }
});

it("binds explicit ratio shorthand to source order before considering AI",()=>{
  const text="GSM8K 和 LongBench 按 60:40 混合，共20条请求，每秒4条，突发，输出上限256";
  expect(allocate(parseIntent(text,ids))).toEqual([["GSM8K",12],["LONGBENCH",8]]);
  expect(allocate(parseIntent("GSM8K、LongBench 和 LoCoMo 按 1：2：1 混合，共8条",ids)))
    .toEqual([["GSM8K",2],["LONGBENCH",4],["LOCOMO",2]]);
  expect(()=>validateSuggestion(text,text.replace("60:40","40:60"),ids)).toThrow();
  for(const ratio of ["1:2:3","0:1","-1:2","1:2","1:1 按 2:3"]){
    expect(()=>parseIntent(text.replace("60:40",ratio),ids)).toThrow();
  }
});
