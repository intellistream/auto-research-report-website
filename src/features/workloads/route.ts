// A package ID can contain slashes and literal tildes. The initial document
// and subsequent React navigations must decode the same reversible segment.
export function workspaceRoute(path: string, usePaths: boolean) {
  const route = path.replace(/^\/workloads\/?/, "").replace(/\/$/, "") || "home";
  return usePaths ? route.replace(/~~|~(?=[a-f0-9]{2})/gi, token => token === "~~" ? "~" : "%") : route;
}

export function researchRoute(route: string) {
  const [key, arg] = route.split("/");
  return arg === "explore" ? key : route;
}
