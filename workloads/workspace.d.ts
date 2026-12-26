export function workspaceTools(body: HTMLElement, scope: { studioSnapshot: object }): {
  site: object;
  quickResult(tools: HTMLElement, spec: object): void;
  attach(studio: object, initial?: object): () => void;
  trends(studio: object, snapshot: object): void;
  help(target: HTMLElement, tab: string): void;
};
