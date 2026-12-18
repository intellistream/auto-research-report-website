import { Link } from "react-router-dom";
import { Badge, External } from "./components";
import { groupHref, kindLabels, searchMods } from "./selectors";
import { inferenceStageNames } from "./stages";
import { swarmEvolve } from "./swarmevolve";

const repo = "https://github.com/vLLM-HUST/vllm-hust-swarmevolve";
const evidence = repo + "/tree/47f30b5f4d8a7c39fe84365d31557ebb016ca300/test-evidence/r11-convex14-sr";
const archive = repo + "/releases/tag/archive/pr-19-history";

export function matchesSwarmEvolve(query: URLSearchParams) {
  const stage = query.get("stage");
  const kind = query.get("kind");
  const team = query.get("team");
  const words = (query.get("search") ?? "").trim().split(/\s+/);
  return (!team || team === "ours") && !query.get("category") && !query.get("registryStatus") && !query.get("comparison")
    && (!stage || swarmEvolve.stageIds.includes(stage)) && (!kind || kind === "runtime_mod")
    && words.every(word => searchMods([swarmEvolve], word).length > 0);
}

export function SwarmEvolveCard({ query }: { query: URLSearchParams }) {
  return <aside className="gm-card gm-panel" aria-label="组内提交">
    <div className="gm-card-top"><Badge>{kindLabels.runtime_mod}</Badge><Badge>{swarmEvolve.eligibilityLabel}</Badge></div>
    <h2><Link to={groupHref(swarmEvolve.componentId, query)}>{swarmEvolve.displayName}</Link></h2>
    <p className="gm-card-summary">{swarmEvolve.problemSummary}</p>
    <p className="gm-card-meta">官网归类为{inferenceStageNames.decode}（Decode） · 未计入本页固定目录统计</p>
  </aside>;
}

export function SwarmEvolveProfile({ back }: { back: string }) {
  return <div className="gm-page gm-profile">
    <header className="gm-hero"><div>
      <span className="gm-eyebrow">{swarmEvolve.eligibilityLabel} · {kindLabels.runtime_mod} · 官网归类为{inferenceStageNames.decode}（Decode）</span>
      <h1>{swarmEvolve.displayName}</h1>
      <p>{swarmEvolve.problemSummary}</p>
    </div></header>
    <Link className="gm-back" to={back}>返回 MOD 目录与筛选</Link>
    <section className="gm-panel"><h2>多条思路怎样变成一份程序</h2>
      <p>从已有程序和评分出发，论文配置让十个群各探索 45 条分支。每条分支把模型上一步的隐藏向量用作下一步输入，连续推进 40 步。每群按差异保留 30 条，把它们的注意力缓存交给模型，生成一份可执行的程序。评分器运行程序并把结果写回档案，供下一轮挑选。</p>
      <External href="https://arxiv.org/html/2611.08483v1">SwarmEvolve 论文与算法</External>
    </section>
    <section className="gm-panel"><h2>为什么归入「循环生成」（Decode）</h2>
      <p>八个环节按 MOD 改动发生的位置划分。普通 Decode 每步选出一个 token 作为下一步的输入。这个 MOD 在分支探索时改用隐藏向量推进下一步，随后用入选分支的状态继续生成程序。选择父程序、运行评分器和管理多轮搜索属于外围流程。</p>
      <h3>接入 vLLM-HUST 后改了什么</h3>
      <p>通过 Manager 启用独立程序搜索入口。分支推进时把隐藏状态留在 NPU，筛选后只交接入选分支的缓存，并对 GDN 递归状态按连续位置成块回放。当前交付工件为 R11 SDK 2026.11.26.11 上的 dev12+speed2，实测配置在双 Ascend 910B2 上使用 TP2，仅开启父代准备优化（Parent Prep）。</p>
      <div className="gm-actions"><External href="https://vllm-hust.sage.org.ai/plugins.html#swarmevolve">官网 MOD 与接入说明</External>
        <External href="https://vllm-hust.sage.org.ai/bonus.html#swarmevolve">Bonus 样例与性能</External>
        <External href={repo + "/pull/20"}>R11 SDK 接入和交付配置</External><External href={repo + "/pull/21"}>程序自进化验收</External></div>
    </section>
    <section className="gm-panel"><h2>程序自进化实测</h2>
      <p>三项任务共 15 组配对，G4 相比朴素直写取得 12 胜 3 平。双方每次各搜索 1 小时，比较预算内的最佳程序得分。<External href="https://github.com/vLLM-HUST/llm-workloads-and-benchmarks/blob/f5d0a94ac8faf70c332915666a3c8e3c9cd610b8/reports/swarmevolve-r11-20261210/README.md">公开报告与逐组得分</External></p>
      <p><strong>当前交付版本。</strong>在第二自相关和 Helmholtz 两题的六组固定预算对照中，G4 对朴素程序搜索六对全胜，两题平均得分分别提高 3.08% 和 71.16%。六次 G4 运行均核实了跨轮反馈，已经执行、评分并入档的程序被下一轮实际选作父程序。</p>
      <p><strong>较早版本的凸 14 点基准。</strong>R11 dev12 与朴素程序搜索各用 3,600 秒，比较预算内入档的最高分。九对结果为 6 胜 3 平，均分 0.640254 对 0.591469。</p>
      <p><strong>普通问答。</strong>MMLU-Pro Quick 200 中，原生直答与 SwarmEvolve 分别答对 148 和 120 题，请求窗口分别为 510.15 和 5,955.75 秒。后续用 56 道新题筛选三种轻量配置，均比原生直答更慢且答对题数更少，无配置晋级。普通问答继续使用原生 R11 直答。</p>
      <div className="gm-actions"><External href={evidence}>逐轮记录、校验清单与复算</External><External href={archive}>团队实验原包</External></div>
      <p className="gm-muted">项目实现与实验回执需有相应仓库的读取权限。</p>
    </section>
  </div>;
}
