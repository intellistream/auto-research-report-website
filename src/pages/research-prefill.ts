// The homepage can only prepare a new question. Never put its contents in
// the address bar, OAuth return path, or the request to start a study.
const key = "overview-question-v1";
const lifetime = 10 * 60_000;
let pending: { text: string; expires: number } | undefined;

export function clearHomeQuestion() {
  pending = undefined;
  try { sessionStorage.removeItem(key); } catch { /* Storage can be disabled. */ }
}

export function prepareHomeQuestion(text: string) {
  clearHomeQuestion();
  const value = text.trim().slice(0, 120);
  if (value) pending = { text: value, expires: Date.now() + lifetime };
}

// Only a sign-in redirect that leaves the app needs tab-local persistence.
export function retainForSignIn() {
  if (!pending) return;
  try { sessionStorage.setItem(key, JSON.stringify(pending)); } catch { /* In-app sign-in still works. */ }
}

export function homeQuestion(): string {
  try {
    const item = pending ?? JSON.parse(sessionStorage.getItem(key) ?? "null");
    return item && typeof item.text === "string" && item.expires > Date.now() ? item.text.slice(0, 120) : "";
  } catch { return ""; }
}
