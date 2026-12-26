// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { isSpecDecViewportLocked, lockSpecDecViewport } from "./specdec-modal";

describe("SpecDec modal viewport lock", () => {
  it("locks root and body until the last modal closes, restoring inline styles", () => {
    const root = document.documentElement, body = document.body;
    const rootStyle = root.getAttribute("style"), bodyStyle = body.getAttribute("style");
    root.style.setProperty("overflow", "auto", "important");
    body.style.overflow = "scroll";
    const first = lockSpecDecViewport(document), second = lockSpecDecViewport(document);
    try {
      expect(root.style.overflow).toBe("hidden");
      expect(body.style.overflow).toBe("hidden");
      expect(isSpecDecViewportLocked(document)).toBe(true);
      first(); first();
      expect(root.style.overflow).toBe("hidden");
      second();
      expect(root.style.overflow).toBe("auto");
      expect(root.style.getPropertyPriority("overflow")).toBe("important");
      expect(body.style.overflow).toBe("scroll");
      expect(isSpecDecViewportLocked(document)).toBe(false);
    } finally {
      first(); second();
      if (rootStyle === null) root.removeAttribute("style"); else root.setAttribute("style", rootStyle);
      if (bodyStyle === null) body.removeAttribute("style"); else body.setAttribute("style", bodyStyle);
    }
  });
});
