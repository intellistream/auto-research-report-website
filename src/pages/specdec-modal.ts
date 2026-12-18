// SpecDec owns its viewport lock; native showModal() does not lock background scrolling.
// Keep the lifecycle local to the topic and restore previous inline styles.
type Lock = { count: number; restore: () => void };
const locks = new WeakMap<Document, Lock>();

export function isSpecDecViewportLocked(document: Document): boolean {
  return locks.has(document);
}

export function lockSpecDecViewport(document: Document): () => void {
  let lock = locks.get(document);
  if (!lock) {
    const elements = [document.documentElement, document.body];
    const properties = ["overflow", "overflow-x", "overflow-y", "overscroll-behavior", "overscroll-behavior-x", "overscroll-behavior-y"] as const;
    const saved = elements.flatMap(element => properties.map(property => ({
      style: element.style, property,
      value: element.style.getPropertyValue(property),
      priority: element.style.getPropertyPriority(property),
    })));
    for (const element of elements) {
      element.style.setProperty("overflow", "hidden");
      element.style.setProperty("overscroll-behavior", "none");
    }
    lock = { count: 0, restore: () => {
      for (const { style, property } of saved) style.removeProperty(property);
      for (const { style, property, value, priority } of saved) {
        if (value) style.setProperty(property, value, priority);
      }
    } };
    locks.set(document, lock);
  }
  lock.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lock.count === 0) {
      lock.restore();
      locks.delete(document);
    }
  };
}
