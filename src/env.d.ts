/// <reference types="vite/client" />


declare module "virtual:group-research-validator" {
  const validate: (data: unknown) => boolean;
  export default validate;
}

declare module "virtual:aclgraph-summary" {
  const summary: { problems: number; papers: number; prs: number };
  export default summary;
}

declare module "virtual:topic-directory-metrics" {
  const metrics: typeof import("../scripts/topic-directory-metrics").topicDirectoryMetrics;
  export default metrics;
}
