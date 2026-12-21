import {expect,it} from "vitest";
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {summarizeTrend} from "./workload-trends.js";

const periods=JSON.parse(gunzipSync(readFileSync("workloads/assets/catalog.json.gz"))).evolution.frontier.periods;

it("summarizes the selected time span and its intermediate reversal from monthly measurements",()=>{
  const r={points:[90,30,80,40].map((value,i)=>({value,time:"2026-0"+(i+1)}))};
  const full=summarizeTrend("context",r,"p50",0,3);
  expect(full.heading).toContain("90");
  expect(full.detail).toContain("30");
  expect(full.detail).toContain("80");
  const revised=summarizeTrend("output",r,"p50",1,2);
  expect(revised.heading).toContain("30");
  expect(revised.heading).not.toContain("90");
  for(const end of [0,-1,4])expect(summarizeTrend("context",r,"p50",0,end)).toBeNull();
  r.points[2].endpoint_coverage_unverified=true;
  expect(summarizeTrend("context",r,"p50",0,3)).toBeNull();
  r.points[2]={value:null};
  expect(summarizeTrend("context",r,"p50",0,3)).toBeNull();
});

it("uses the chosen prefix width and denominator and never treats zero as missing",()=>{
  const calls=[];
  const sample=(bin,metric,n)=>{calls.push([bin,metric,n]);return {value:0,denominator:n}};
  const {groups,eligible,first}=periods.memory;
  for(const metric of ["first","eight","enough"]){
    calls.length=0;
    const x=summarizeTrend("memory",periods.memory,metric,1,2,sample);
    expect(calls).toEqual([1,2].map(i=>[(metric==="first"?first:groups)[i],metric,eligible[i]]));
    expect(x.heading).toContain("0%");
  }
});

it("does not extrapolate a single unmeasured period into two",()=>{
  for(const id of Object.keys(periods)){
    expect(summarizeTrend(id,periods[id],"p50",0,0)).toBeNull();
  }
});
