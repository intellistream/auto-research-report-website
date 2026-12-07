/// <reference types="vite/client" />


declare module "virtual:group-research-validator" {
  const validate: (data: unknown) => boolean;
  export default validate;
}

declare module "virtual:aclgraph-summary" {
  const summary: { problems: number; papers: number; prs: number };
  export default summary;
}
