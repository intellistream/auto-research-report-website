"""The live SpecDec topic must remain independent of archived publications."""
import json
from copy import deepcopy
from datetime import date, timedelta
from pathlib import Path
import unittest

from specdec_curation import sync

ROOT = Path(__file__).resolve().parents[1]
ARCHIVE = ROOT / "public/word-reports"


class SpecDecLivingTopic(unittest.TestCase):
    def setUp(self):
        self.index = json.loads((ARCHIVE / "topics.json").read_text(encoding="utf-8"))
        self.topic = next(t for t in self.index["topics"] if t["id"] == "speculative-decoding")

    def test_retired_publications_and_preserved_baseline(self):
        for field in ("report", "survey", "academicPaper"):
            self.assertNotIn(field, self.topic)
        self.assertFalse((ARCHIVE / "topic-papers/speculative-decoding").exists())
        version = self.topic["archivedSurvey"]["reportVersion"]
        frozen = ARCHIVE / "topic-reports/speculative-decoding" / version
        self.assertTrue((frozen / "manifest.json").is_file())
        self.assertTrue((frozen / "report.json").is_file())
        self.assertEqual(json.loads((frozen / "report.json").read_text(encoding="utf-8"))["version"], version)
        self.assertFalse((ROOT / "topics/speculative-decoding/weekly").exists())
        self.assertFalse((ROOT / "topics/speculative-decoding/survey.json").exists())
        baseline = self.topic["candidateBaseline"]
        self.assertEqual(len(set(baseline)), 105)
        self.assertTrue(set(baseline) <= {row["workId"] for row in self.topic["entries"]})

    def test_daily_report_intake_without_survey_or_weekly_files(self):
        day = (date.fromisoformat(self.topic["coverage"]["lastDay"]) + timedelta(days=1)).isoformat()
        version = "f" * 64
        work_id = "github:vllm-project/vllm#999999999"
        title = "Dynamic speculative verification"
        record = {"day": day, "version": version, "workId": work_id,
                  "stage": "speculative", "title": title, "number": "1"}
        incoming = {"day": day, "sha256": version, "sections": [{"blocks": [
            {"kind": "entry", "workId": work_id, "title": title, "number": "1", "paragraphs": []}
        ]}]}
        updated, added = sync(deepcopy(self.index), {"days": {day: {"current": version}}},
                              {"entries": [record]}, ARCHIVE, incoming=incoming)
        topic = next(t for t in updated["topics"] if t["id"] == self.topic["id"])
        self.assertEqual([row["workId"] for row in added], [work_id])
        self.assertEqual(topic["candidateBaseline"], self.topic["candidateBaseline"])
        self.assertEqual(topic["counts"]["total"], len(self.topic["entries"]) + 1)
        self.assertEqual(topic["coverage"]["lastDay"], day)
        self.assertEqual(topic["entries"][0]["version"], version)
        self.assertEqual(topic["archivedSurvey"], self.topic["archivedSurvey"])
        for field in ("report", "survey", "academicPaper"):
            self.assertNotIn(field, topic)
        self.assertEqual([t for t in updated["topics"] if t["id"] != topic["id"]],
                         [t for t in self.index["topics"] if t["id"] != topic["id"]])


if __name__ == "__main__":
    unittest.main()
