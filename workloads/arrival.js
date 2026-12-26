// Match recipes._times and pool_arrivals.schedule, including Python's integer
// seed initialization and 53-bit draws. The form accepts a single 31-bit seed.
const week = 604800000;
function randomSource(seed) {
  const state = new Uint32Array(624);
  state[0] = 19650218;
  const mix = x => x ^ (x >>> 30);
  for (let i=1;i<624;i++) state[i] = Math.imul(mix(state[i-1]),1812433253)+i;
  let i=1;
  for (const [rounds,multiplier] of [[624,1664525],[623,1566083941]]) {
    for (let k=0;k<rounds;k++) {
      state[i]=(state[i]^Math.imul(mix(state[i-1]),multiplier))+(rounds===624?seed:-i);
      if (++i===624) { state[0]=state[623]; i=1; }
    }
  }
  state[0]=0x80000000;
  let cursor=624;
  function word() {
    if (cursor===624) {
      for (let j=0;j<624;j++) {
        const x=(state[j]&0x80000000)|(state[(j+1)%624]&0x7fffffff);
        state[j]=state[(j+397)%624]^(x>>>1)^(x&1?0x9908b0df:0);
      }
      cursor=0;
    }
    let y=state[cursor++];
    y ^= y>>>11;
    y ^= (y<<7)&0x9d2c5680;
    y ^= (y<<15)&0xefc60000;
    return (y^(y>>>18))>>>0;
  }
  return () => ((word()>>>5)*67108864+(word()>>>6))/9007199254740992;
}

export function lastArrival({count,rate_rps:rate,timing,seed,offset_ms=0}) {
  if (!Number.isInteger(count) || count<1 || count>5000 || !(rate>0)) return Infinity;
  const i=count-1;
  let ms;
  if (timing==="poisson") {
    const draw=randomSource(seed);
    ms=0;
    for (let j=0;j<i;j++) ms+=-Math.log(1-draw())/rate*1000;
    if (ms>week) return ms+offset_ms;
  } else if (timing==="burst") {
    ms=Math.floor(i/10)*10000/rate+(i%10)*250/rate;
  } else ms=i*1000/rate;
  const floor=Math.floor(ms);
  return offset_ms+(ms-floor===0.5 && floor%2===0 ? floor : Math.round(ms));
}

export function checkSchedule(spec, counts, timeline) {
  const check = (ms,label) => {
    if (!Number.isFinite(ms)||ms<0||ms>week) throw Error(label+"的到达时间超过七天，请提高速率、减少请求数或缩短开始时间。");
  };
  if (timeline) {
    for (const [ms] of timeline) check(ms,"原始请求");
    return;
  }
  let shared=0;
  for (const [key,count] of counts) {
    const opt=spec.mix?.options?.[key]||{};
    if (["timing","rate_rps","offset_ms"].some(k=>Object.hasOwn(opt,k))) {
      check(lastArrival({...spec,...opt,count}),key+" 最后一条请求");
    } else shared+=count;
  }
  if (shared) check(lastArrival({...spec,count:shared}),"最后一条请求");
}
