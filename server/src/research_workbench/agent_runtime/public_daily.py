"""Search the same reviewed, current daily report snapshots served by the website."""

import re

from ..blocking import drain_thread
from ..public_content_source import PublicSourceResolver, SourceResolutionError
from ..public_daily_index import Constraints, daily_entries
from ..report_release import ReleaseValidationError, verify_file


class PublishedDailySearch:
    def __init__(self, website):
        self.website = website
        self.resolver = PublicSourceResolver(website, live_manager=lambda: website.live_reports)

    async def __call__(self, query):
        return await drain_thread(self.search, query)

    def search(self, query, *, expansions=(), cancelled=None):
        coverage = dict(
            status="unavailable",
            reportCount=0,
            firstDay=None,
            lastDay=None,
            url="/#/reports",
            message="公开日报目录暂不可用，请打开公开日报页面查看，或稍后重试。",
        )

        try:
            with self.resolver.snapshot(with_reader=True) as (root, files, reader):
                catalog = self.resolver.read_document(root, files, "word-reports/catalog.json")
                days = sorted(
                    day for day in catalog["days"] if re.fullmatch(r"\d{4}-\d{2}-\d{2}", day)
                )
                coverage.update(
                    status="ready",
                    reportCount=len(days),
                    firstDay=days[0] if days else None,
                    lastDay=days[-1] if days else None,
                    message="检索范围为本站当前已发布的公开日报；无命中时可按日期打开日报核对。",
                )
                prepared = getattr(getattr(reader, "search", None), "daily", {})
                hits = self._rank(
                    (query, *expansions), days, catalog, coverage, root, files, prepared, cancelled
                )
                # Projected rows are usable only while the source bytes still match.
                for name in {row.pop("_path") for row in hits}:
                    if name in prepared:
                        try:
                            verify_file(root, name, files[name])
                        except ReleaseValidationError:
                            raise SourceResolutionError("artifact_mismatch") from None
                if coverage["status"] == "partial":
                    coverage["message"] = (
                        "本次只检索了部分已发布日报，请指定日期缩小范围，或打开公开日报页面查看。"
                    )
                return dict(results=hits, coverage=coverage)
        except TimeoutError:
            raise
        except (OSError, ValueError, KeyError, TypeError, StopIteration) as exc:
            # Missing data is an outage. Preserve integrity errors so the caller
            # discards the lane rather than publishing a successful empty scan.
            if (
                cancelled is not None
                and isinstance(exc, SourceResolutionError)
                and exc.code != "source_unavailable"
            ):
                raise
            coverage.update(
                status="unavailable",
                message="公开日报目录或文件暂不可用，请打开公开日报页面查看，或稍后重试。",
            )
            return dict(results=[], coverage=coverage)

    @staticmethod
    def _matcher(query):
        constraints = Constraints.parse(query)
        dates, pr = constraints.dates, constraints.pulls
        words = set(re.findall(r"[a-z][a-z0-9_-]*", query.casefold())) - {
            "pr",
            "the",
            "and",
            "from",
            "in",
            "of",
            "please",
            "search",
            "report",
        }
        for word, alias in {"prefill": "预填", "decode": "解码", "kv": "键值"}.items():
            if word in words:
                words.add(alias)
        # Strip question scaffolding before CJK bigram matching; retaining
        # generic words such as 资料 would make unrelated questions match.
        scaffold = (
            "请帮我",
            "公开日报",
            "来源链接",
            "相关资料",
            "相关内容",
            "有没有",
            "查询",
            "检索",
            "搜索",
            "查找",
            "找一下",
            "告诉我",
            "相关",
            "关于",
            "标题",
            "日期",
            "资料",
            "内容",
            "请",
            "从",
            "中",
            "的",
            "在",
            "里",
        )
        content = re.sub("|".join(sorted(scaffold, key=len, reverse=True)), " ", query)
        chinese = re.findall(r"[\u3400-\u9fff]{2,}", content)
        date_only = bool(dates) and not words and not chinese and not pr

        def score_entry(entry):
            if not constraints.includes(entry.work):
                return -1
            haystack = entry.searchable
            score = sum(word in haystack for word in words)
            score += sum(
                part in haystack
                or (
                    len(part) > 2
                    and sum(part[index : index + 2] in haystack for index in range(len(part) - 1))
                    / (len(part) - 1)
                    >= 0.6
                )
                for part in chinese
            )
            if not pr and not score and not date_only:
                return -1
            return score + (100 if pr else 0)

        return dates, score_entry

    def _rank(self, queries, days, catalog, coverage, root, files, prepared, cancelled):
        matchers = [self._matcher(term) for term in queries]
        hits, consumed = [], 0
        selected = [
            day for day in reversed(days) if any(not dates or day in dates for dates, _ in matchers)
        ]
        for day in selected[:366]:
            if cancelled is not None and cancelled.is_set():
                raise TimeoutError
            published = catalog["days"][day]
            version = next(
                row for row in published["versions"] if row["sha256"] == published["current"]
            )
            name = "word-reports/" + version["path"]
            if not name.startswith("word-reports/" + day + "/"):
                raise ValueError("invalid report path")
            consumed += files[name]["size"]
            if consumed > 64 * 1024 * 1024:
                coverage["status"] = "partial"
                break
            entries = prepared.get(name)
            if entries is None:
                entries = daily_entries(self.resolver.read_document(root, files, name))
            for entry in entries:
                score = max(match(entry) for dates, match in matchers if not dates or day in dates)
                if score < 0:
                    continue
                hits.append(
                    dict(
                        title=entry.title,
                        day=day,
                        text=entry.text,
                        url=entry.url,
                        reportUrl=f"/#/reports/{day}?section={entry.number}",
                        resourceId=f"public-daily:{day}:{published['current']}:{entry.number}",
                        version=published["current"],
                        score=score,
                        _path=name,
                    )
                )
        if len(selected) > 366:
            coverage["status"] = "partial"
        hits.sort(key=lambda hit: (hit["score"], hit["day"], hit["resourceId"]), reverse=True)
        return hits[:10]
