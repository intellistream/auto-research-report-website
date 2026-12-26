import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowDown, ArrowUp } from "lucide-react";
import { guideLink, type GuideSelection } from "./kv-experiments";
import { cacheReadingId } from "./KvAttentionReplay";

const steps = [
  { id: "kv-cache-purpose", label: "缓存存什么" },
  { id: "kv-quantize-value", label: "一个数怎么量化" },
  { id: "kv-size-latency", label: "省多少，快多少" },
  { id: cacheReadingId, label: "读回来怎么算" },
  { id: "kv-methods", label: "量化方法对比" },
  { id: "kv-platforms", label: "硬件与负载" },
  { id: "kv-related", label: "相关专题" },
];

// Scrolling only changes the chapter indicator. Only an explicit jump should
// create a history entry or change a shared experiment's hash.
export default function KvGuideNav({ selection }: { selection: GuideSelection }) {
  const nav = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState(0);
  const navigate = useNavigate();
  useEffect(() => {
    const element = nav.current!;
    const headings = steps.map(step => document.getElementById(step.id));
    let frame = 0;
    function measure() {
      frame = 0;
      // The mirror notice can disappear after a jump. Allow for the space
      // it leaves above the heading, including when the reader enlarges text.
      const { bottom, height } = element.getBoundingClientRect();
      const line = Math.max(0, bottom) + Math.min(2 * height, window.innerHeight * 0.4);
      let index = 0;
      for (const [i, heading] of headings.entries()) {
        if (heading && heading.getBoundingClientRect().top > line) break;
        if (heading) index = i;
      }
      setCurrent(index);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    // Expanding an experiment, loading fonts or resizing the page can move
    // a heading even while the window's scroll position stays put.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    for (const heading of headings) if (heading?.parentElement) observer?.observe(heading.parentElement);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  const prev = steps[current - 1], next = steps[current + 1];
  return <nav className="kv-guide-nav" aria-label="导引章节" ref={nav}>
    <div className="kv-step-links">
      {steps.map((step, i) => <Link key={step.id} to={guideLink(selection, step.id)}
        aria-current={current === i ? "location" : undefined}>
        <span aria-hidden="true">{i + 1}</span>{step.label}
      </Link>)}
    </div>
    <div className="kv-step-picker">
      <select aria-label="跳到导引章节" value={steps[current].id}
        onChange={event => navigate(guideLink(selection, event.target.value))}>
        {steps.map((step, i) => <option key={step.id} value={step.id}>{i + 1} / {steps.length}　{step.label}</option>)}
      </select>
      {prev ? <Link aria-label={"上一节，" + prev.label} to={guideLink(selection, prev.id)}><ArrowUp /></Link> : <span aria-hidden="true"><ArrowUp /></span>}
      {next ? <Link aria-label={"下一节，" + next.label} to={guideLink(selection, next.id)}><ArrowDown /></Link> : <span aria-hidden="true"><ArrowDown /></span>}
    </div>
  </nav>;
}
