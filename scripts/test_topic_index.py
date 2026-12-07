import json
import unittest
from pathlib import Path

from topic_index import topic_projections


class TopicProjectionTest(unittest.TestCase):
    def test_published_topics_match_their_card_and_detail_projections(self):
        root = Path(__file__).resolve().parents[1] / "public" / "word-reports"
        index = json.loads((root / "topics.json").read_bytes())
        directory, details = topic_projections(index)
        message = "Run python scripts/topic_index.py after editing topics.json"
        self.assertEqual(directory, json.loads((root / "topics-directory.json").read_bytes()), message)
        for topic_id, detail in details.items():
            with self.subTest(topic=topic_id):
                self.assertEqual(detail, json.loads((root / "topic-data" / f"{topic_id}.json").read_bytes()), message)
                self.assertEqual(len(detail["topics"]), 1)
        self.assertTrue(all("entries" not in card and "report" not in card for card in directory["topics"]))


if __name__ == "__main__":
    unittest.main()
