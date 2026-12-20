/// <reference types="vite/client" />


declare module "virtual:group-research-validator" {
  const validate: (data: unknown) => boolean;
  export default validate;
}

declare module "virtual:home-mods" {
  const tiles: Pick<import("./features/group-mods/research-atlas").ResearchMod, "id" | "displayName" | "classification">[];
  export default tiles;
}

declare module "virtual:topic-spotlight" {
  const summary: { acl: { problems: number; papers: number; prs: number }; citations: number; leads?: number };
  export default summary;
}

declare module "virtual:topic-directory-stats" {
  const stats: ReturnType<typeof import("./pages/topic-directory-stats").getTopicDirectoryStats>;
  export default stats;
}

declare module "virtual:topic-directory-index" {
  const index: import("./pages/topic-directory-model").DirectoryIndex | undefined;
  export default index;
}

declare module "virtual:topic-index-batch" {
  const batch: string | undefined;
  export default batch;
}
