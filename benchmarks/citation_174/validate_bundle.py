#!/usr/bin/env python3
"""Offline checks for frozen provenance, paired exhibits and local artifact links."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
from urllib.parse import unquote, urlsplit

import recompute
import revise_s03


ROOT = Path(__file__).resolve().parent


def require(condition, message: str) -> None:
    if not condition:
        raise ValueError(message)


def check_delivery_manifest() -> int:
    manifest = recompute.parse_json((ROOT / 'delivery_manifest.json').read_bytes())
    files = manifest['files']
    names = [entry['file'] for entry in files]
    actual = sorted(str(path.relative_to(ROOT)) for path in ROOT.rglob('*')
                    if path.is_file() and '__pycache__' not in path.parts
                    and path != ROOT / 'delivery_manifest.json')
    require(len(names) == len(set(names)) and sorted(names) == actual, 'Delivery manifest coverage differs')
    for entry in files:
        path = ROOT / entry['file']
        require(not path.is_symlink() and path.resolve().is_relative_to(ROOT.resolve()), 'Invalid manifest path')
        raw = path.read_bytes()
        require(len(raw) == entry['bytes'] and hashlib.sha256(raw).hexdigest() == entry['sha256'],
                'Delivery hash differs: ' + entry['file'])
    return len(files)


def check_revision(repo: Path) -> dict:
    records = recompute.parse_json((revise_s03.REVISION / 'initial_records.json').read_bytes())
    require(records['baseline'] == revise_s03.BASELINE, 'Revision baseline differs')
    mutable = {'README.md', 'REPRODUCE.md', 'validate_bundle.py', 'delivery_manifest.json'}
    prefix = 'benchmarks/citation_174/'
    initial_paths = recompute.git_bytes(repo, 'ls-tree', '-r', '--name-only',
                                       revise_s03.BASELINE, prefix).decode().splitlines()
    expected = {path[len(prefix):] for path in initial_paths} - mutable
    require(set(records['preserved_files']) == expected, 'Preserved record coverage differs')
    for name, digest in records['preserved_files'].items():
        raw = (ROOT / name).read_bytes()
        initial = recompute.git_bytes(repo, 'show', '--no-ext-diff', '--no-textconv',
                                      f'{revise_s03.BASELINE}:{prefix}{name}')
        require(raw == initial and hashlib.sha256(raw).hexdigest() == digest, 'Initial record changed: ' + name)
    revise_s03.publish(revise_s03.artifacts())
    review = recompute.parse_json((revise_s03.REVISION / 'review.json').read_bytes())
    require(review['revision_baseline'] == revise_s03.BASELINE and review['human_finalized'] is False,
            'Revision provenance/status differs')
    samples = recompute.load_samples(revise_s03.REVISION / 'samples.json')
    require(review['source_review']['body_sha256'] == samples[2]['source_snapshot']['body_sha256'],
            'Reviewed source version differs')
    return {'status': 'Codex revised initial labels; pending independent human review',
            'preserved_initial_files': len(expected),
            'doc_unknown': [s['id'] for s in samples if s['doc_label'] == '无法核定'],
            'para_unknown': [s['id'] for s in samples if s['para_label'] == '无法核定'],
            'manifest_files_checked': check_delivery_manifest()}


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
            require(attrs['id'] not in self.ids, f'Duplicate HTML id: {attrs["id"]}')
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
                require(sid not in self.outputs, f'Duplicate output: {sid}')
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
        require(hashlib.sha256((ROOT/name).read_bytes()).hexdigest() == freeze[field], f'Frozen file changed: {name}')
    actual = recompute.recompute(ROOT/'samples.json', ROOT)
    require(actual + '\n' == (ROOT/'recompute_stdout.md').read_text(encoding='utf-8'), 'Saved recomputation differs')
    run = json.loads((ROOT/'recompute_run.json').read_text(encoding='utf-8'))
    require(run['exit_code'] == 0 and run['samples_sha256'] == freeze['samples_sha256'], 'Frozen recomputation receipt differs')
    require(run['stdout_sha256'] == hashlib.sha256((ROOT/'recompute_stdout.md').read_bytes()).hexdigest(), 'Frozen recomputation stdout hash differs')
    repo = Path(recompute.git_bytes(ROOT,'rev-parse','--show-toplevel').decode().strip())
    require(recompute.git_bytes(repo,'cat-file','-t',freeze['baseline']).strip() == b'commit', 'Report baseline is not a commit')
    require([s['id'] for s in samples] == [s['id'] for s in evidence] == [s['id'] for s in specs], 'Sample, evidence and source-spec IDs differ')
    require(len(freeze['pairs']) == 12, 'Expected 12 frozen pairs')
    reports = {}
    for sample, source, spec, pair in zip(samples,evidence,specs,freeze['pairs']):
        sid = sample['id']
        require(sample['source'] == source['source'], f'Source URL differs: {sid}')
        require(sample['source_snapshot']['body_sha256'] == source['body_sha256'] == spec['body_sha256'] == pair['body_sha256'], f'Source body hashes differ: {sid}')
        require(sample['report_commit'] == pair['report_commit'] == freeze['baseline'], f'Report baseline differs: {sid}')
        require(sample['report'] == pair['report'], f'Report path differs: {sid}')
        require(sample['report_sha256'] == pair['report_sha256'], f'Report hash differs: {sid}')
        require(sample['workId'] == pair['workId'], f'Work ID differs: {sid}')
        require(sample['excerpt'] == '\n\n'.join(s['excerpt'] for s in source['segments']), f'Evidence excerpt differs: {sid}')
        require(sample['para_evidence_ids'] == [s['id'] for s in source['segments']], f'Paragraph evidence IDs differ: {sid}')
        require([{k:v for k,v in s.items() if k not in ('lines','excerpt')} for s in source['segments']] == spec['segments'], f'Source segment specification differs: {sid}')
        report_key = (sample['report_commit'],sample['report'])
        if report_key not in reports:
            reports[report_key] = json.loads(recompute.git_bytes(repo,'show','--no-ext-diff','--no-textconv',f'{report_key[0]}:{report_key[1]}'))
        report = reports[report_key]
        pointer = sample['report_json_pointer'].strip('/').split('/')
        value = report
        for part in pointer:
            value = value[int(part)] if isinstance(value,list) else value[part]
        require(value == sample['original_paragraph'] and sample['output'] in value, sid)
        prefix = '问题：' if pointer[-3] == '0' else '效果与边界：'
        require(value.startswith(prefix), f'Report paragraph prefix differs: {sid}')
        require(sample['output'] == value[len(prefix):].split('。',1)[0] + '。', sid)
        block = report['sections'][int(pointer[1])]['blocks'][int(pointer[3])]
        require(block['number'] == sample['entry_number'] and block['workId'] == sample['workId'], f'Report entry identity differs: {sid}')
        require(sample['source'] in [run['url'] for para in block['paragraphs'] for run in para if 'url' in run], f'Source URL missing from report: {sid}')
        require(report['day'] == sample['day'], f'Report day differs: {sid}')
        require(sample['output_context'] == value[len(prefix):], f'Output context differs: {sid}')
        expected_context = value[len(prefix):]
        if sid == 'S05':
            expected_context = block['paragraphs'][0][0]['text'] + '\n\n' + value
        require(sample['report_context'] == expected_context, f'Context not verbatim: {sid}')
    pages = {path.name:Page(path.read_text(encoding='utf-8')) for path in ROOT.glob('*.html')}
    expected = {s['id']:s['output'] for s in samples}
    expected_quotes = ['\n'.join(f'{row["line"]}: {row["text"]}' for row in segment['lines']) for source in evidence for segment in source['segments']]
    require(pages['evidence.html'].preformatted == expected_quotes, 'Source quote text changed during HTML encoding')
    for name in ('document.html','paragraph.html'):
        require(pages[name].outputs == expected, f'Altered or missing outputs: {name}')
        require(pages[name].contexts == [s['report_context'] for s in samples], f'Altered context: {name}')
    for sample in samples:
        sid = sample['id']
        require(pages['document.html'].citations[sid] == [sample['source']], f'Document citation differs: {sid}')
        require(pages['paragraph.html'].citations[sid] == ['evidence.html#'+x for x in sample['para_evidence_ids']], f'Paragraph citations differ: {sid}')
    local_links = 0
    for name,page in pages.items():
        for href in page.links:
            url = urlsplit(href)
            require(url.scheme in ('','https'), f'Unexpected link scheme: {href}')
            if url.scheme:
                continue
            local_links += 1
            target = (ROOT/unquote(url.path)).resolve() if url.path else ROOT/name
            require(target.is_relative_to(ROOT) and target.is_file(), f'Missing local link: {name}: {href}')
            if url.fragment:
                require(target.name in pages and unquote(url.fragment) in pages[target.name].ids, f'Broken anchor: {name}: {href}')
    revision = check_revision(repo)
    return {'revision':revision,'samples':len(samples),'git_reports':len(reports),'source_body_versions':len(evidence),
            'paired_output_and_context':'12/12 byte-for-byte text equality in both exhibits',
            'local_links_checked':local_links,'html_pages':sorted(pages),'semantic_validation':'no automated semantic classification; Codex initial labels pending independent human review'}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write-receipts', type=Path, metavar='NEW_DIRECTORY',
                        help='write a new receipt directory outside this bundle; never overwrite records')
    args = parser.parse_args(argv)
    record = {'checked_at_utc': datetime.now(timezone.utc).isoformat()}
    try:
        if args.write_receipts is not None:
            destination = args.write_receipts.resolve()
            require(not destination.is_relative_to(ROOT.resolve()), 'Receipts must be outside the bundle')
            require(not destination.exists(), 'Receipt destination already exists')
        record.update(check())
        record['status'] = 'passed'
    except (ValueError, OSError, KeyError, TypeError, IndexError) as exc:
        record.update({'status': 'failed', 'error': str(exc)})
    if args.write_receipts is not None and record['status'] == 'passed':
        destination.mkdir(parents=True, exist_ok=False)
        text = json.dumps(record, ensure_ascii=False, indent=2) + '\n'
        (destination / 'validation.json').write_text(text, encoding='utf-8')
        (destination / 'VALIDATION.md').write_text(
            '# 离线材料验收\n\n' + '```json\n' + text + '```\n\n'
            '核对原冻结材料与 S03 修订、原始报告、展示、链接和交付哈希。'
            '不判定引用语义，不替代人工复核。\n', encoding='utf-8')
    print(json.dumps(record, ensure_ascii=False, indent=2))
    return 0 if record['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
