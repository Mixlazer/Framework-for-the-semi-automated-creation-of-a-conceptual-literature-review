import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from review import cards, figures, providers, sources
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


class Illustrations(unittest.TestCase):
    def setUp(self):
        for cached in (figures._index, figures.image):
            cached.cache_clear()
            self.addCleanup(cached.cache_clear)

    def test_only_same_paper_complete_illustrations_and_caption(self):
        page = b"""
        <figure class="ltx_table"><img src="1234.56789v3/t.png"><figcaption>Figure 5: Table</figcaption></figure>
        <figure class="ltx_figure"><img src="//example.test/a.png"><figcaption>Figure 4: Offsite</figcaption></figure>
        <figure class="ltx_figure"><img src="1234.56788v3/a.png"><figcaption>Figure 3: Other</figcaption></figure>
        <figure class="ltx_figure" id="S2.F1"><img src="1234.56789v3/a.png"><img src="1234.56789v3/b.svg">
        <figcaption><span>Figure 1:</span> This &amp; <em>that</em>.</figcaption></figure>
        <figure class="ltx_figure"><img src="1234.56789v3/x.svg"><figcaption>Figure 2: Unsafe</figcaption></figure>"""
        with patch.object(
            figures,
            "fetch",
            side_effect=[page, b"\x89PNG\r\n\x1a\n", b"<svg></svg>", b"<svg><script/></svg>"],
        ) as get:
            self.assertEqual(figures.index("../../html/1234.56789"), [])
            items = figures.for_card("1234.56789")["figures"]
            self.assertEqual(get.call_count, 4)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["caption"], "This & that.")
        self.assertEqual(items[0]["url"], "https://arxiv.org/html/1234.56789v3#S2.F1")
        self.assertEqual(len(items[0]["images"]), 2)
        self.assertTrue(items[0]["images"][1].startswith("data:image/svg+xml;base64,"))
        parser = figures.Illustrations("1234.56789v2")
        parser.feed(page.decode())
        self.assertEqual(parser.items, [])

    def test_html_excerpts_use_visible_math_and_exclude_references(self):
        passage = "The proposed method stores matrix Z in place of all intermediate activations."
        math = passage.replace(" Z ", " <math><mi>Z</mi><annotation>Z</annotation></math> ")
        html = (
            f'<article><p class="ltx_p">{math}</p>'
            + "".join(
                f'<figure class="ltx_figure"><img src="2401.12345v1/{n}.png"><figcaption>Figure {n}: Graph {n}</figcaption></figure>'
                for n in range(1, 7)
            )
            + '<section class="ltx_bibliography"><p class="ltx_p">'
            + passage * 3
            + "</p></section></article>"
        )
        with patch.object(figures, "fetch", return_value=html.encode()) as fetch:
            items, excerpts = figures.material("2401.12345")
            self.assertEqual(excerpts, [passage])
            self.assertEqual([item["number"] for item in items], [1, 2, 3, 4])
            self.assertEqual(items, figures.index("2401.12345"))
            fetch.assert_called_once()

    def test_failed_fetch_does_not_break_cards_or_cache_timeout(self):
        with patch.object(figures, "fetch", side_effect=[TimeoutError(), b"<article>"]) as get:
            self.assertEqual(figures.for_card("1234.56789"), {"figures": []})
            figures.index("1234.56789")
            self.assertEqual(get.call_count, 2)


class ReadingGuides(unittest.TestCase):
    def test_figures_are_bound_to_matching_source_quotes_once(self):
        rows = slides(7)
        rows[0]["figure"] = 1
        rows[1].update(figure=1, quote="Architecture of the model")
        rows[2]["figure"] = 2
        rows[3]["figure"] = 1
        rows[4].update(figure=3, quote="An invented caption")
        self.model.return_value = json.dumps({"slides": rows})
        item = {"number": 1, "caption": "Architecture of the model", "assets": ["not a model input"]}
        result = cards.generate(self.options["cards"], PAPER["title"], QUOTE, [item])
        self.assertEqual([s.get("figure") for s in result["slides"]], [None, 1, None, None, None, None])
        self.assertIn(item["caption"], self.model.call_args.args[1])
        self.assertNotIn(item["assets"][0], self.model.call_args.args[1])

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

    def test_arxiv_body_can_supply_missing_abstract(self):
        with self.app.store.db() as db:
            self.app.store.put_paper(db, self.project, {**PAPER, "arxiv": "2401.12345", "abstract": ""})
        with patch.object(figures, "material", return_value=([], [QUOTE])):
            self.app.post("/api/card", self.body)
            result = self.drain()
        self.assertTrue(result["articleExcerpts"])
        self.assertEqual(result["state"], "ready")
        self.assertEqual(cards.suggested_slides((QUOTE + " ") * 20), 5)

    def test_long_guide_draws_on_arxiv_body_with_one_bilingual_request(self):
        paper = {**PAPER, "arxiv": "2401.12345", "abstract": QUOTE}
        with self.app.store.db() as db:
            self.app.store.put_paper(db, self.project, paper)
        excerpts = [
            " ".join(
                f"Experiment {n} compared baseline {j} under fixed memory constraints." for j in range(4)
            )
            for n in range(12)
        ]
        guide = slides(14)
        guide[2].update(
            quote=excerpts[-1].strip(), ru="Подробное объяснение. " * 12, en="Detailed explanation. " * 12
        )
        self.model.return_value = json.dumps({"slides": guide})
        with patch.object(figures, "material", return_value=([], excerpts)):
            self.app.post("/api/card", self.body)
            result = self.drain()
        self.assertTrue(result["articleExcerpts"])
        self.assertEqual(len(result["slides"]), 14)
        self.assertGreater(len(result["slides"][2]["ru"]), 180)
        payload = json.loads(self.model.call_args.args[1].split("Paper JSON:\n")[-1])
        self.assertEqual(payload["suggestedSlides"], 14)
        self.assertIn(QUOTE, payload["source"])
        self.assertIn(excerpts[-1], payload["source"])
        self.model.assert_called_once()
        with self.app.store.db() as db:
            self.assertEqual(self.app.store.source(db, self.project, paper)["kind"], "abstract")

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
        self.model.return_value = json.dumps({"slides": slides(5)})
        self.app.post("/api/card", {**self.body, "regenerate": True})
        kept = self.drain()
        self.assertEqual(kept["slides"], slides(7))
        self.assertEqual(kept["regenerateError"], "shorter")
