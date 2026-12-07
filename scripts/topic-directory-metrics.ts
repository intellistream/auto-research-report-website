import { getAclGraphAnalysisStats } from "../src/pages/aclgraph-analysis";
import { formatRepositoryLabel, getAclGraphAnalysisStats as getStats, getAclGraphRepositoryCounts, loadProblems } from "../src/pages/topic-analysis-model";
import { DISTRIBUTED_PARALLEL_PROBLEMS } from "../src/pages/distributed-parallel";
import { INFERENCE_DIAGNOSIS_PROBLEMS } from "../src/pages/inference-diagnosis";
import { kvQuantizationProblems } from "../src/pages/kv-quantization-data";
import { pdProblems } from "../src/pages/pd-disaggregation-data";
import { PIPELINE_TITLE, PIPELINE_DESCRIPTION, PIPELINE_PATH, pipelineSections, pipelineStats } from "../src/pages/pipeline-reordering";
import { specDecProblems } from "../src/pages/specdec-analysis";
import { specDecEvidence } from "../src/pages/specdec-evidence";
import slo from "../topics/slo-inference-execution/problems.json";

export const topicDirectoryMetrics = {
  aclgraph: getAclGraphAnalysisStats(),
  distributed: getStats(DISTRIBUTED_PARALLEL_PROBLEMS),
  distributedRepositories: Object.fromEntries(
    Object.entries(getAclGraphRepositoryCounts(DISTRIBUTED_PARALLEL_PROBLEMS)).map(([repository, count]) => [
      repository === "vllm-project/vllm" ? "vllm" : repository === "vllm-project/vllm-ascend" ? "vllm-ascend" : formatRepositoryLabel(repository), count,
    ]),
  ),
  diagnosis: getStats(INFERENCE_DIAGNOSIS_PROBLEMS),
  slo: getStats(loadProblems([slo])),
  kv: getStats(kvQuantizationProblems),
  pd: getStats(pdProblems),
  speculative: {
    problems: specDecProblems.length,
    papers: Object.values(specDecEvidence).filter((card) => card.kind === "paper").length,
    prs: Object.values(specDecEvidence).filter((card) => card.kind === "pr").length,
  },
  pipeline: { title: PIPELINE_TITLE, description: PIPELINE_DESCRIPTION, path: PIPELINE_PATH, sections: pipelineSections, ...pipelineStats },
};
