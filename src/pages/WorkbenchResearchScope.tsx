/** Only the current owner response attests to delivery. Never inspect report prose. */
export default function WorkbenchResearchScope({ scope, download = false }: {
  scope: unknown; download?: boolean;
}) {
  return <div className="wb-research-scope" role="group" aria-label="检索范围">
    {scope === "public_only"
      ? "本次仅检索公开资料。所选材料未随研究请求发送，写进问题的内容仍会一并提交。"
      : "本次检索范围未核实。"}
    审查结果不能证明读过哪些材料。{download && "下载的原件不含此提示。"}
  </div>;
}
