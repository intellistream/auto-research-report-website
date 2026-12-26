import { BookOpen, FileSearch, FlaskConical } from "lucide-react";

// The two sources inform the same decision. Neither can submit an experiment.
export default function RsiFlow() {
  return <svg className="rs-flow" viewBox="0 0 510 170" role="img" aria-label="日报检索和专题专家向 RSI Agent 提供建议，主 Agent 选择下一轮实验。">
    <defs>
      <linearGradient id="rs-chip" x2=".9" y2="1">
        <stop stopColor="#629aff" /><stop offset=".48" stopColor="#3466f6" /><stop offset="1" stopColor="#1e3ecb" />
      </linearGradient>
      <linearGradient id="rs-edge">
        <stop stopColor="#548aff" /><stop offset=".49" stopColor="#204cd5" />
        <stop offset=".51" stopColor="#173cbf" /><stop offset="1" stopColor="#3156dc" />
      </linearGradient>
      <path id="rs-plate" d="M-62 -3 -7 -31 Q0 -35 7 -31 L62 -3 Q68 0 62 4 L7 33 Q0 36 -7 33 L-62 4 Q-68 0 -62 -3Z" />
    </defs>
    <g fill="none" strokeWidth="1.8">
      <path stroke="var(--brand-secondary)" d="M137 38 H159 Q170 38 178 46 L203 73 Q210 80 218 80 H231" />
      <path stroke="var(--color-ascend)" d="M137 132 H159 Q170 132 178 124 L203 97 Q210 90 218 90 H231" />
      <path stroke="var(--brand-secondary)" d="M332 85 H382 m-7 -5 7 5 -7 5" />
    </g>
    <g fill="var(--bg-surface)" stroke="var(--border-strong)">
      <rect x="3" y="14" width="134" height="48" rx="11" />
      <rect x="3" y="108" width="134" height="48" rx="11" />
      <rect x="391" y="61" width="116" height="48" rx="11" />
    </g>
    <g fill="var(--brand-primary)">
      <circle cx="137" cy="38" r="3.5" /><circle cx="353" cy="85" r="3.5" />
    </g>
    <circle cx="137" cy="132" r="3.5" fill="var(--color-ascend)" />
    <FileSearch x="20" y="27" width="22" height="22" color="var(--brand-primary)" />
    <BookOpen x="20" y="121" width="22" height="22" color="var(--color-ascend)" />
    <FlaskConical x="402" y="74" width="22" height="22" color="var(--brand-primary)" />
    <g transform="translate(274 66)">
      <use href="#rs-plate" y="37" fill="var(--brand-soft)" stroke="var(--border-accent)" />
      <use href="#rs-plate" y="27" fill="var(--bg-surface)" stroke="#729dff" />
      <use href="#rs-plate" y="17" fill="#aacaff" stroke="#608bf5" />
      <path d="M-65 0 V8 Q-65 10 -62 12 L-7 41 Q0 44 7 41 L62 12 Q65 10 65 8 V0Z" fill="url(#rs-edge)" />
      <use href="#rs-plate" fill="url(#rs-chip)" stroke="#779cff" />
      <use href="#rs-plate" transform="scale(.86)" fill="none" stroke="#aecaff" strokeOpacity=".6" />
      <g fill="white">
        <path d="M0 -15 25 -2 0 11 -25 -2Z" />
        <path d="M-25 5 -21 3 0 14 21 3 25 5 0 18Z" opacity=".8" />
      </g>
    </g>
    <g fill="var(--ink-primary)" fontSize="15" fontWeight="600">
      <text x="52" y="43">日报检索</text><text x="52" y="137">专题专家</text>
      <text x="274" y="157" textAnchor="middle" fontSize="16" fontWeight="700">RSI Agent</text>
      <text x="431" y="90">实验选择</text>
    </g>
  </svg>;
}
