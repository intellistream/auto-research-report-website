export function escapeJsonPointerToken(token: string | number): string {
  return String(token).replace(/~/g, "~0").replace(/\//g, "~1");
}
export function isValidJsonPointer(pointer: string): boolean {
  return typeof pointer === "string" && (pointer === "" || pointer.startsWith("/")) && !/~(?:[^01]|$)/.test(pointer);
}
export function appendJsonPointer(base: string, token: string | number): string {
  if (!isValidJsonPointer(base)) throw new TypeError("Invalid JSON Pointer");
  return `${base}/${escapeJsonPointerToken(token)}`;
}
export function decodeJsonPointer(pointer: string): string[] {
  if (!isValidJsonPointer(pointer)) throw new TypeError("Invalid JSON Pointer");
  return pointer === "" ? [] : pointer.slice(1).split("/").map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}
