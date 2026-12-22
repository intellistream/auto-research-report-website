import {execFileSync} from "node:child_process";
import {expect,it} from "vitest";
import {validateSuggestion} from "./recipe.js";
import {checkSchedule,lastArrival} from "./arrival.js";
import {collector} from "./collection.js";
import {readTrace} from "./traffic.js";
import {textReplayBlocker} from "./local-profile.js";

it("keeps explicit limits even when the rest of the prompt needs AI",()=>{
  const validate=(response,raw="推荐数学题，4 RPS，输出不超过64")=>
    validateSuggestion(raw,"GSM8K 共12条，"+response,["GSM8K"]);
  expect(validate("每秒4条，输出上限64")).toMatchObject({rate_rps:4,max_new_tokens:64});
  expect(validate("每秒4条，输出上限32").max_new_tokens).toBe(32);
  expect(()=>validate("每秒4条，输出上限32","输出上限设为64，4 RPS")).toThrow();
  expect(()=>validate("每秒4条，输出上限0")).toThrow();
  expect(()=>validate("每秒1条，输出上限64")).toThrow();
  expect(()=>validate("每秒4条，输出上限256")).toThrow();
  expect(()=>validate("每秒4条，输出上限64，输入上限0")).toThrow();
  expect(()=>validate("每秒4条，输出上限64","4条/秒，输入不超过256")).toThrow();
  expect(()=>validate("每秒4条，输出上限64","4 RPS 20条")).toThrow();
});

it("uses the executor clock for shared, independent and replay arrivals",()=>{
  const s={timing:"uniform",rate_rps:0.001,count:605,seed:42};
  expect(lastArrival(s)).toBe(604000000);
  expect(lastArrival({...s,count:606})).toBe(605000000);
  expect(lastArrival({...s,timing:"burst"})).toBe(601000000);
  // Python random.Random(seed).expovariate(0.001), 604 intervals.
  expect(lastArrival({...s,timing:"poisson",seed:2147483647})).toBe(586393208);
  expect(lastArrival({...s,timing:"poisson"})).toBeGreaterThan(604800000);
  const plan=(offset_ms)=>checkSchedule({...s,mix:{options:{a:{offset_ms}}}},[["a",605],["b",1]]);
  expect(()=>plan(800000)).not.toThrow();
  expect(()=>plan(800001)).toThrow(/七天/);
  expect(()=>checkSchedule(s,[["a",605],["b",1]])).toThrow(/七天/);
  expect(()=>checkSchedule(s,[],[[604800001,0,11]])).toThrow(/七天/);
});

const capture=(fields,rows)=>readTrace(JSON.stringify({version:2,fields,rows,scope:"all",skipped:0})).data;
it("excludes partial media, failures and retries from independent text fitting",()=>{
  for(const [field,value] of Object.entries({width:400,height:300,sample_hz:8000,finish:3,
      status:1,admission:2,tool_failed:1,attempt:1,logical:1})){
    const rows=capture(["arrival_ms","input_tokens",field],[[0,10,value],[1,20,value]]);
    expect(textReplayBlocker(rows),field).toBeTruthy();
  }
  expect(textReplayBlocker(capture(["logical","status","width","attempt"],[[1,0,0,0],[2,0,null,0]]))).toBe("");
});

it("reads a full collector file with disjoint parent and call IDs without widening other limits",()=>{
  const fields=["call","parent","input_tokens"];
  const program=collector(fields,"all")+'\n'+[
    'assert not record(dict(call="discard",input_tokens=-1))',
    'for i in range(10000): assert record(dict(call=i*2,parent=i*2+1,input_tokens=1))',
    'print(json.dumps(_rows))'
  ].join('\n');
  const rows=JSON.parse(execFileSync("python3",["-I","-"],{input:program,encoding:"utf8"}));
  expect(capture(fields,rows.slice(0,5001)).at(-1).parent).toBe(10002);
  expect(capture(fields,rows).at(-1).parent).toBe(20000);
  expect(()=>capture(["call"],[[20001]])).toThrow();
  expect(()=>capture(["session"],[[10001]])).toThrow();
  expect(()=>capture(fields,[...rows,rows[0]])).toThrow();
});
