import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep
from unittest.mock import patch
from urllib.error import HTTPError

from review import agents, cards, knowledge, providers, sources
from review.ontology import finish_ontology
from review.server import App, Server
from review.store import Store, source_blocks

QUOTE = "Controlled evidence prevents repeated false answers"
PAPER = "https://example.test/confirmed"


class MockModel(BaseHTTPRequestHandler):
    def send(self, value):
        data = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        model = "search-fixture" if self.path.startswith("/find/") else "verify-fixture"
        self.send({"data": [{"id": model}]})

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = data["messages"][0]["content"]
        instruction, payload = prompt.split("\nInput JSON:\n", 1)
        payload = json.loads(payload)
        label = "Проверка свидетельств" if "field in Russian" in instruction else "Evidence verification"
        self.server.calls.append((self.path, data["model"], instruction, payload))
        if "Rank bibliographic candidates" in instruction:
            result = {
                "papers": [{"id": p["id"], "summary": label, "reason": label} for p in payload["papers"]]
            }
        elif "bibliographic queries" in instruction:
            result = {"queries": ["verification factual reliability"]}
        elif "Read every supplied block" in instruction:
            result = {
                "claims": [
                    {
                        "block": payload["blocks"][0]["id"],
                        "quote": QUOTE,
                        "claim": label,
                        "limits": label,
                        "type": "finding",
                    },
                    {
                        "block": payload["blocks"][0]["id"],
                        "quote": "Fabricated quote from another imagined paper",
                        "claim": label,
                    },
                ]
            }
        elif "Independently check" in instruction:
            result = {
                "verdicts": [
                    {"id": p["id"], "status": "supported", "reason": label} for p in payload["claims"]
                ]
            }
        elif "Build a conceptual review" in instruction:
            result = {
                "title": label,
                "intro": label,
                "concepts": [
                    {
                        "id": "verification",
                        "title": label,
                        "definition": label,
                        "detail": "A verified measurement.",
                        "nuance": "Evidence applies to this sample.",
                        "claims": [payload["claims"][0]["id"]],
                    },
                    {
                        "id": "fabricated",
                        "title": "Fabricated",
                        "definition": "No valid origin",
                        "claims": ["unknown"],
                    },
                ],
                "edges": [
                    {
                        "source": "verification",
                        "target": "fabricated",
                        "label": "invalid",
                        "claims": ["unknown"],
                    }
                ],
            }
        elif "Review the synthesized" in instruction:
            result = {"concepts": ["verification"], "edges": [], "intro": label}
        else:
            result = {"answer": label + " [1]", "citations": [1]}
        self.send({"choices": [{"message": {"content": json.dumps(result, ensure_ascii=False)}}]})

    def log_message(self, *_):
        pass


class ReviewTests(unittest.TestCase):
    def test_undo_restores_current_legacy_review_only_for_unchanged_sources(self):
        store = Store(self.path)
        with store.db() as db:
            paper = next(p for p in store.papers(db, 1) if p["status"] == "include")
            self.assertFalse(store.review(db, 1, "ru")["stale"])
            store.decide(db, 1, paper["id"], "exclude", "")
            self.assertTrue(store.review(db, 1, "ru")["stale"])
            store.undo(db, 1)
            self.assertFalse(store.review(db, 1, "ru")["stale"])
            store.decide(db, 1, paper["id"], "exclude", "")
            excluded = store.paper(db, 1, paper["id"])
            store.save_source(
                db, 1, excluded, {"kind": "excerpt", "url": paper["url"], "blocks": source_blocks(QUOTE)}
            )
            store.undo(db, 1)
            self.assertTrue(store.review(db, 1, "ru")["stale"])

    def test_reading_guide_uses_saved_source_and_project_language(self):
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        body = {"project": 1, "paper": "arxiv:2610.22138"}
        with app.store.db() as db:
            paper = app.store.paper(db, 1, body["paper"])
            app.store.save_source(
                db, 1, paper, {"kind": "excerpt", "url": paper["url"], "blocks": source_blocks(QUOTE)}
            )
        slides = [f"Вопрос {i}?" for i in range(5)]
        with patch.object(providers, "generate", return_value={"slides": slides}) as model:
            self.assertEqual(app.post("/api/slides", body)["slides"], slides)
            self.assertEqual(model.call_args.args[2]["text"], QUOTE)
            self.assertEqual(model.call_args.args[3], "ru")
        with (
            patch.dict("os.environ", REVIEW_CARD_API_KEY="fixture"),
            patch.object(
                providers, "request_json", return_value={"data": [{"b64_json": "test"}]}
            ) as images,
        ):
            with self.assertRaises(ValueError):
                app.post("/api/photos", {**body, "slides": slides[1:]})
            images.assert_not_called()
            self.assertEqual(app.post("/api/photos", {**body, "slides": slides}), {"image": "test"})
            self.assertIn(paper["title"], images.call_args.args[1]["prompt"])
            self.assertIn("3 columns", images.call_args.args[1]["prompt"])
            long = [f"Question {i}?" for i in range(14)]
            app.post("/api/photos", {**body, "slides": long})
            self.assertIn("4 columns", images.call_args.args[1]["prompt"])
            with self.assertRaises(ValueError):
                app.post("/api/photos", {**body, "slides": [*long, "Extra?"]})

    def test_adaptive_guide_size_and_tag(self):
        self.assertEqual(cards.suggested_slides((QUOTE + ". ") * 120), 5)
        self.assertEqual(cards.suggested_slides(" ".join(f"{QUOTE} {i}." for i in range(100))), 14)
        rows = [
            {
                "en": f"Question {i}?",
                "ru": f"Вопрос {i}?",
                "quote": QUOTE,
                "diagram": "group",
                "labels": {"en": ["Test", "Result"], "ru": ["Тест", "Итог"]},
            }
            for i in range(15)
        ]
        for count in (4, 5, 14, 15):
            raw = json.dumps({"tag": "Evidence quality", "slides": rows[:count]})
            with self.subTest(count=count), patch.object(providers, "run_model", return_value=raw):
                if count in (4, 15):
                    with self.assertRaises(ValueError):
                        cards.generate({"provider": "codex"}, "Verification", QUOTE)
                else:
                    guide = cards.generate({"provider": "codex"}, "Verification", QUOTE)
                    self.assertEqual(len(guide["slides"]), count)
                    self.assertEqual(guide["tag"], "Evidence quality")

    def test_workspace_recovery_backup_and_owner(self):
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        self.addCleanup(app.cards.pool.shutdown)
        created = app.new_project({"title": "Fresh", "language": "ru"})
        project = created["id"]
        folder = Path(created["workspace"])
        index = folder / "index.md"
        index.write_text("reader note", encoding="utf-8")
        item = {"project": project, "identifier": PAPER, "title": "First", "abstract": QUOTE}
        ident = app.post("/api/papers", item)["id"]
        self.assertEqual(next(folder.glob("index-backup-*.md")).read_text(encoding="utf-8"), "reader note")
        self.assertTrue(
            app.post("/api/papers", {**item, "title": "Changed", "confirmUpdate": False})["confirmUpdate"]
        )
        away = folder.with_name("away")
        folder.rename(away)
        status = app.post("/api/decision", {"project": project, "paper": ident, "status": "include"})
        self.assertTrue(status["workspaceWarning"])
        away.rename(folder)
        query = {"project": [str(project)]}
        self.assertFalse(app.get("/api/state", query)["workspaceWarning"])
        self.assertEqual(
            json.loads((folder / "publications.json").read_text(encoding="utf-8"))["papers"][0]["status"],
            "include",
        )
        manifest = folder / "project.json"
        owner = json.loads(manifest.read_text(encoding="utf-8"))
        manifest.write_text(json.dumps({**owner, "workspaceId": "foreign"}), encoding="utf-8")
        before = {p.name: p.read_bytes() for p in folder.iterdir()}
        self.assertTrue(app.post("/api/undo", {"project": project})["workspaceWarning"])
        self.assertTrue(app.get("/api/state", query)["workspaceWarning"])
        self.assertEqual(before, {p.name: p.read_bytes() for p in folder.iterdir()})

    def test_retry_reuses_completed_calls_only_for_same_corpus(self):
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        self.addCleanup(app.cards.pool.shutdown)
        query = {"project": ["1"]}
        app.post(
            "/api/settings",
            {"project": 1, "language": "en", "verify": {"provider": "codex", "model": "test"}},
        )

        def interrupt(*_args, generate, **_kwargs):
            generate({"provider": "codex"}, knowledge.PROMPTS["reconcile"], {"entries": []}, "en")
            raise providers.ProviderError("Timed out", "timeout")

        with (
            patch.object(knowledge, "review_with_models", side_effect=interrupt),
            patch.object(providers, "generate", return_value={"groups": []}) as model,
        ):
            for index in range(3):
                if index == 2:
                    app.post(
                        "/api/decision", {"project": 1, "paper": "arxiv:2610.22138", "status": "include"}
                    )
                key = app.post("/api/jobs", {"project": 1, "kind": "build", "importSources": False})["id"]
                for _ in range(200):
                    latest = app.get("/api/jobs", query)[0]
                    if latest["id"] == key and latest["state"] == "failed":
                        break
                    sleep(0.02)
                self.assertEqual(latest["data"].get("code"), "timeout")
                self.assertEqual(model.call_count, 1 if index < 2 else 2)

    def test_manual_catalog_input(self):
        from review.server import paper_input

        with patch.object(sources, "arxiv_query", return_value=[{"title": "Test"}]) as call:
            paper_input({"identifier": "https://arxiv.org/pdf/1706.03762v2.pdf?ref=x#section"})
            self.assertEqual(call.call_args.args[0]["id_list"], "1706.03762v2")
        with (
            patch.object(sources, "crossref_request", return_value={"message": {}}),
            patch.object(sources, "crossref_paper", return_value={"title": "Test"}),
        ):
            result = paper_input({"identifier": "10.1038/171737a0", "abstract": QUOTE})
            self.assertEqual(result["abstract"], QUOTE)
            self.assertTrue(result["abstractIsExcerpt"])

    def test_agent_card_rejects_bad_quotes_and_uses_updated_source(self):
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        self.addCleanup(app.cards.pool.shutdown)
        app.post(
            "/api/settings",
            {"project": 1, "language": "en", "search": {"provider": "codex", "model": "test"}},
        )
        paper = "arxiv:2610.22138"
        body = {"project": 1, "paper": paper}
        rows = [
            {
                "en": f"Finding {i}",
                "ru": f"Результат {i}",
                "quote": "absent phrase",
                "diagram": "flow",
                "labels": {"en": ["early", "later"], "ru": ["до", "после"]},
            }
            for i in range(11)
        ]

        def drain():
            app.cards.pool.submit(lambda: None).result(timeout=4)
            return app.cards.get(1, paper)

        with (
            patch.object(
                providers, "run_model", side_effect=lambda *_args, **_kwargs: json.dumps({"slides": rows})
            ) as model,
            patch.object(cards.figures, "material", return_value=([], [])),
            patch.object(providers, "card_photos") as images,
        ):
            app.post("/api/card", body)
            self.assertEqual(drain()["state"], "missing")
            model.assert_not_called()
            app.post("/api/source", {**body, "text": QUOTE})
            self.assertEqual(drain()["state"], "failed")
            for row in rows:
                row["quote"] = "Controlled evidence"
            app.post("/api/card", body)
            app.post("/api/card", body)
            self.assertEqual(drain()["state"], "ready")
            self.assertEqual(model.call_count, 2)
            app.post("/api/source", {**body, "text": QUOTE + " added"})
            self.assertEqual(drain()["state"], "ready")
            self.assertEqual(model.call_count, 3)
            images.assert_not_called()
            app.post("/api/decision", {**body, "status": "include"})
            app.post("/api/source", {**body, "text": QUOTE + " after inclusion"})
            self.assertEqual(drain()["state"], "absent")
            app.post("/api/card", body)
            self.assertEqual(drain()["state"], "ready")
            app.post("/api/undo", {"project": 1})
            model.reset_mock()
            app.post(
                "/api/settings",
                {"project": 1, "language": "ru", "search": {"provider": "codex", "model": "test"}},
            )
            self.assertEqual(drain()["slides"][0]["ru"], "Результат 0")
            self.assertEqual(model.call_count, 0)
            with patch.dict("os.environ", REVIEW_CARD_API_KEY="fixture"):
                app.post(
                    "/api/settings",
                    {
                        "project": 1,
                        "language": "ru",
                        "search": {"provider": "codex", "model": "test"},
                        "autoPhotos": True,
                    },
                )
                images.return_value = {"image": "example"}
                app.post("/api/source", {**body, "text": QUOTE + " more"})
                self.assertEqual(drain()["image"], "example")
                images.assert_called_once()
                self.assertEqual(images.call_args.args[2], [row["en"] for row in rows])

    def test_russian_guide_edits_keep_numbers_and_source(self):
        slides = [
            {
                "ru": "Качество parsing 28%",
                "quote": "28%",
                "labels": {"ru": ["parsing", "рост"], "en": ["parsing", "gain"]},
            }
        ]
        for n in (82, 28):
            edits = [{"index": 0, "ru": f"Качество разбора {n}%", "labels": ["разбор", "рост"]}]
            cards.edit_russian(slides, edits)
            self.assertIn("28%", slides[0]["ru"])
        self.assertEqual(slides[0]["labels"]["ru"][0], "разбор")
        self.assertEqual(slides[0]["quote"], "28%")

    def test_native_export_saves_only_to_chosen_path(self):
        target = self.path.parent / "Проверка экспорта.md"
        choices = iter([None, target])
        app = App(self.path, export_picker=lambda: next(choices))
        self.addCleanup(app.pool.shutdown)
        self.assertTrue(app.capabilities()["exportPicker"])
        self.assertEqual(
            app.post("/api/save-export", {"project": 1, "path": str(target)}), {"saved": False}
        )
        self.assertFalse(target.exists())
        self.assertEqual(app.post("/api/save-export", {"project": 1}), {"saved": True})
        self.assertEqual(target.read_bytes(), app.get("/api/export", {}).content.encode())

    def test_typed_graph_keeps_distinct_predicates_and_generalizes_audited_types(self):
        types = [
            {"id": "method", "label": "Method", "parent": "filter"},
            {"id": "filter", "label": "Filter", "parent": "method"},
            {"id": "sketch", "label": "Sketch", "parent": "method"},
            {"id": "metric", "label": "Metric"},
        ]
        claims = [
            {"id": "a", "triple": {"relation": "measures"}},
            {"id": "b", "triple": {"relation": "estimates"}},
        ]
        concepts = [
            {"id": name, "title": name, "definition": name, "classId": kind, "claims": refs}
            for name, kind, refs in (
                ("bloom", "filter", ["a"]),
                ("count-min", "sketch", ["b"]),
                ("error", "metric", ["a", "b"]),
            )
        ]
        edges = [
            {
                "source": source,
                "target": "error",
                "label": predicate,
                "predicate": predicate,
                "claims": [ref],
            }
            for source, predicate, ref in (
                ("bloom", "estimates", "a"),
                ("count-min", "estimates", "b"),
                ("bloom", "measures", "a"),
                ("bloom", "unsupported", "b"),
            )
        ]
        review = knowledge.generated_review(
            {"types": types, "concepts": concepts, "edges": edges}, claims, {"title": "QA"}
        )
        self.assertEqual(len(review["edges"]), 3)
        finish_ontology(
            review,
            {
                "types": [t["id"] for t in types],
                "parents": [
                    {"child": "filter", "parent": "method"},
                    {"child": "method", "parent": "filter"},
                    {"child": "sketch", "parent": "method"},
                ],
            },
        )
        graph = review["ontology"]
        self.assertIsNone(next(row for row in graph["types"] if row["id"] == "method")["parent"])
        self.assertEqual(
            graph["signatures"][0],
            {
                "predicate": "estimates",
                "label": "estimates",
                "domain": "method",
                "range": "metric",
                "support": 2,
                "confidence": 1.0,
            },
        )

    def setUp(self):
        self.dir = TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = Path(self.dir.name) / "review.sqlite"
        store = Store(self.path)
        with store.db() as db:
            store.seed(db)

    def test_first_launch_and_reopening(self):
        path = Path(self.dir.name) / "new.sqlite"
        app = App(path)
        self.addCleanup(app.pool.shutdown)
        self.addCleanup(app.cards.pool.shutdown)
        state = app.get("/api/state", {})
        self.assertIsNone(state["project"])
        self.assertEqual(state["projects"], [])
        self.assertTrue(state["capabilities"]["localProjects"])
        with patch.object(providers, "catalog", return_value={"models": []}) as catalog:
            app.get("/api/catalog", {"provider": ["opencode"]})
            catalog.assert_called_once_with({"provider": "opencode"})
        first = app.new_project({"title": "My topic", "language": "en"})
        self.assertEqual(first["id"], 1)
        store = Store(path)
        with store.db() as db:
            self.assertEqual([p["title"] for p in store.projects(db)], ["My topic"])

    def test_equal_titles_keep_distinct_publications_and_edits(self):
        store = Store(self.path)
        with store.db() as db:
            a = {"id": "manual:a", "title": "Shared title", "url": PAPER, "abstract": "A"}
            b = {**a, "id": "manual:b", "url": "https://example.test/other", "abstract": "B"}
            store.put_paper(db, 1, a)
            store.decide(db, 1, a["id"], "inbox", "Note about A")
            self.assertEqual(store.put_paper(db, 1, b), b["id"])
            self.assertEqual(store.paper(db, 1, a["id"])["abstract"], "A")
            self.assertEqual(store.paper(db, 1, b["id"])["note"], "")
            self.assertTrue(store.snapshot(db, 1)["decisions"][0]["noteOnly"])

    def test_saved_source_pages_keep_the_same_version(self):
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        pid = "arxiv:2509.05396"
        with app.store.db() as db:
            paper = app.store.paper(db, 1, pid)
            original = {
                "kind": "excerpt",
                "url": PAPER,
                "blocks": source_blocks("\n\n".join(map(str, range(20)))),
            }
            app.store.save_source(db, 1, paper, original)
        first = app.get("/api/source", {"paper": [pid]})
        with app.store.db() as db:
            app.store.save_source(db, 1, paper, {**original, "blocks": source_blocks("Replacement")})
        last = app.get("/api/source", {"paper": [pid], "offset": ["12"], "version": [first["version"]]})
        self.assertEqual(last["blocks"], original["blocks"][12:])
        self.assertEqual(last["offset"], 12)
        self.assertEqual(last["total"], 20)

    def test_seed_statuses_and_versions(self):
        store = Store(self.path)
        with store.db() as db:
            data = store.snapshot(db, 1)
            self.assertEqual(len(data["papers"]), 11)
            self.assertEqual(len(data["review"]["concepts"]), 6)
            self.assertTrue(any(e["kind"] == "cites" for e in data["links"]))
            known = {p["id"] for p in data["papers"]}
            self.assertTrue(all({e["source"], e["target"]} <= known for e in data["links"]))
            pid = "arxiv:2610.22138"
            store.decide(db, 1, pid, "exclude", "Scope")
            self.assertFalse(store.review(db, 1, "ru")["stale"])
            store.decide(db, 1, pid, "include", "Core")
            self.assertTrue(store.review(db, 1, "ru")["stale"])
            store.undo(db, 1)
            self.assertEqual(store.paper(db, 1, pid)["status"], "exclude")
            self.assertFalse(store.review(db, 1, "ru")["stale"])
            paper = store.paper(db, 1, "arxiv:2509.05396")
            ident = store.put_paper(db, 1, {**paper, "id": "oa:temp", "arxiv": "2509.05396v2"})
            self.assertEqual(ident, paper["id"])
            self.assertEqual(store.paper(db, 1, ident)["status"], "include")
            first = {"kind": "excerpt", "url": paper["url"], "blocks": source_blocks("Initial passage")}
            second = {**first, "blocks": source_blocks("Revised passage")}
            store.save_source(db, 1, paper, first)
            version = store.source(db, 1, paper)["version"]
            store.save_source(db, 1, paper, second)
            self.assertEqual(store.source(db, 1, paper, version)["blocks"], first["blocks"])
            self.assertEqual(store.source(db, 1, paper)["blocks"], second["blocks"])
            self.assertEqual(len(store.papers(db, 1)), 11)

    def test_graph_search_does_not_expose_excluded_papers(self):
        store = Store(self.path)
        with store.db() as db:
            store.decide(db, 1, "arxiv:2509.05396", "exclude", "Excluded")
            state = store.snapshot(db, 1)
            result = knowledge.graph_search(
                "wrong consensus", state["project"], state["review"], state["papers"], state["links"]
            )
            self.assertTrue(result["matches"])
            self.assertTrue(any(match["via"] for match in result["matches"]))
            self.assertNotIn("arxiv:2509.05396", {c["paper"] for c in result["citations"]})
            markdown = knowledge.export_index(state["project"], state["review"], state["papers"])
            self.assertIn("## Конформность агентов", markdown)
            self.assertNotIn("Talk Isn't Always Cheap", markdown)

    def test_graph_search_prefers_verified_citation_over_duplicate_passage(self):
        paper = {"id": "fixture", "status": "include", "title": "Bloom filter benchmark", "url": PAPER}
        text = (
            "Changing the Bloom filter reduced the measured false-positive rate in the selected workload."
        )
        claim = {
            "paper": paper["id"],
            "block": "p1-1",
            "sourceVersion": "one",
            "status": "supported",
            "quote": "reduced the measured false-positive rate in the selected workload",
            "claim": "The false-positive rate fell",
            "kind": "excerpt",
            "url": PAPER,
        }
        concept = {
            "id": "rate",
            "title": "False-positive rate",
            "definition": "Bloom filter rate",
            "aliases": [],
            "evidence": [claim],
        }
        source = {"kind": "excerpt", "version": "one", "url": PAPER, "blocks": source_blocks(text)}
        result = knowledge.graph_search(
            "false-positive rate",
            {"language": "en", "settings": {}},
            {"concepts": [concept]},
            [paper],
            [],
            {paper["id"]: source},
        )
        anchored = [item for item in result["citations"] if item.get("sourceVersion") == "one"]
        self.assertEqual(len(anchored), 1)
        self.assertEqual(anchored[0]["status"], "supported")

    def test_claim_quotes_must_match_exact_locators(self):
        paper = {"id": "test"}
        source = {
            "kind": "fulltext",
            "url": "https://arxiv.org/pdf/2509.05396v2",
            "version": "version",
            "blocks": [{"id": "p2-1", "page": 2, "text": QUOTE + " within the source experiment."}],
        }
        wrong = {"block": "p1-1", "quote": QUOTE, "claim": "A"}
        fabricated = {"block": "p2-1", "quote": "Completely invented text not in source", "claim": "B"}
        right = {"block": "p2-1", "quote": QUOTE, "claim": "C"}
        claims = knowledge.validated_claims({"claims": [wrong, fabricated, right]}, paper, source)
        self.assertEqual(len(claims), 1)
        self.assertEqual(claims[0]["url"], source["url"] + "#page=2")
        self.assertEqual(claims[0]["sourceVersion"], "version")

    def test_unsupported_answers_and_unanchored_edges_are_rejected(self):
        cited = {"citations": [{"n": 1, "claim": "Valid claim"}]}
        config = {"language": "en", "settings": {"verify": {"provider": "api"}}}
        for proposed in [
            {"answer": "Unsupported response", "citations": []},
            {"answer": "Unexpected citation [2]", "citations": [2]},
            {"answer": "Unlisted citation [1]", "citations": []},
        ]:
            with (
                self.subTest(proposed=proposed),
                patch.object(providers, "generate", return_value=proposed),
                self.assertRaises(providers.ProviderError),
            ):
                knowledge.answer_query(config, "What evidence exists?", cited)
        claims = [{"id": "p1:1"}, {"id": "p2:1"}]
        raw = {
            "concepts": [
                {"id": "first", "title": "First", "definition": "A", "claims": ["p1:1"]},
                {"id": "second", "title": "Second", "definition": "B", "claims": ["p2:1"]},
            ],
            "edges": [
                {"source": "first", "target": "second", "label": "unanchored", "claims": ["p1:1"]},
                {"source": "first", "target": "second", "label": "anchored", "claims": ["p1:1", "p2:1"]},
            ],
        }
        review = knowledge.generated_review(raw, claims, {"title": "Test"})
        self.assertEqual([edge["label"] for edge in review["edges"]], ["anchored"])

    def test_network_json_rejects_non_http_schemes(self):
        with self.assertRaises(ValueError):
            providers.request_json("file:///example")
        with self.assertRaises(ValueError):
            providers.request_json("https://dummy:dummy@example.test")

    def test_provider_protocols(self):
        self.assertEqual(
            agents.normalized_output(
                '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}', "codex"
            ),
            "ok",
        )
        self.assertEqual(
            agents.normalized_output(
                '{"type":"text","part":{"text":"a"}}\n{"type":"text","part":{"text":"b"}}', "opencode"
            ),
            "ab",
        )
        for provider in ("claude", "cursor", "antigravity"):
            self.assertEqual(agents.normalized_output('{"result":"ok"}', provider), "ok")
        self.assertEqual(
            agents.extract_catalog("openai/model-a\nprovider/model-b\n", "opencode"),
            ["openai/model-a", "provider/model-b"],
        )
        with self.assertRaises(ValueError):
            providers.validate_route({"provider": "lmstudio", "baseUrl": "https://outside.test/v1"})
        agent = agents.Agent(Path("/testing/bin"), ("/testing/bin",))
        with (
            patch.object(agents, "executable", return_value=agent),
            patch.object(
                agents,
                "run_cli",
                side_effect=[
                    "1.2.3",
                    '{"type":"text","part":{"text":"ok"}}',
                ],
            ) as run,
        ):
            self.assertEqual(
                providers.run_model({"provider": "lmstudio", "model": "small-local"}, "prompt"), "ok"
            )
            cfg = json.loads(run.call_args.kwargs["env"]["OPENCODE_CONFIG_CONTENT"])
            self.assertEqual(cfg["enabled_providers"], ["revision-local"])
            self.assertEqual(cfg["model"], "revision-local/small-local")
            self.assertEqual(cfg["small_model"], cfg["model"])
            self.assertIn("revision-local/small-local", run.call_args.args[0])

    def test_live_http_model_routes_language_retrieval_and_export(self):
        mock = ThreadingHTTPServer(("127.0.0.1", 0), MockModel)
        mock.calls = []
        Thread(target=mock.serve_forever, daemon=True).start()
        self.addCleanup(mock.server_close)
        self.addCleanup(mock.shutdown)
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        service = Server(("127.0.0.1", 0), app)
        Thread(target=service.serve_forever, daemon=True).start()
        self.addCleanup(service.server_close)
        self.addCleanup(service.shutdown)
        base = f"http://127.0.0.1:{service.server_port}"
        endpoint = f"http://127.0.0.1:{mock.server_port}"
        local_headers = {"X-Review-Request": "1"}

        def post(path, **data):
            return providers.request_json(base + "/api/" + path, data, headers=local_headers)

        project = post(
            "projects", title="Review test", question="When is verification reliable?", language="en"
        )["id"]

        def scoped(path, **data):
            return post(path, project=project, **data)

        def get(path):
            return providers.request_json(base + "/api/" + path)

        def job(kind, **kwargs):
            key = scoped("jobs", kind=kind, **kwargs)["id"]
            start = monotonic()
            while monotonic() - start < 8:
                status = next(j for j in get(f"jobs?project={project}") if j["id"] == key)
                if status["state"] in ("done", "failed"):
                    self.assertEqual(status["state"], "done", status)
                    return status["data"]
                sleep(0.04)
            self.fail(f"{kind} did not complete")

        search = {"provider": "api", "model": "search-fixture", "baseUrl": endpoint + "/find/v1"}
        verify = {"provider": "api", "model": "verify-fixture", "baseUrl": endpoint + "/verify/v1"}
        self.assertEqual(providers.catalog(search)["models"], ["search-fixture"])
        self.assertEqual(providers.catalog(verify)["models"], ["verify-fixture"])
        scoped("settings", language="en", search=search, verify=verify, embedding="lexical")
        ident = scoped("papers", identifier=PAPER, title="A registered article", abstract=QUOTE)["id"]
        scoped("decision", paper=ident, status="include", note="Included")
        scoped(
            "source", paper=ident, text=QUOTE + " after independent evaluation.", url=PAPER, fullText=True
        )
        build = job("build")
        self.assertEqual(build["concepts"], 1)
        self.assertEqual(build["typedRelations"], 0)
        review = get(f"state?project={project}")["review"]
        self.assertEqual(review["title"], "Evidence verification")
        self.assertEqual(review["concepts"][0]["detail"], "A verified measurement.")
        self.assertEqual(review["concepts"][0]["nuance"], "Evidence applies to this sample.")
        snapshot = get(f"state?project={project}")
        markdown = knowledge.export_index(snapshot["project"], review, snapshot["papers"])
        self.assertIn(" · Full text · ", markdown)
        evidence = review["concepts"][0]["evidence"][0]
        with patch.dict(evidence, kind="abstract", block="abstract"):
            exported = knowledge.export_index(snapshot["project"], review, snapshot["papers"])
            self.assertIn(" · Abstract — ", exported)
            self.assertNotIn("abstract · abstract", exported)
        self.assertIn("### How it works\n\nA verified measurement.", markdown)
        self.assertIn("### Distinctions and limits\n\nEvidence applies to this sample.", markdown)
        self.assertEqual(len(review["concepts"][0]["evidence"]), 1)
        self.assertEqual(review["edges"], [])
        self.assertEqual(review["concepts"][0]["evidence"][0]["quote"], QUOTE)
        passages = get(f"search?project={project}&q=independent+evaluation")["matches"]
        self.assertTrue(any(x["type"] == "source" and x["block"] == "p1-1" for x in passages))
        self.assertEqual(job("answer", q="verification")["answer"], "Evidence verification [1]")
        self.assertEqual(
            get(f"state?project={project}")["lastAnswer"]["answer"], "Evidence verification [1]"
        )
        scoped("settings", language="ru", search=search, verify=verify, embedding="lexical")
        self.assertIsNone(get(f"state?project={project}")["review"])
        self.assertIsNone(get(f"state?project={project}")["lastAnswer"])
        job("build")
        self.assertEqual(get(f"state?project={project}")["review"]["title"], "Проверка свидетельств")
        found = {
            "id": "candidate",
            "url": "https://example.test/candidate",
            "title": "Verified search result",
            "origin": "fixture",
            "arxiv": "2509.05396",
        }
        neighbor = {
            "id": "neighbor",
            "url": "https://example.test/neighbor",
            "title": "Citation neighbor",
            "origin": "fixture",
        }
        edge = {"source": "candidate", "target": "neighbor", "kind": "cites", "origin": "fixture"}
        requested = []

        def discover(queries, seeds, progress):
            requested.append((queries, [p["id"] for p in seeds]))
            progress(65)
            if queries:
                return [found], [], []
            if seeds[0]["id"] == "candidate":
                staged = get(f"state?project={project}")["papers"]
                self.assertTrue(any(p["id"] == "candidate" and p["status"] == "inbox" for p in staged))
                scoped("decision", paper="candidate", status="later", note="Sorted during search")
                return [neighbor], [edge], []
            return [], [], []

        with patch.object(sources, "discover", side_effect=discover):
            self.assertEqual(job("research", query="related")["added"], 2)
        self.assertEqual(len(requested), 3)
        self.assertIn("verification factual reliability", requested[0][0])
        self.assertEqual(requested[-1], ([], ["candidate"]))
        state = get(f"state?project={project}")
        self.assertEqual(state["links"], [edge])
        candidate = next(p for p in state["papers"] if p["id"] == "candidate")
        self.assertEqual(candidate["status"], "later")
        self.assertEqual(candidate["note"], "Sorted during search")
        self.assertEqual(candidate["summaries"]["ru"], "Проверка свидетельств")
        with (
            patch.object(
                providers, "generate", side_effect=providers.ProviderError("HTTP 429", "quota")
            ) as model,
            patch.object(sources, "discover", return_value=([found], [], [])) as catalog,
        ):
            degraded = job("discover", query="reliability")
        self.assertEqual(degraded["modelIssue"]["code"], "quota")
        self.assertEqual(degraded["stages"], ["plan", "catalogs", "references", "rank", "saveResults"])
        self.assertEqual(catalog.call_args_list[0].args[0], ["reliability"])
        model.assert_called_once()
        self.assertTrue(
            any(
                path.startswith("/find/")
                and model == "search-fixture"
                and "bibliographic queries" in instruction
                for path, model, instruction, _ in mock.calls
            )
        )
        self.assertTrue(
            any(
                path.startswith("/verify/")
                and model == "verify-fixture"
                and "Independently check" in instruction
                for path, model, instruction, _ in mock.calls
            )
        )
        with self.assertRaises(HTTPError) as denied:
            providers.request_json(base + "/api/undo", {"project": project})
        self.assertEqual(denied.exception.code, 403)
        self.assertEqual(len(get("state?project=1")["papers"]), 11)

    def test_store_concurrent_changes_preserve_notes_and_state(self):
        app = App(self.path)
        self.addCleanup(app.pool.shutdown)
        ids = ["arxiv:2610.22138", "arxiv:2503.13657", "arxiv:2402.18272"]
        with ThreadPoolExecutor() as pool:
            list(
                pool.map(
                    lambda p: app.post(
                        "/api/decision", {"project": 1, "paper": p, "status": "later", "note": p}
                    ),
                    ids,
                )
            )
        with app.store.db() as db:
            self.assertEqual(len(app.store.snapshot(db, 1)["decisions"]), 3)
            for ident in ids:
                self.assertEqual(app.store.paper(db, 1, ident)["note"], ident)


if __name__ == "__main__":
    unittest.main()
