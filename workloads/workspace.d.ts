export function workspaceTools(body: HTMLElement, scope: { studioSnapshot: object }): {
  site: object;
  attach(studio: object): () => void;
  trends(studio: object, snapshot: object): void;
  help(target: HTMLElement, tab: string): void;
};
