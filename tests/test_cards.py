import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from review import cards, providers, sources
from review.server import App

QUOTE = "The baseline scored 25% and the new model scored 50%."
PAPER = {"id": "p1", "url": "https://example.test/p1", "title": "Comparing two methods", "abstract": QUOTE}


def slides(count=5):
    return [
        {
            "en": f"Comparison of method {i}",
            "ru": f"Сравнение метода {i}",
            "quote": QUOTE,
            "section": "comparison",
            "heading": {"ru": "Как изменился результат?", "en": "How did the result change?"},
            "diagram": "compare",
            "chart": True,
            "labels": {"ru": ["Базовая", "Новая"], "en": ["Baseline", "New"]},
            "details": {"ru": ["Оценка 25%", "Оценка 50%"], "en": ["Score 25%", "Score 50%"]},
        }
        for i in range(count)
    ]


class ReadingGuides(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.app = App(Path(root.name) / "store.sqlite")
        self.addCleanup(self.app.pool.shutdown)
        self.addCleanup(self.app.cards.pool.shutdown)
        self.options = {
            "language": "en",
            "cards": {"provider": "codex", "model": "test", "reasoningEffort": "high"},
        }
        self.project = self.app.new_project({"title": "Test", **self.options})["id"]
        self.body = {"project": self.project, "paper": PAPER["id"]}
        with self.app.store.db() as db:
            self.config = self.app.store.project(db, self.project)
        mock = patch.object(providers, "run_model", return_value=json.dumps({"slides": slides()}))
        self.model = mock.start()
        self.addCleanup(mock.stop)

    def drain(self):
        self.app.cards.pool.submit(lambda: None).result(timeout=5)
        return self.app.cards.get(self.project, PAPER["id"])

    def test_long_pdf_includes_later_results_and_does_not_splice_quotes(self):
        blocks = [{"text": "Introduction " * 120} for _ in range(13)]
        blocks[10] = {"text": "Results of comparison experiments. " + QUOTE}
        source = cards.source_text({"kind": "fulltext", "blocks": blocks}, PAPER["title"])
        self.assertIn(QUOTE, source)
        self.assertLessEqual(len(source), 12000)
        self.model.return_value = json.dumps({"slides": slides()})
        with self.assertRaisesRegex(cards.GuideError, "unmatched_quote"):
            cards.generate(self.options["cards"], PAPER["title"], QUOTE.replace(" and ", "\n\nand "))

    def test_failed_image_provider_does_not_drop_text(self):
        with self.app.store.db() as db:
            self.app.store.put_paper(db, self.project, PAPER)
        settings = {**self.config["settings"], "autoPhotos": True}
        with self.app.store.db() as db:
            db.execute("UPDATE projects SET settings=?", (json.dumps(settings),))
        with patch.object(providers, "card_photos", side_effect=providers.ProviderError("offline")):
            self.app.post("/api/card", self.body)
            data = self.drain()
        self.assertTrue(data["photoFailed"])
        self.assertEqual(data["state"], "ready")
        self.assertEqual(data["slides"], slides())

    def test_partial_or_malformed_guides_are_salvaged_locally(self):
        rows = slides(8)
        rows[0]["quote"] = f"“{QUOTE}”"
        rows[1]["heading"]["en"] = "Неверный язык"
        rows[1]["details"]["ru"][0] = "Оценка 99%"
        rows[2]["details"]["en"].pop()
        rows[3]["diagram"] = "unknown"
        rows[5]["quote"] = "Invented measurements"
        rows[6]["ru"] = "English instead of Russian"
        rows[7] = rows[0]
        self.model.return_value = json.dumps({"slides": rows})
        valid = cards.generate(self.options["cards"], PAPER["title"], QUOTE)["slides"]
        self.assertEqual(len(valid), 5)
        self.assertEqual(valid[0], slides()[0])
        self.assertNotIn("heading", valid[1])
        self.assertNotIn("details", valid[1])
        self.assertNotIn("details", valid[2])
        self.assertEqual(valid[3]["diagram"], "group")
        self.assertNotIn("chart", valid[3])
        self.model.assert_called_once()

    def test_separate_card_route_for_builtin_search_and_pdf_import(self):
        with patch.object(sources, "discover", return_value=([PAPER], [], [])):
            self.app.discover(self.project, self.config, {}, Mock())
        ready = self.drain()
        self.assertEqual(ready["state"], "ready")
        self.assertEqual(ready["sourceKind"], "abstract")
        self.assertEqual(self.model.call_args.args[0]["provider"], "codex")
        self.assertEqual(self.model.call_args.args[0]["reasoningEffort"], "high")
        self.app.post("/api/decision", {**self.body, "status": "include"})
        with self.app.store.db() as db:
            revision = self.app.store.revision(db, self.project)
            paper = self.app.store.paper(db, self.project, PAPER["id"])
            # Legacy 0.3.11 guides had no provenance.
            db.execute("UPDATE reading_guides SET data=json_remove(data,'$.sourceKind','$.sourceVersion')")
        pdf = {
            "kind": "fulltext",
            "url": PAPER["url"],
            "blocks": [{"id": "a", "text": QUOTE + " Appendix."}],
        }
        with patch.object(sources, "import_arxiv_text", return_value=pdf):
            self.app.import_missing(self.project, [(paper, None)], [(paper, None)], revision)
        self.assertEqual(self.drain(), ready)
        self.model.assert_called_once()
        self.app.post("/api/source", {**self.body, "text": "A revised excerpt."})
        self.assertEqual(self.drain()["state"], "absent")

    def test_pending_regeneration_survives_exclusion_or_an_interrupted_application(self):
        with self.app.store.db() as db:
            self.app.store.put_paper(db, self.project, PAPER)
        self.app.post("/api/card", self.body)
        previous = self.drain()
        with patch.object(self.app.cards.pool, "submit") as submit:
            self.app.post("/api/card", {**self.body, "regenerate": True})
            self.app.post("/api/card", {**self.body, "regenerate": True})
            submit.assert_called_once()
            self.app.post("/api/decision", {**self.body, "status": "exclude"})
            self.app.cards.run(submit.call_args.args[1])
        self.assertEqual(self.drain(), previous)
        with self.app.store.db() as db:
            db.execute("UPDATE reading_guides SET state='running'")
        restored = cards.CardQueue(self.app.store)
        self.addCleanup(restored.pool.shutdown)
        self.assertEqual(
            restored.get(self.project, PAPER["id"]), {**previous, "regenerateError": "interrupted"}
        )
        self.model.assert_called_once()

    def test_retry_keeps_confirmed_slides_and_regeneration_is_explicit(self):
        with self.app.store.db() as db:
            self.app.store.put_paper(db, self.project, PAPER)
        rows = slides()
        rows[-1]["quote"] = "unsupported"
        self.model.return_value = json.dumps({"slides": rows})
        self.app.post("/api/card", self.body)
        partial = self.drain()
        self.assertEqual(partial["error"], "unmatched_quote")
        self.assertEqual(partial["slides"], slides(4))
        self.assertEqual(partial["sourceKind"], "abstract")
        self.model.return_value = json.dumps({"slides": slides()})
        self.app.post("/api/card", self.body)
        self.assertEqual(self.drain()["state"], "ready")
        self.app.post("/api/card", self.body)
        self.assertEqual(self.drain()["state"], "ready")
        self.assertEqual(self.model.call_count, 2)
        self.model.return_value = "malformed"
        self.app.post("/api/card", {**self.body, "regenerate": True})
        previous = self.drain()
        self.assertEqual(previous["state"], "ready")
        self.assertEqual(previous["regenerateError"], "invalid_json")
        self.assertEqual(previous["slides"], slides())
        self.app.post(
            "/api/settings",
            {
                "project": self.project,
                **self.options,
                "cards": {"provider": "opencode", "model": "demo/test"},
            },
        )
        self.model.return_value = json.dumps({"slides": slides(7)})
        self.app.post("/api/card", {**self.body, "regenerate": True})
        self.assertEqual(self.drain()["slides"], slides(7))
        self.assertEqual(self.model.call_args.args[0]["provider"], "opencode")
