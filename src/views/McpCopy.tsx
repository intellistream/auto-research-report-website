import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";

export function CopyText({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState<"copied" | "manual">();
  useEffect(() => {
    setFeedback(undefined);
  }, [value]);
  useEffect(() => {
    if (feedback !== "copied") return;
    const timer = window.setTimeout(() => setFeedback(undefined), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("copied");
    } catch {
      setFeedback("manual");
    }
  }
  return <>
    <button type="button" className="mcp-copy" onClick={copy} aria-live="polite">
      {feedback === "copied" ? <><Check size={15} aria-hidden />已复制</> : <><Copy size={14} aria-hidden />{label}</>}
    </button>
    {feedback === "manual" && <label className="mcp-manual">请手动复制
      <textarea aria-label={label} readOnly value={value} rows={3} onFocus={e => e.currentTarget.select()}
        autoFocus />
    </label>}
  </>;
}
