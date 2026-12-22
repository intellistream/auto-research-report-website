// The router owns one visible workspace. Never publish its data on the site window.
export let workspace;
export function activate(current) {
  workspace = current;
  return () => { if (workspace === current) workspace = undefined; };
}
