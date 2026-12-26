#!/usr/bin/env python3
"""Render the frozen inputs; never infer or modify annotation labels."""
from __future__ import annotations

import hashlib
from html import escape
import json
from pathlib import Path

import recompute


ROOT = Path(__file__).resolve().parent
STYLE = """+:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#182230;--muted:#526070;--line:#d7dee7;--link:#075ab5}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.75 system-ui,'Microsoft YaHei',sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 22px 64px}h1{font-size:1.75rem;line-height:1.35}h2{font-size:1.3rem;line-height:1.5}
a{color:var(--link);text-underline-offset:3px}a:focus-visible{outline:3px solid var(--link);outline-offset:4px}
nav{display:flex;gap:10px 22px;flex-wrap:wrap;margin:14px 0 28px}nav a{padding:5px 0}.muted,small{color:var(--muted)}
article,.panel{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:20px 24px;margin:20px 0}
blockquote{margin:16px 0;padding:10px 18px;border-left:4px solid #8ba7ca;font-size:1.05rem;white-space:pre-wrap}
code{font:0.85em ui-monospace,monospace;overflow-wrap:anywhere}pre{font:0.85em/1.65 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);padding:14px}
table{border-collapse:collapse;width:100%;font-size:.92rem}th,td{padding:10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{white-space:nowrap}
.scroll{overflow-x:auto}dl{display:grid;grid-template-columns:115px 1fr;gap:10px 18px}dt{font-weight:650}dd{margin:0;overflow-wrap:anywhere}
details{margin:14px 0}summary{cursor:pointer;color:var(--link)}.tag{display:inline-block;border:1px solid var(--line);border-radius:5px;padding:1px 8px;font-size:.86rem}
.citations a{display:inline-block;margin-right:12px;padding:4px 0}section[id],article[id]{scroll-margin-top:16px}
@media(max-width:640px){main{padding:16px 12px 40px}article,.panel{padding:14px}dl{grid-template-columns:1fr;gap:2px}dd{margin-bottom:10px}h1{font-size:1.5rem}}
@media(prefers-color-scheme:dark){:root{--bg:#111922;--card:#1b2633;--ink:#e5edf7;--muted:#b0becf;--line:#3a4a5e;--link:#8bc0ff}}
"""


def page(title: str, content: str) -> str:
    nav = '<nav aria-label="评估材料"><a href="index.html">交接入口</a><a href="document.html">文档级链接</a><a href="paragraph.html">段后定位</a><a href="annotations.html">逐条标注</a><a href="evidence.html">公开证据</a><a href="methods.md">评估口径</a></nav>'
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escape(title) + '</title><style>' + STYLE + '</style></head><body><main><p class="muted">网站 #174 · 12 条固定输出 · Codex 初标，尚无人独立复核</p><h1>' + escape(title) + '</h1>' + nav + content + '</main></body></html>\n'


def md_cell(value: str) -> str:
    return value.replace("|", "\\|").replace("\n", "<br>")


def source_html(value: str) -> str:
    """Preserve source whitespace in HTML without physical trailing whitespace."""
    lines = []
    for line in value.split('\n'):
        content = line.rstrip(' \t')
        trailing = line[len(content):]
        lines.append(escape(content) + ''.join('&#32;' if ch == ' ' else '&#9;' for ch in trailing))
    return '\n'.join(lines)


def metadata(sample: dict) -> str:
    snapshot = sample["source_snapshot"]
    return '<details><summary>同源版本与原段上下文</summary><p>取证 UTC：' + escape(snapshot["retrieved_at_utc"]) + '</p><p>PR 正文 SHA-256：<code>' + snapshot["body_sha256"] + '</code></p><p>原报告：<code>' + escape(sample["report"]) + '</code></p><p>JSON 位置：<code>' + escape(sample["report_json_pointer"]) + '</code></p><blockquote class="context">' + escape(sample["report_context"]) + '</blockquote></details>'


def exhibit(samples: list[dict], paragraph: bool) -> str:
    content = '<p>两份展示使用同一固定输出、原段上下文及同一 PR 正文取证版本；不展示初标标签。</p>'
    if paragraph:
        content += '<p class="muted">段落和表行定位为本轮本轮事后整理，不是生产系统自动定位。</p>'
    else:
        content += '<p class="muted">每条输出后提供原始 PR 文档链接。</p>'
    for sample in samples:
        sid = sample["id"]
        content += '<article id="' + sid + '"><h2>' + sid + ' · ' + escape(sample["title"]) + '</h2><p class="muted">' + escape(sample["day"] + ' / ' + sample["entry_number"] + ' / ' + sample["workId"]) + '</p>'
        content += '<blockquote class="output" data-sample="' + sid + '">' + escape(sample["output"]) + '</blockquote><p class="citations">'
        if paragraph:
            content += '原文定位：' + ''.join('<a href="evidence.html#' + item + '">' + item + '</a>' for item in sample["para_evidence_ids"])
        else:
            content += '<a href="' + escape(sample["source"], quote=True) + '">原始 PR 文档 ↗</a>'
        content += '</p>' + metadata(sample) + '</article>'
    return page('段后定位展示' if paragraph else '文档级链接展示', content)


def evidence_page(sources: list[dict]) -> str:
    body = '<p>仅保存核验所需短摘。行号对应取证时 GitHub API 的 PR <code>body.splitlines()</code>；全文哈希固定本次读取版本。</p><p>代码 head/merge SHA 不能固定可编辑正文；未恢复历史正文修订，也未重新运行原实验。</p>'
    for source in sources:
        sid = source["id"]
        body += '<article id="' + sid + '"><h2>' + sid + ' · ' + escape(source["title"]) + '</h2><p><a href="' + source["source"] + '">原始公开 PR ↗</a> · <a href="' + source["api_url"] + '">公开 API ↗</a></p>'
        body += '<p class="muted">取证 UTC：' + escape(source["retrieved_at_utc"]) + '<br>PR updated_at（非正文专属时间）：' + escape(source["pr_updated_at"]) + '</p>'
        body += '<details><summary>版本与定位方法</summary><dl><dt>正文 SHA-256</dt><dd><code>' + source["body_sha256"] + '</code></dd><dt>代码 head</dt><dd><code>' + source["head_sha"] + '</code></dd><dt>merge SHA</dt><dd><code>' + (source["merge_commit_sha"] or '未提供') + '</code></dd><dt>定位方法</dt><dd>' + escape(source["locator_method"]) + '</dd><dt>版本边界</dt><dd>' + escape(source["version_boundary"]) + '</dd></dl></details>'
        for segment in source["segments"]:
            ranges = '、'.join(str(a) if a == b else f'{a}–{b}' for a, b in segment["line_ranges"])
            quoted = '\n'.join(f'{line["line"]}: {line["text"]}' for line in segment["lines"])
            body += '<section id="' + segment["id"] + '"><h3>' + segment["id"] + ' · ' + escape(segment["title"]) + '</h3><p class="muted">' + escape(segment["heading"]) + ' · 正文行 ' + ranges + '</p><pre>' + source_html(quoted) + '</pre></section>'
        body += '</article>'
    return page('公开原始证据与事后定位', body)


def annotations(samples: list[dict]) -> tuple[str, str]:
    html = '<p>以下由 Codex 在本对话逐条对照公开原始材料初标，尚无人独立复核；待李昶吾复核。无法核定样例已明确区分“数字可核”与“固定措辞不可消歧”。</p>'
    md = '# #174 逐条标注表（初标，待李昶吾复核）\n\n由 Codex 对照原文初标，尚无人独立复核。两种展示共用固定输出与原始来源版本；两列标签分别填写，不由程序推断。\n\n| ID | 日期/原编号 | PR | 文档级 | 段后 |\n| --- | --- | --- | --- | --- |\n'
    rows = ''
    for s in samples:
        rows += '<tr><td><a href="#' + s["id"] + '">' + s["id"] + '</a></td><td>' + escape(s["day"] + ' / ' + s["entry_number"]) + '</td><td><a href="' + s["source"] + '">' + escape(s["workId"]) + '</a></td><td>' + s["doc_label"] + '</td><td>' + s["para_label"] + '</td></tr>'
        md += '| ' + ' | '.join((s["id"],s["day"]+' / '+s["entry_number"],'['+s["workId"]+']('+s["source"]+')',s["doc_label"],s["para_label"])) + ' |\n'
    html += '<div class="panel scroll"><table><thead><tr><th>ID</th><th>日期/原编号</th><th>来源</th><th>文档级</th><th>段后</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
    fields = [('number','原始数字/单位'),('model','模型'),('workload','负载'),('comparison','比较臂'),('scope','实验范围/边界'),('position','原文定位'),('finding','核对说明'),('doc_finding','文档级判据'),('para_finding','段后判据')]
    for s in samples:
        sid = s["id"]
        html += '<article id="' + sid + '"><h2>' + sid + ' · ' + escape(s["title"]) + '</h2><p><span class="tag">文档级：' + s["doc_label"] + '</span> <span class="tag">段后：' + s["para_label"] + '</span></p><blockquote>' + escape(s["output"]) + '</blockquote><dl>'
        md += '\n## ' + sid + ' · ' + s["title"] + '\n\n> ' + s["output"] + '\n\n文档级：**' + s["doc_label"] + '**；段后：**' + s["para_label"] + '**。\n\n| 核对项 | 初标记录 |\n| --- | --- |\n'
        for key, title in fields:
            html += '<dt>' + title + '</dt><dd>' + escape(s[key]) + '</dd>'
            md += '| ' + title + ' | ' + md_cell(s[key]) + ' |\n'
        pending = '；'.join(s["review_pending"])
        html += '<dt>待复核</dt><dd>' + escape(pending) + '</dd></dl><p><a href="evidence.html#' + sid + '">查看必要短摘和版本</a></p>' + metadata(s) + '</article>'
        md += '| 待复核 | ' + md_cell(pending) + ' |\n\n[短摘与版本](evidence.html#' + sid + ')；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/' + s["report_commit"] + '/' + s["report"] + ')。\n'
    return page('逐条标注表与待复核项', html), md


def index(samples: list[dict]) -> str:
    raw = (ROOT/'recompute_stdout.md').read_text(encoding='utf-8')
    lines = [line for line in raw.splitlines() if line.startswith('| 文档级链接 |') or line.startswith('| 段后定位 |')]
    rows = ''.join('<tr>' + ''.join('<td>' + escape(cell.strip()) + '</td>' for cell in line.strip('|').split('|')) + '</tr>' for line in lines)
    doc_unknown = '、'.join(s['id'] for s in samples if s['doc_label'] == '无法核定') or '无'
    para_unknown = '、'.join(s['id'] for s in samples if s['para_label'] == '无法核定') or '无'
    differences = '、'.join(s['id'] for s in samples if s['doc_label'] != s['para_label']) or '无'
    body = '<p>方案一：核验引用所指原文能否支持固定输出。12 条为指定审计线索中的目的性样本；本轮未开展真人查错率、耗时或模型生成实验。</p>'
    body += '<div class="panel"><h2>真实样本复算 · 初标</h2><div class="scroll"><table><thead><tr><th>展示</th><th>数字错引</th><th>条件错配</th><th>正确引用</th><th>无法核定</th><th>可核数</th><th>可核中错误率</th></tr></thead><tbody>' + rows + '</tbody></table></div><p>文档级无法核定：<strong>' + doc_unknown + '</strong>；段后无法核定：<strong>' + para_unknown + '</strong>；两组分歧：' + differences + '。无法核定不计入错误率分母。</p><p><strong>本轮不能证明降低生成错误率、提高真人检错率或具有总体代表性。</strong></p></div>'
    body += '<h2>从这里查看</h2><ul><li><a href="document.html">文档级链接展示</a> 与 <a href="paragraph.html">段后定位展示</a>：相同输出、相同上下文、相同来源版本。</li><li><a href="annotations.html">逐条标注表</a>：原数字、模型、负载、比较臂、范围、双列判据与待复核问题。</li><li><a href="evidence.html">原始证据短摘</a>：公开链接、人工行段定位、取证时间及正文哈希。</li><li><a href="cases.md">代表性误引及待核边界案例</a>；<a href="comparison.md">错误对照表</a>；<a href="methods.md">预先记录的评估口径</a>。</li><li><a href="REPRODUCE.md">复算说明</a>；<a href="samples.json">samples.json</a>；<a href="evidence.json">evidence.json</a>；<a href="freeze_manifest.json">冻结清单</a>；<a href="recompute_run.json">复算日志</a>；<a href="VALIDATION.md">验收记录</a>。</li></ul>'
    body += '<h2>优先复核</h2><ul><li>S01：4,000/29 是词表新增项，不能写成每提示必需项；主标签的数字/条件归类仍请复核。</li><li>S08：50.2→40.5 对应 Median TPOT；固定中文“词元间隔”是否可接受为该指标。</li><li>S10：原文 131K 是 programs；固定“13万次”是否明确指它，还是会被理解成 kernel launches。</li><li>S12：表格为 geomean 0.996/1.001；固定0.4%句子是否足以表达汇总，不能证明逐点上界。</li><li>S03 的 A100 上下文继承，以及所有来源的历史正文修订和未公开原始实验日志。</li></ul>'
    freeze = json.loads((ROOT/'freeze_manifest.json').read_text(encoding='utf-8'))
    body += '<p class="muted">固定报告 Git 基线：<code>' + freeze["baseline"] + '</code><br>正式冻结 UTC：' + freeze["frozen_at_utc"] + '<br>samples.json SHA-256：<code>' + hashlib.sha256((ROOT/'samples.json').read_bytes()).hexdigest() + '</code></p>'
    return page('#174 首批评估交接',body)


def main() -> None:
    samples = recompute.load_samples(ROOT/'samples.json')
    sources = json.loads((ROOT/'evidence.json').read_text(encoding='utf-8'))['sources']
    annotated, markdown = annotations(samples)
    outputs = {'document.html':exhibit(samples,False),'paragraph.html':exhibit(samples,True),
               'evidence.html':evidence_page(sources),'annotations.html':annotated,
               'annotations.md':markdown,'index.html':index(samples)}
    for name, content in outputs.items():
        (ROOT/name).write_text(content,encoding='utf-8')
    print('Rendered ' + ', '.join(outputs))


if __name__ == '__main__':
    main()
