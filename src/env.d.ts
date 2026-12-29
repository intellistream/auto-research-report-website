/// <reference types="vite/client" />

declare module "virtual:mod-catalog" {
  const catalog: ReturnType<typeof import("./features/group-mods/research-projection").modDirectory>;
  export default catalog;
}

declare module "virtual:mod-questions" {
  const entries: ReturnType<typeof import("./features/group-mods/research-projection").modQuestions>;
  export default entries;
}

declare module "virtual:mod-loaders" {
  type Detail = import("./features/group-mods/research-projection").ModDetail;
  const loaders: Map<string, () => Promise<{ default: Detail }>>;
  export default loaders;
}

declare module "virtual:command-catalog" {
  const catalog: import("./features/reader/command-builder").CommandCatalog;
  export default catalog;
}

declare module "virtual:preview-terms" {
  const terms: import("./features/reader/command-terms").CommandTerms | undefined;
  export default terms;
}

declare module "virtual:preview-papers" {
  const papers: import("./features/reader/paper-lookup").PaperLookupRecord[] | undefined;
  export default papers;
}

declare module "virtual:workload-directory" {
  const data: ReturnType<typeof import("../scripts/workload-modules").projectDirectory>;
  export default data;
}

declare module "virtual:workload-manifest" {
  const data: import("../scripts/workload-data").WorkloadManifest;
  export default data;
}

declare module "virtual:workload-engine/*" {
  const create: (scope: object, root: object, assets: object) => Promise<{
    router: { render(): void };
    experiment: { mount(host: HTMLElement, options: { custom: true; recipe: object }): void; intake(anchor: HTMLElement): void };
    recipe: { serverCommand(spec: object): string };
  }>;
  export default create;
}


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

declare module "virtual:topic-related-mods/*" {
  const mods: import("./features/group-mods/research-topics").TopicModLinks;
  export default mods;
}
