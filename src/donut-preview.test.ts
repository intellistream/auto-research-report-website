import { describe, expect, it } from "vitest";
import { sliceAt } from "./useDonutPreview";

describe("donut hit testing", () => {
  const slices = [
    { key: "small", offset: 0, length: 0.1 },
    { key: "rest", offset: 0.1, length: 99.9 },
  ];
  it("keeps tiny slices reachable and has a stable boundary during lift", () => {
    const hit = (x: number, y: number) => sliceAt(slices, x, y, 58, 19);
    expect(hit(0, -58)).toBe("small");
    expect(hit(.1, -71)).toBe("small");
    expect(hit(-.1, -58)).toBe("rest");
    expect(hit(0, 0)).toBeNull();
    expect(hit(75, 0)).toBeNull();
  });
  it("handles full and empty rings", () => {
    expect(sliceAt([], 66, 0, 66, 22)).toBeNull();
    expect(sliceAt([{key:"all",offset:0,length:100}], -66, 0, 66, 22)).toBe("all");
  });
});
