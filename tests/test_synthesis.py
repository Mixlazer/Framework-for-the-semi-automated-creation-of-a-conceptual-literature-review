"""Reproduce the loss of verified terms without invoking external models."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from review import knowledge, providers
from review.server import App

CONFIG = {"title": "Corpus", "language": "en", "question": "How are results measured?", "settings": {}}
ROUTE = {"provider": "codex", "model": "offline"}


def articles(n):
    pairs = []
    for i in range(n):
        url = f"https://example.test/measurement-{i}"
        paper = {"id": f"p{i}", "title": f"Paper {i}", "url": url, "status": "include"}
        block = {"id": "e", "text": f"Measure {i} counts correctly classified samples."}
        pairs.append((paper, {"blocks": [block], "kind": "excerpt", "url": url, "version": str(i)}))
    return pairs


def offline(_route, instruction, data, _language, **_options):
    if instruction.startswith(knowledge.PROMPTS["extract"]):
        block = data["blocks"][0]
        quote = block["text"]
        return {
            "claims": [
                {
                    "block": block["id"],
                    "quote": quote,
                    "claim": quote,
                    "terms": [" ".join(quote.split()[:2]), "Unconfirmed"],
                }
            ]
        }
    if instruction.startswith(knowledge.PROMPTS["verify"]):
        return {
            "verdicts": [
                {"id": c["id"], "status": "supported", "terms": [c["terms"][0], "Made up"]}
                for c in data["claims"]
            ]
        }
    if instruction.startswith(knowledge.PROMPTS["synthesize"]):
        concepts = [
            {
                "id": term.lower().replace(" ", "-"),
                "title": term,
                "definition": term + " counts correctly classified samples.",
                "detail": "Some unsupported context",
                "claims": refs,
            }
            for term, refs in data["termIndex"].items()
        ]
        return {"concepts": concepts}
    assert instruction.startswith(knowledge.PROMPTS["audit"])
    assert all(ref in data["claims"] for c in data["concepts"] for ref in c["claims"])
    return {"definitionsOnly": [c["id"] for c in data["concepts"]]}


class CoverageTests(unittest.TestCase):
    def test_large_corpus_keeps_evidence_and_only_explicitly_audited_paragraphs(self):
        calls = []

        def progress(stage, percent, **data):
            calls.append((stage, percent, data))

        review = knowledge.review_with_models(CONFIG, articles(25), {}, ROUTE, progress, generate=offline)
        self.assertEqual(len(review["inspected"]), 25)
        self.assertEqual(len(review["concepts"]), 25)
        self.assertEqual(len(review["termIndex"]), 25)
        self.assertNotIn("Unconfirmed", review["termIndex"])
        self.assertNotIn("Made up", review["termIndex"])
        self.assertEqual(review["termIndex"]["Measure 24"], ["p24:1"])
        self.assertTrue(all(not c["detail"] for c in review["concepts"]))
        self.assertEqual(review["coverage"]["cited"], 25)
        self.assertEqual(review["supporting"], [])
        self.assertEqual([percent for _, percent, _ in calls], sorted(percent for _, percent, _ in calls))
        for stage, subject in (
            ("extract", "Paper 0"),
            ("verify", "Paper 0"),
            ("synthesize", "Measure 0"),
            ("audit", "Measure 0"),
        ):
            steps = [detail for step, _, detail in calls if step == stage]
            self.assertEqual(steps[0]["activity"], subject)
            self.assertEqual(steps[-1]["checked"], steps[-1]["total"])

    def test_one_definition_does_not_consume_or_fabricate_other_sources(self):
        def selective(*args, **kwargs):
            if args[1].startswith(knowledge.PROMPTS["audit"]):
                return {"definitionsOnly": ["measure-0"]}
            return offline(*args, **kwargs)

        pairs = articles(14)
        review = knowledge.review_with_models(
            CONFIG, pairs, {}, ROUTE, lambda *_a, **_kw: None, generate=selective
        )
        self.assertEqual(len(review["concepts"]), 1)
        self.assertEqual(len(review["concepts"][0]["evidence"]), 1)
        self.assertEqual(len(review["supporting"]), 13)
        self.assertEqual(len(review["termIndex"]), 14)
        self.assertEqual(review["notes"], [])
        markdown = knowledge.export_index(CONFIG, dict(review, stale=False), [p for p, _ in pairs])
        self.assertIn("## Terms in verified claims", markdown)
        self.assertIn("## Verified evidence outside definitions", markdown)
        self.assertIn("Measure 13 counts correctly classified samples.", markdown)
        self.assertNotIn("unsupported context", markdown)
        stale = knowledge.export_index(CONFIG, dict(review, stale=True), [p for p, _ in pairs])
        self.assertNotIn("Measure 13 counts correctly classified samples.", stale)

    def test_merge_retains_homonyms_and_remaps_only_proven_edges(self):
        def part(title, ref):
            return {
                "concepts": [
                    {"id": "x", "title": title, "definition": title, "evidence": [{"id": ref}]},
                    {"id": "y", "title": "Common", "definition": "Common", "evidence": [{"id": ref}]},
                ],
                "edges": [{"source": "x", "target": "y", "label": "uses", "claims": [ref]}],
                "intro": title,
            }

        merged = knowledge.merge_reviews([part("One", "p0"), part("Two", "p1")], CONFIG)
        self.assertEqual(len(merged["concepts"]), 3)
        self.assertEqual({e["source"] for e in merged["edges"]}, {"x", "x-2"})
        self.assertEqual({e["target"] for e in merged["edges"]}, {"y"})

    def test_session_reuses_only_exact_evidence_requests_and_allows_refresh(self):
        with TemporaryDirectory() as temp:
            app = App(Path(temp) / "test.sqlite")
            with (
                app.pool,
                app.cards.pool,
                patch.object(providers, "generate", side_effect=offline) as model,
            ):
                project = app.new_project({**CONFIG, "verify": ROUTE})["id"]
                p, s = articles(1)[0]
                pid = app.post(
                    "/api/papers",
                    {
                        "project": project,
                        "identifier": p["url"],
                        "title": p["title"],
                        "abstract": s["blocks"][0]["text"],
                    },
                )["id"]
                app.post("/api/decision", {"project": project, "paper": pid, "status": "include"})

                def build(**kwargs):
                    with app.store.db() as db:
                        cfg = app.store.project(db, project)
                        job = db.execute(
                            "INSERT INTO jobs(project,kind) VALUES(?,'build')", (project,)
                        ).lastrowid
                    model.reset_mock()
                    app.job(job, project, "build", kwargs, cfg)
                    result = app.get("/api/jobs", {"project": [str(project)]})[0]
                    self.assertEqual(result["state"], "done", result)
                    return model.call_count, result["data"]["reused"]

                self.assertEqual(build(), (4, 0))
                self.assertEqual(build(), (2, 2))
                self.assertEqual(build(fresh=True), (4, 0))
                app.post(
                    "/api/source",
                    {
                        "project": project,
                        "paper": pid,
                        "text": "Measure 2 counts correctly classified samples.",
                        "url": p["url"],
                    },
                )
                self.assertEqual(build(), (4, 0))

    def test_definitions_and_results_take_priority_over_back_matter(self):
        blocks = [{"text": f"Words {i}."} for i in range(14)]
        blocks[8]["text"] = "The definition is introduced here."
        blocks[9]["text"] = "Main results."
        for b in blocks[-2:]:
            b["text"] = "Proceedings 2001 2002 2003 2004 references"
        selected = knowledge.selected_blocks(blocks, "references")
        self.assertIn(blocks[8], selected)
        self.assertIn(blocks[9], selected)
        self.assertNotIn(blocks[-1], selected)
