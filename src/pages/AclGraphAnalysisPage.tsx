import { ACLGRAPH_PROBLEMS } from "./aclgraph-problems";
import AclGraphAnalysis from "./AclGraphAnalysis";
import AclGraphLayout from "./AclGraphLayout";
import { renderAclGraphReading } from "./AclGraphReading";

export default function AclGraphAnalysisPage() {
  return <AclGraphLayout problems={ACLGRAPH_PROBLEMS}>
    <AclGraphAnalysis problems={ACLGRAPH_PROBLEMS} topic="aclgraph" paginateProblems renderProblemReading={renderAclGraphReading} heading="先看问题与已有方案，再看哪些判断需要验证" />
  </AclGraphLayout>;
}
