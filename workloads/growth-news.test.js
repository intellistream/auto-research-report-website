import {describe,it,expect} from "vitest";
import {editions,extractReport,readNews} from "./growth-news.js";

const date="2026-12-20", previous="2026-12-19", hash="a".repeat(64);
const directory=(version=hash,day=date)=>({current:version,versions:[{sha256:version,path:day+"/"+version+"/report.json"}]});
const catalog=days=>({schemaVersion:1,days});
const pr={kind:"entry",title:"优化视觉编码",number:"V1",workId:"github:vllm-project/vllm#123"};
const paper={kind:"entry",title:"多轮工具调用的等待时间",number:"P1",workId:"paper:2612.12345v2"};
const report=(day,sha256,blocks=[pr,paper])=>({schemaVersion:1,day,sha256,publicationStatus:"reviewed",sections:[{blocks}]});

describe("workload evolution bulletin",()=>{
  it("pins paths to the current version and ignores malformed and untrusted paths",()=>{
    const bad=directory();bad.versions[0].path="https://elsewhere.invalid/day";
    const days=editions(catalog({[date]:bad,"2026-02-31":bad,[previous]:directory(hash,previous)}));
    expect(days).toHaveLength(2);
    expect(days[0].path).toBeUndefined();
    expect(days[1].path).toBe(previous+"/"+hash+"/report.json");
    expect(()=>editions({days:{}})).toThrow();
  });
  it("keeps approved entries only and distinguishes operator branches from agent calls",()=>{
    const blocks=[pr,paper,{...pr,needsReview:true},{...pr,titlePending:true},
      {...pr,provisionalLocation:true},{...pr,sourceReview:{status:"unverified"}},
      {...pr,workId:"javascript:alert(1)"},{...pr,title:"算子内部并行分支减少拷贝"},
      {...pr,title:"降低吞吐波动"},{...pr,title:"长输入遇到前缀缓存"}];
    const doc=report(date,hash,blocks),edition={day:date,version:hash};
    const rows=extractReport(doc,edition);
    expect(rows.map(r=>r.topics)).toEqual([["media"],["agent"],["memory","context"]]);
    expect(rows[1].url).toBe("https://arxiv.org/abs/2612.12345v2");
    expect(extractReport({...doc,publicationStatus:"preview"},edition)).toBeNull();
    expect(()=>extractReport({...doc,day:previous},edition)).toThrow();
  });
  it("reads only seven editions and reuses unchanged report objects",async()=>{
    const days={};
    for(let n=1;n<=9;n++){
      const day="2026-12-0"+n;
      days[day]=directory(hash,day);
    }
    const calls=[];
    const get=async path=>{calls.push(path);return path==="catalog.json"?catalog(days):report(path.slice(0,10),hash)};
    const first=await readNews(get);
    expect(first.published).toHaveLength(7);
    expect(first.rows).toHaveLength(2);
    expect(first.rows[0].day).toBe("2026-12-09");
    await readNews(get,first.cache);
    expect(calls).toHaveLength(9);
  });
  it("replaces same-day revisions, drops retracted entries and flags partial reads",async()=>{
    const tables={[previous]:directory(hash,previous),[date]:directory()};
    const first=await readNews(async path=>path==="catalog.json"?catalog(tables):report(path.slice(0,10),hash,[pr]));
    const next="b".repeat(64);
    tables[date]=directory(next);
    tables[previous]=directory(next,previous);
    const revised=await readNews(async path=>{
      if(path==="catalog.json")return catalog(tables);
      if(path.startsWith(previous))throw Error("offline");
      return report(date,next,[paper]);
    },first.cache);
    expect(revised.failed).toEqual([previous]);
    expect(revised.rows.map(r=>r.number)).toEqual(["P1"]);
    expect(revised.rows[0].version).toBe(next);
    const removed=await readNews(async path=>path==="catalog.json"?catalog({[date]:directory()}):report(date,hash,[]),revised.cache);
    expect(removed.rows).toEqual([]);
  });
});
