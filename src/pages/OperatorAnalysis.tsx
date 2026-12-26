import material from "../../topics/operator-optimization/problems.json";
import AclGraphAnalysis from "./AclGraphAnalysis";
import { loadProblems } from "./aclgraph-analysis";
import { fusionReport, matmulReport } from "./operator-reports";
import OperatorLayout from "./OperatorLayout";
import type { Topic } from "./TopicPages";

const problems = loadProblems([material]);
const experimentReports: Record<string, string> = {
  "output-initialization": matmulReport,
  "linear-swiglu": fusionReport,
  "shape-dispatch": fusionReport,
};

export default function OperatorAnalysis({ topic }: { topic: Topic }) {
  return (
    <OperatorLayout topic={topic} analysis>
      <AclGraphAnalysis problems={problems} generalTopic testId="operator-analysis"
        copy={{
          eyebrow: "", title: "从矩阵乘到注意力，哪些数据搬运能省？",
          scope: "从 OPset 的清零消除与门控融合出发，结合 Hydragen 和 FlashAttention，分析输出覆盖、内核选择、跨请求复用与分块融合的条件。",
          background: "背景与场景", progress: "现有工作与进展", opportunity: "研究机会", showStepTags: false,
        }}
        problemLabels={{ count: "个问题", papers: "相关论文" }}
        renderProgressLinks={problem => experimentReports[problem.id] && (
          <a href={experimentReports[problem.id]}>核对 OPset 实验记录</a>
        )}
      />
    </OperatorLayout>
  );
}
