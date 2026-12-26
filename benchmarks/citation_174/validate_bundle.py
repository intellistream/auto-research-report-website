#!/usr/bin/env python3
"""Offline checks for frozen provenance, paired exhibits and local artifact links."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
from urllib.parse import unquote, urlsplit

import recompute


ROOT = Path(__file__).resolve().parent


class Page(HTMLParser):
    def __init__(self, content: str):
        super().__init__(convert_charrefs=True)
        self.ids: set[str] = set()
        self.links: list[str] = []
        self.outputs: dict[str, str] = {}
        self.contexts: list[str] = []
        self.preformatted: list[str] = []
        self.pre_text: list[str] | None = None
        self.citations: dict[str, list[str]] = {}
        self.article: str | None = None
        self.in_citations = False
        self.quote: tuple[str, str | None] | None = None
        self.text: list[str] = []
        self.feed(content)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if 'id' in attrs:
            assert attrs['id'] not in self.ids, f'Duplicate HTML id: {attrs["id"]}'
            self.ids.add(attrs['id'])
        if tag == 'article':
            self.article = attrs.get('id')
        if tag == 'p' and 'citations' in attrs.get('class', '').split():
            self.in_citations = True
        if tag == 'a' and 'href' in attrs:
            self.links.append(attrs['href'])
            if self.in_citations and self.article:
                self.citations.setdefault(self.article, []).append(attrs['href'])
        if tag == 'blockquote' and attrs.get('class') in ('output', 'context'):
            self.quote = (attrs['class'], attrs.get('data-sample'))
            self.text = []
        if tag == 'pre':
            self.pre_text = []

    def handle_data(self, data):
        if self.quote:
            self.text.append(data)
        if self.pre_text is not None:
            self.pre_text.append(data)

    def handle_endtag(self, tag):
        if tag == 'pre' and self.pre_text is not None:
            self.preformatted.append(''.join(self.pre_text))
            self.pre_text = None
        if tag == 'blockquote' and self.quote:
            kind, sid = self.quote
            value = ''.join(self.text)
            if kind == 'output':
                assert sid not in self.outputs, f'Duplicate output: {sid}'
                self.outputs[sid] = value
            else:
                self.contexts.append(value)
            self.quote = None
        if tag == 'p':
            self.in_citations = False
        if tag == 'article':
            self.article = None


def check() -> dict:
    samples = recompute.load_samples(ROOT/'samples.json')
    freeze = json.loads((ROOT/'freeze_manifest.json').read_text(encoding='utf-8'))
    evidence = json.loads((ROOT/'evidence.json').read_text(encoding='utf-8'))['sources']
    specs = json.loads((ROOT/'source_specs.json').read_text(encoding='utf-8'))['sources']
    for name, field in (('samples.json','samples_sha256'),('evidence.json','evidence_sha256'),('methods.md','methods_sha256')):
        assert hashlib.sha256((ROOT/name).read_bytes()).hexdigest() == freeze[field], f'Frozen file changed: {name}'
    actual = recompute.recompute(ROOT/'samples.json', ROOT)
    assert actual + '\n' == (ROOT/'recompute_stdout.md').read_text(encoding='utf-8'), 'Saved recomputation differs'
    run = json.loads((ROOT/'recompute_run.json').read_text(encoding='utf-8'))
    assert run['exit_code'] == 0 and run['samples_sha256'] == freeze['samples_sha256']
    assert run['stdout_sha256'] == hashlib.sha256((ROOT/'recompute_stdout.md').read_bytes()).hexdigest()
    repo = Path(recompute.git_bytes(ROOT,'rev-parse','--show-toplevel').decode().strip())
    assert recompute.git_bytes(repo,'cat-file','-t',freeze['baseline']).strip() == b'commit'
    assert [s['id'] for s in samples] == [s['id'] for s in evidence] == [s['id'] for s in specs]
    assert len(freeze['pairs']) == 12
    reports = {}
    for sample, source, spec, pair in zip(samples,evidence,specs,freeze['pairs']):
        sid = sample['id']
        assert sample['source'] == source['source']
        assert sample['source_snapshot']['body_sha256'] == source['body_sha256'] == spec['body_sha256'] == pair['body_sha256']
        assert sample['report_commit'] == pair['report_commit'] == freeze['baseline']
        assert sample['report'] == pair['report']
        assert sample['report_sha256'] == pair['report_sha256']
        assert sample['workId'] == pair['workId']
        assert sample['excerpt'] == '\n\n'.join(s['excerpt'] for s in source['segments'])
        assert sample['para_evidence_ids'] == [s['id'] for s in source['segments']]
        assert [{k:v for k,v in s.items() if k not in ('lines','excerpt')} for s in source['segments']] == spec['segments']
        report_key = (sample['report_commit'],sample['report'])
        if report_key not in reports:
            reports[report_key] = json.loads(recompute.git_bytes(repo,'show','--no-ext-diff','--no-textconv',f'{report_key[0]}:{report_key[1]}'))
        report = reports[report_key]
        pointer = sample['report_json_pointer'].strip('/').split('/')
        value = report
        for part in pointer:
            value = value[int(part)] if isinstance(value,list) else value[part]
        assert value == sample['original_paragraph'] and sample['output'] in value, sid
        prefix = '问题：' if pointer[-3] == '0' else '效果与边界：'
        assert value.startswith(prefix)
        assert sample['output'] == value[len(prefix):].split('。',1)[0] + '。', sid
        block = report['sections'][int(pointer[1])]['blocks'][int(pointer[3])]
        assert block['number'] == sample['entry_number'] and block['workId'] == sample['workId']
        assert sample['source'] in [run['url'] for para in block['paragraphs'] for run in para if 'url' in run]
        assert report['day'] == sample['day']
        assert sample['output_context'] == value[len(prefix):]
        expected_context = value[len(prefix):]
        if sid == 'S05':
            expected_context = block['paragraphs'][0][0]['text'] + '\n\n' + value
        assert sample['report_context'] == expected_context, f'Context not verbatim: {sid}'
    pages = {path.name:Page(path.read_text(encoding='utf-8')) for path in ROOT.glob('*.html')}
    expected = {s['id']:s['output'] for s in samples}
    expected_quotes = ['\n'.join(f'{row["line"]}: {row["text"]}' for row in segment['lines']) for source in evidence for segment in source['segments']]
    assert pages['evidence.html'].preformatted == expected_quotes, 'Source quote text changed during HTML encoding'
    for name in ('document.html','paragraph.html'):
        assert pages[name].outputs == expected, f'Altered or missing outputs: {name}'
        assert pages[name].contexts == [s['report_context'] for s in samples], f'Altered context: {name}'
    for sample in samples:
        sid = sample['id']
        assert pages['document.html'].citations[sid] == [sample['source']]
        assert pages['paragraph.html'].citations[sid] == ['evidence.html#'+x for x in sample['para_evidence_ids']]
    local_links = 0
    for name,page in pages.items():
        for href in page.links:
            url = urlsplit(href)
            assert url.scheme in ('','https'), f'Unexpected link scheme: {href}'
            if url.scheme:
                continue
            local_links += 1
            target = (ROOT/unquote(url.path)).resolve() if url.path else ROOT/name
            assert target.is_relative_to(ROOT) and target.is_file(), f'Missing local link: {name}: {href}'
            if url.fragment:
                assert target.name in pages and unquote(url.fragment) in pages[target.name].ids, f'Broken anchor: {name}: {href}'
    return {'samples':len(samples),'git_reports':len(reports),'source_body_versions':len(evidence),
            'paired_output_and_context':'12/12 byte-for-byte text equality in both exhibits',
            'local_links_checked':local_links,'html_pages':sorted(pages),'semantic_validation':'no automated semantic classification; Codex initial labels pending independent human review'}


def main() -> int:
    record = {'checked_at_utc':datetime.now(timezone.utc).isoformat()}
    (ROOT/'VALIDATION.md').write_text('# 验收记录\n\n正在执行离线验收。\n',encoding='utf-8')
    try:
        record.update(check())
        record['status'] = 'passed'
    except (AssertionError,ValueError,OSError,KeyError) as exc:
        record.update({'status':'failed','error':str(exc)})
    (ROOT/'validation.json').write_text(json.dumps(record,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    (ROOT/'VALIDATION.md').write_text('# 离线材料验收\n\n```json\n'+json.dumps(record,ensure_ascii=False,indent=2)+'\n```\n\n此验收核对固定输入、原始报告位置、两份展示的摘句与上下文、证据定位和本地链接。它不判定引用语义，不替代李昶吾复核，也不是用户实验结果。单元测试记录另见 unit_tests_run.json。\n',encoding='utf-8')
    print(json.dumps(record,ensure_ascii=False,indent=2))
    return 0 if record['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
