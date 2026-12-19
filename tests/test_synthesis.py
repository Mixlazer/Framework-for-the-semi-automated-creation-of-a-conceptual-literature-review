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
        pairs.append((paper, {"blocks": [block], "kind": "fulltext", "url": url, "version": str(i)}))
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
    if instruction.startswith(knowledge.PROMPTS["reconcile"]):
        return {"groups": []}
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

                app.post(
                    "/api/source",
                    {"project": project, "paper": pid, "text": s["blocks"][0]["text"], "fullText": True},
                )

                def build(expected="done", **kwargs):
                    with app.store.db() as db:
                        cfg = app.store.project(db, project)
                        job = db.execute(
                            "INSERT INTO jobs(project,kind) VALUES(?,'build')", (project,)
                        ).lastrowid
                    model.reset_mock()
                    app.job(job, project, "build", kwargs, cfg)
                    result = app.get("/api/jobs", {"project": [str(project)]})[0]
                    self.assertEqual(result["state"], expected, result)
                    if expected == "failed":
                        return result["data"]["code"]
                    return model.call_count, result["data"]["reused"]

                def quota(route, instruction, *args, **kwargs):
                    if instruction.startswith(knowledge.PROMPTS["audit"]):
                        raise providers.ProviderError("Quota exceeded", "quota")
                    return offline(route, instruction, *args, **kwargs)

                model.side_effect = quota
                self.assertEqual(build("failed"), "quota")
                query = {"project": [str(project)]}
                original = app
                app = App(Path(temp) / "test.sqlite")
                with app.pool, app.cards.pool:
                    self.assertEqual(app.get("/api/state", query)["verifiedTerms"], 1)
                    preview = app.get("/api/verified-terms", query)
                    self.assertEqual(preview["supporting"][0]["quote"], s["blocks"][0]["text"])
                    self.assertEqual(preview["concepts"], [])
                    model.side_effect = offline
                    self.assertEqual(build(), (1, 3))
                    with self.assertRaises(LookupError):
                        app.get("/api/verified-terms", query)
                    self.assertEqual(build(), (0, 4))
                app = original
                self.assertEqual(build(fresh=True), (4, 0))
                app.post(
                    "/api/source",
                    {
                        "project": project,
                        "paper": pid,
                        "text": "Measure 2 counts correctly classified samples.",
                        "fullText": True,
                        "url": p["url"],
                    },
                )
                self.assertEqual(build(), (4, 0))

    def test_timeouts_split_once_retaining_both_sources_and_complete_passages(self):
        pairs = articles(1)
        blocks = pairs[0][1]["blocks"]
        blocks.append({"id": "f", "text": "Measure 1 counts correctly classified samples."})
        calls = []

        def slow(route, instruction, data, lang, **options):
            if "blocks" in data:
                calls.append([b["id"] for b in data["blocks"]])
                if len(data["blocks"]) > 1:
                    raise providers.ProviderError("Too large", "timeout")
            if "passages" in data:
                self.assertEqual(
                    [data["passages"][c["passage"]] for c in data["claims"]], [b["text"] for b in blocks]
                )
            return offline(route, instruction, data, lang, **options)

        review = knowledge.review_with_models(
            CONFIG, pairs, {}, ROUTE, lambda *_a, **_kw: None, generate=slow
        )
        self.assertEqual(calls, [["e", "f"], ["e"], ["f"]])
        self.assertEqual(len(review["concepts"]), 2)

    def test_restart_after_subpart_timeout_only_repeats_unfinished_work(self):
        calls = []

        def interrupted(route, instruction, data, lang, **options):
            if "blocks" in data:
                calls.append(data.get("subpart"))
                if len(calls) in (1, 3):
                    raise providers.ProviderError("Too slow", "timeout")
            return offline(route, instruction, data, lang, **options)

        with TemporaryDirectory() as temp, patch.object(providers, "generate", side_effect=interrupted):
            path = Path(temp) / "cache.sqlite"
            for attempt in (0, 1):
                app = App(path)
                with app.pool, app.cards.pool:
                    if not attempt:
                        project = app.new_project({**CONFIG, "verify": ROUTE})["id"]
                        paper, source = articles(1)[0]
                        source["blocks"].append(
                            {"id": "f", "text": "Measure 1 counts correctly classified samples."}
                        )
                        with app.store.db() as db:
                            app.store.put_paper(db, project, paper)
                            app.store.save_source(db, project, paper, source)
                    with app.store.db() as db:
                        cfg = app.store.project(db, project)
                        job = db.execute(
                            "INSERT INTO jobs(project,kind) VALUES(?,'build')", (project,)
                        ).lastrowid
                    app.job(job, project, "build", {}, cfg)
                    result = app.get("/api/jobs", {"project": [str(project)]})[0]
                    self.assertEqual(result["state"], "done" if attempt else "failed", result)
            self.assertEqual(calls, [None, 1, 2, 2])
            self.assertEqual(result["data"]["concepts"], 2)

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

    def test_entire_paper_in_order_without_card_limits_or_unapproved_sources(self):
        from review.store import source_blocks

        blocks = source_blocks(
            "\n\n".join(f"Measure {i} counts correctly classified samples." for i in range(1208))
        )
        self.assertEqual(len(blocks), 1208)
        pairs = articles(4)
        pairs[0][1]["blocks"] = blocks
        pairs[1][1]["kind"] = "abstract"
        pairs[2][1]["kind"] = "excerpt"
        pairs[3][0]["status"] = "external"
        seen = {}

        def generate(route, instruction, data, language, **kwargs):
            if instruction.startswith(knowledge.PROMPTS["extract"]):
                self.assertEqual(data["title"], "Paper 0")
                batch = data["blocks"]
                seen[data["part"]] = batch
                return {
                    "claims": [
                        {
                            "block": b["id"],
                            "quote": b["text"],
                            "claim": b["text"],
                            "terms": [" ".join(b["text"].split()[:2])],
                        }
                        for b in batch[-4:]
                    ]
                }
            return offline(route, instruction, data, language, **kwargs)

        review = knowledge.review_with_models(
            CONFIG, pairs, {}, ROUTE, lambda *_a, **_k: None, generate=generate
        )
        self.assertGreater(len(seen), 1)
        self.assertEqual([b for i in sorted(seen) for b in seen[i]], blocks)
        self.assertEqual(review["inspected"], ["p0"])
        self.assertEqual(review["omitted"], ["p1", "p2"])
        self.assertEqual(review["coverage"]["blocks"], 1208)
        self.assertEqual(review["coverage"]["extracted"], 4 * len(seen))
        self.assertEqual(review["termIndex"]["Measure 1207"], [f"p0:{4 * len(seen)}"])

    def test_cross_paper_synonyms_keep_quotes_and_reject_invalid_groups(self):
        def generate(route, instruction, data, language, **kwargs):
            if instruction.startswith(knowledge.PROMPTS["reconcile"]):
                return {
                    "groups": [
                        {"ids": ["measure-3", "unknown"]},
                        {"ids": ["measure-0", "measure-10"]},
                        {"ids": ["measure-10", "measure-1"]},
                    ]
                }
            return offline(route, instruction, data, language, **kwargs)

        result = knowledge.review_with_models(
            CONFIG, articles(11), {}, ROUTE, lambda *_a, **_k: None, generate=generate
        )
        self.assertEqual(len(result["concepts"]), 10)
        self.assertEqual(result["coverage"]["cited"], 11)
        first = result["concepts"][0]
        self.assertEqual(first["aliases"], ["Measure 10"])
        export = knowledge.export_index(CONFIG, dict(result, stale=False), [p for p, _ in articles(11)])
        self.assertIn("Also known as: Measure 10", export)
        self.assertEqual({e["paper"] for e in first["evidence"]}, {"p0", "p10"})

    def test_incomplete_corpus_never_submits_abstracts_or_excerpts(self):
        pairs = articles(2)
        pairs[0][1]["kind"] = "abstract"
        pairs[1][1]["kind"] = "excerpt"
        with (
            patch.object(providers, "generate") as model,
            self.assertRaises(providers.ProviderError) as error,
        ):
            knowledge.review_with_models(CONFIG, pairs, {}, ROUTE, lambda *_a, **_k: None)
        self.assertEqual(error.exception.code, "fulltext_required")
        model.assert_not_called()

    def test_large_review_batches_keep_every_quote_and_publish_index_before_synthesis(self):
        calls = []
        stage_sizes = {}

        def progress(stage, _percent, **data):
            stage_sizes[stage] = data["total"]

        def preview(index, accepted):
            self.assertEqual(set(stage_sizes), {"extract", "verify"})
            self.assertEqual(len(index), 72)
            self.assertEqual(len(accepted), 72)
            calls.append("preview")

        result = knowledge.review_with_models(
            CONFIG, articles(72), {}, ROUTE, progress, generate=offline, on_index=preview
        )
        self.assertEqual(calls, ["preview"])
        self.assertEqual(
            (stage_sizes["verify"], stage_sizes["synthesize"], stage_sizes["audit"]), (4, 3, 3)
        )
        self.assertEqual(result["coverage"]["cited"], 72)
        self.assertEqual(len(result["concepts"]), 72)

    def test_recover_only_missing_verdicts_from_larger_batches(self):
        retried = []

        def partial(route, instruction, data, lang, **options):
            result = offline(route, instruction, data, lang, **options)
            if "verdicts" in result:
                if len(result["verdicts"]) > 9:
                    result["verdicts"].pop()
                else:
                    retried.extend(c["id"] for c in data["claims"])
            return result

        result = knowledge.review_with_models(
            CONFIG, articles(72), {}, ROUTE, lambda *_a, **_kw: None, generate=partial
        )
        self.assertCountEqual(retried, ["p17:1", "p35:1", "p53:1", "p71:1"])
        self.assertEqual(len(result["concepts"]), 72)

    def test_synthesis_compares_papers_before_processing_more_claims_from_one_source(self):
        claims = [
            {"id": f"{paper}:{i}", "paper": paper, "terms": [label]}
            for paper, label in (("paper-a", "LoRA"), ("paper-b", "lora"))
            for i in range(13)
        ]
        groups = knowledge.synthesis_groups(claims)
        self.assertEqual([x["paper"] for x in groups[0]], ["paper-a", "paper-b"] * 5)
        self.assertCountEqual([c["id"] for group in groups for c in group], [c["id"] for c in claims])

    def test_read_cached_complete_text_even_after_adding_excerpt(self):
        with TemporaryDirectory() as temp:
            app = App(Path(temp) / "test.sqlite")
            with app.pool, app.cards.pool:
                project = app.new_project({**CONFIG, "verify": ROUTE})["id"]
                p, s = articles(1)[0]
                pid = app.post(
                    "/api/papers", {"project": project, "identifier": p["url"], "title": p["title"]}
                )["id"]
                ref = {"project": project, "paper": pid}
                app.post("/api/decision", {**ref, "status": "include"})
                app.post("/api/source", {**ref, "text": s["blocks"][0]["text"], "fullText": True})
                app.post("/api/source", {**ref, "text": "Excerpt for search only."})
                with app.store.db() as db:
                    pairs, _ = knowledge.evidence_payload(app.store, db, project)
                    self.assertEqual(pairs[0][1]["kind"], "fulltext")
                    self.assertEqual(pairs[0][1]["blocks"][0]["text"], s["blocks"][0]["text"])
                    self.assertEqual(app.store.source(db, project, pairs[0][0])["kind"], "excerpt")
