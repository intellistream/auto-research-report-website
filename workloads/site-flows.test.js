import {readFileSync} from "node:fs";
import {expect,it} from "vitest";
import {allocate,parseIntent} from "./recipe.js";
import {readTrace} from "./traffic.js";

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
import {portURL} from "./bridge.js";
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
  expect(portURL("8765","runs")).toBe("http://127.0.0.1:8765/studio/#runs");
  expect(portURL("8765@remote","runs")).toBe("");
  expect(portURL("8765","https://example.com/")).toBe("");
});
