"""Offline regression checks for desktop search and review generation."""

import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, get_ident
from unittest.mock import Mock, patch

from review import knowledge, literature, sources
from review.server import App


def papers(start, count):
    return [
        {"id": f"p{i}", "title": f"Paper {i}", "url": f"https://example.test/{i}", "s2": str(i)}
        for i in range(start, start + count)
    ]


class PipelineTests(unittest.TestCase):
    def test_agent_search_budget_covers_repeated_calls_and_citations(self):
        progress = Mock()
        session = literature.Literature([], progress)
        links = [{"source": "p1", "target": f"p{i}"} for i in (49, 50)]
        with patch.object(
            sources, "discover", side_effect=[(papers(0, 40), [], []), (papers(39, 30), links, [])]
        ):
            session.call("search_papers", {"query": "example", "limit": 40})
            result = session.call("trace_citations", {"id": "p1"})
            self.assertEqual(len(session.papers), 50)
            self.assertEqual([e["target"] for e in result["links"]], ["p49"])
            with self.assertRaisesRegex(ValueError, "budget"):
                session.call("search_papers", {"query": "more"})
        with self.assertRaises(ValueError):
            sources.search_options({"limit": 51})
        with patch.object(sources, "search_alphaxiv", return_value=papers(0, 80)):
            hits, _, _ = sources.discover(["topic"], [], Mock(), catalog="alphaXiv")
            self.assertEqual(len(hits), 50)

    def test_builtin_citation_expansion_shares_candidate_budget(self):
        with TemporaryDirectory() as tmp:
            app = App(Path(tmp) / "db.sqlite")
            self.addCleanup(app.pool.shutdown)
            self.addCleanup(app.cards.pool.shutdown)
            project = app.new_project({"title": "Topic", "language": "en"})["id"]
            with app.store.db() as db:
                config = app.store.project(db, project)

            def discover(queries, anchors, progress):
                batch = papers(0 if queries else 100, 60)
                self.assertTrue(queries or anchors)
                progress(65, batch=batch)
                return batch, [], []

            with (
                patch.object(sources, "discover", side_effect=discover) as search,
                patch.object(knowledge, "rank_discovery", wraps=knowledge.rank_discovery) as rank,
            ):
                result = app.discover(project, config, {}, Mock(), expand=True)
                self.assertEqual(search.call_count, 2)
                self.assertEqual(len(rank.call_args.args[0]), 50)
                self.assertLessEqual(result["added"], 30)

    def test_parallel_review_preserves_corpus_order_and_verification_scope(self):
        quote = "Count the evidence carefully"
        source = {"blocks": [{"id": "a", "text": quote}], "kind": "fulltext", "url": "https://example.test"}
        pairs = [({**p, "status": "include"}, source) for p in papers(0, 10)]
        extract_pair = Barrier(2, timeout=5)
        verify_pair = Barrier(2, timeout=5)
        caller = get_ident()
        stages = []

        def progress(stage, percent, **details):
            self.assertEqual(get_ident(), caller)
            self.assertTrue(details["activity"])
            self.assertLessEqual(details["checked"], details["total"])
            stages.append((stage, percent))

        def generate(_route, instruction, data, _lang, *, cwd):
            self.assertIsNone(cwd)
            if instruction.startswith(knowledge.PROMPTS["extract"]):
                extract_pair.wait()
                return {"claims": [{"block": "a", "quote": quote, "claim": data["title"]}]}
            if instruction.startswith(knowledge.PROMPTS["verify"]):
                verify_pair.wait()
                return {"verdicts": [{"id": c["id"], "status": "supported"} for c in data["claims"]]}
            if instruction.startswith(knowledge.PROMPTS["synthesize"]):
                self.assertEqual([c["paper"] for c in data["claims"]], [p["id"] for p, _ in pairs])
                return {
                    "concepts": [{"id": "a", "title": "Count", "definition": quote, "claims": ["p0:1"]}]
                }
            self.assertTrue(instruction.startswith(knowledge.PROMPTS["audit"]))
            return {"concepts": ["a"]}

        config = {"question": "Count?", "title": "Count", "settings": {}, "language": "en"}
        review = knowledge.review_with_models(
            config, pairs, {}, {"provider": "api"}, progress, generate=generate
        )
        self.assertEqual(review["inspected"], [p["id"] for p, _ in pairs])
        self.assertEqual(stages, sorted(stages, key=lambda s: s[1]))

    def test_pdf_helper_runs_without_console(self):
        with (
            patch.object(sources.shutil, "which", return_value="pdftotext"),
            patch.object(sources, "read_http_bytes", return_value=b"%PDF-test"),
            patch.object(sources.subprocess, "run", return_value=Mock(stdout=b"Imported")) as run,
        ):
            source = sources.import_arxiv_text({"arxiv": "2412.00001v1"})
            self.assertEqual(source["blocks"][0]["text"], "Imported")
            self.assertEqual(
                run.call_args.kwargs["creationflags"], subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            )

    def test_open_access_lookup_is_limited_to_trusted_pdf_hosts(self):
        record = {
            "locations": [
                {"is_oa": True, "pdf_url": "https://unrelated.invalid/x.pdf"},
                {"is_oa": False, "pdf_url": "https://aclanthology.org/private.pdf"},
                {"is_oa": True, "pdf_url": "https://aclanthology.org/paper.pdf"},
            ]
        }
        with (
            patch.object(sources, "alex_request", return_value=record),
            patch.object(sources, "s2_request", side_effect=OSError),
            patch.object(sources, "import_pdf", return_value={"kind": "fulltext"}) as fetch,
        ):
            self.assertEqual(sources.import_full_text({"doi": "10.1234/abc"})["kind"], "fulltext")
            fetch.assert_called_once_with("https://aclanthology.org/paper.pdf")

    def test_incomplete_upload_is_not_accepted_as_full_text(self):
        with self.assertRaises(ValueError):
            sources.pdf_source(b"this is not a PDF", "https://example.test")
        with patch.object(sources, "pdf_text", return_value="   "), self.assertRaises(ValueError):
            sources.pdf_source(b"%PDF-test", "https://example.test")
