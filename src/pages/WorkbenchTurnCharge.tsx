import { useEffect, useRef, useState } from "react";
import { agentObject } from "./workbench-agent-http";

export type ChargeReader = (turnId: string, signal: AbortSignal) => Promise<unknown>;

// Keep nano-dollars as decimal digits, including amounts beyond Number.MAX_SAFE_INTEGER.
export function budgetLabel(value: unknown, turnId: string): string | null {
  if (!agentObject(value) || Object.keys(value).length !== 4 || value.version !== 1 || value.turnId !== turnId) return null;
  const amount = value.amountNusd;
  if (value.status === "pending" && amount === null) return "模型预算待核对";
  if (value.status === "unavailable" && amount === null) return "模型预算金额未提供";
  if (value.status === "not_charged" && amount === "0") return "本轮模型预算未扣费";
  if (value.status !== "charged" || typeof amount !== "string" || !/^[1-9][0-9]{0,18}$/.test(amount)
    || (amount.length === 19 && amount > "9223372036854775807")) return null;
  const digits = amount.padStart(10, "0");
  const fraction = digits.slice(-9).replace(/0+$/, "");
  return `本轮模型预算已扣 ${digits.slice(0, -9)}${fraction ? "." + fraction : ""} USD`;
}

// The parent keys this component by login, workspace context and turn. No shared
// balance cache, polling or replay of execution requests.
export default function WorkbenchTurnCharge({ turnId, read }: { turnId: string; read: ChargeReader }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let started = false;
    async function load() {
      if (started || signal.aborted) return;
      started = true;
      let text: string | null = null;
      try { text = budgetLabel(await read(turnId, signal), turnId); }
      catch { /* Older services may lack this optional projection. */ }
      if (!signal.aborted) setLabel(text ?? "模型预算金额未提供");
    }
    // Only read visible failed history. Defer the fallback past StrictMode cleanup.
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void load(); }
    });
    if (observer && anchor.current) observer.observe(anchor.current);
    else queueMicrotask(load);
    return () => { observer?.disconnect(); controller.abort(); };
  }, [turnId, read]);
  return <span ref={anchor} aria-live="polite" style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
    {label ? ` · ${label}` : null}
  </span>;
}
