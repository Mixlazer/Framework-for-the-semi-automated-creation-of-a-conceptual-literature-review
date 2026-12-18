"""Exercise the desktop literature tools without external CLIs or network access."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from time import monotonic, sleep
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

from review import literature, providers, sources
from review.server import App


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.session = literature.Literature([], Mock())

    def search(self, catalog, **options):
        return self.session.call("search_papers", {"query": "graph search", "catalog": catalog, **options})

    def test_title_lookup_excludes_private_results_and_known_versions(self):
        hits = [
            {"paperId": "2401.00001v2", "title": "First"},
            {"paperId": "2401.00002", "title": "Next"},
        ]
        self.session.exclude = {"2401.00001"}
        with patch.object(sources, "request_json", return_value=hits) as fetch:
            result = self.search("alphaXiv Title")
        url = urlsplit(fetch.call_args.args[0])
        self.assertEqual(url.path, "/search/v2/paper/fast")
        self.assertEqual(parse_qs(url.query), {"q": ["graph search"], "includePrivate": ["false"]})
        self.assertEqual([p["title"] for p in result["papers"]], ["Next"])

    def test_keyword_semantic_and_cache(self):
        hits = [
            {"paperId": "2201.00123", "title": 123},
            {"paperId": "2201.00123", "title": "Wrong year", "publicationDate": "2019-01-01"},
            {"paperId": "not-an-id", "title": "Invalid"},
            {
                "paperId": "2201.00123v3",
                "title": "Graphs",
                "publicationDate": "2022-01-03",
                "votes": 4,
                "snippets": [{"pageNumber": 2, "snippet": "Text"}],
            },
        ]
        with (
            patch.object(sources, "request_json", return_value=hits) as fetch,
            patch.object(sources.subprocess, "run", side_effect=AssertionError),
        ):
            for name in ("alphaXiv", "alphaXiv Semantic", "alphaXiv Semantic"):
                result = self.search(name, publishedAfter="2022-01-03", prioritize="recency", limit=1)
                self.assertEqual(len(result["papers"]), 1)
                self.assertEqual(result["papers"][0]["id"], "arxiv:2201.00123")
                self.assertEqual(result["papers"][0]["snippets"], [{"page": 2, "text": "Text"}])
            self.assertEqual(fetch.call_count, 2)
            for call, mode in zip(fetch.call_args_list, ("keyword", "embedding"), strict=True):
                url = urlsplit(call.args[0])
                self.assertEqual(url.hostname, "api.alphaxiv.org")
                self.assertEqual(url.path, "/search/v2/paper/discover/" + mode)
                self.assertEqual(parse_qs(url.query)["publishedAfter"], ["2022-01-03"])
            self.assertFalse(self.search("alphaXiv", publishedBefore="2018-12-31")["papers"])

    def test_openalex_biorxiv_and_ranking(self):
        rows = [
            {"id": "W1", "display_name": "First", "publication_date": "2022-01-01", "cited_by_count": 1},
            {"id": "W2", "display_name": "Next", "publication_date": "2023-02-01", "cited_by_count": 9},
        ]
        with patch.object(sources, "alex_request", return_value={"results": rows}) as fetch:
            result = self.search("bioRxiv", prioritize="popular", publishedAfter="2020-01-01", limit=1)
            self.assertEqual(result["papers"][0]["title"], "Next")
            self.assertEqual(
                fetch.call_args.kwargs["filter"],
                "primary_location.source.id:S4306402567,from_publication_date:2020-01-01",
            )
            self.assertEqual(
                self.search("OpenAlex", prioritize="historical", limit=1)["papers"][0]["id"], "oa:W1"
            )

    def test_pubmed_electronic_date_and_safe_fetch(self):
        xml = b"""<!DOCTYPE PubmedArticleSet PUBLIC "NCBI" "https://example.test/unused.dtd">
        <PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>77</PMID><Article>
        <Journal><JournalIssue><PubDate><Year>2025</Year></PubDate></JournalIssue></Journal>
        <ArticleDate><Year>2024</Year><Month>12</Month><Day>11</Day></ArticleDate>
        <ArticleTitle>Some <i>research</i></ArticleTitle>
        <Abstract><AbstractText>Part A</AbstractText><AbstractText>Part B</AbstractText></Abstract>
        </Article></MedlineCitation></PubmedArticle></PubmedArticleSet>"""
        with (
            patch.object(
                sources, "request_json", return_value={"esearchresult": {"idlist": ["77"]}}
            ) as search,
            patch.object(sources, "read_http_bytes", return_value=xml) as fetch,
        ):
            paper = self.search("PubMed", publishedBefore="2024-12-31")["papers"][0]
            self.assertEqual(
                (paper["year"], paper["title"], paper["abstract"]), (2024, "Some research", "Part A Part B")
            )
            self.assertEqual(parse_qs(urlsplit(search.call_args.args[0]).query)["mindate"], ["1000/01/01"])
            self.assertIn("efetch.fcgi", fetch.call_args.args[0].full_url)
            fetch.return_value = b'<!ENTITY bad "text">' + xml
            self.assertIn("PubMed: unavailable", self.search("PubMed")["warnings"])

    def test_pubmed_reports_ignored_terms_even_without_hits(self):
        data = {"esearchresult": {"idlist": [], "warninglist": {"phrasesignored": ["a term"]}}}
        with patch.object(sources, "request_json", return_value=data):
            result = self.search("PubMed")
        self.assertEqual(result["papers"], [])
        self.assertEqual(result["warnings"], ["PubMed phrases ignored: a term"])

    def test_invalid_controls(self):
        for opts in (
            {"limit": True},
            {"limit": 201},
            {"publishedAfter": "2024-02-31"},
            {"prioritize": "random"},
            {"publishedAfter": "2021-02-01", "publishedBefore": "2021-01-31"},
        ):
            with self.assertRaises(ValueError):
                self.search("alphaXiv", **opts)

    def test_acronym_and_dedup(self):
        alpha = {
            "id": "arxiv:2201.01234",
            "arxiv": "2201.01234",
            "title": "Graph search",
            "origin": "alphaXiv",
        }
        alex = {
            "id": "oa:W2",
            "openalex": "W2",
            "title": "Graph Search.",
            "origin": "OpenAlex",
            "authors": ["A"],
        }
        with patch.object(sources, "search_alphaxiv", return_value=[alpha]) as keyword:
            hits, _, _ = sources.discover(["LLM graph search"], [], Mock(), catalog="alphaXiv")
            self.assertEqual({call.args[0] for call in keyword.call_args_list}, {"LLM", "LLM graph search"})
            self.assertEqual(len(hits), 1)
        for pair in ((alpha, alex), (alex, alpha)):
            found = {}
            for paper in pair:
                hit = sources.merge_hit(found, paper)
            self.assertEqual(len(found), 1)
            self.assertEqual((hit["origin"], hit["authors"]), ("alphaXiv", ["A"]))


class FocusedSearchTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = App(Path(tmp.name) / "db.sqlite")
        self.addCleanup(self.app.cards.pool.shutdown)
        self.addCleanup(self.app.pool.shutdown)
        self.app.cards.enqueue = Mock()
        self.project = self.app.new_project(
            {
                "title": "Graph search",
                "language": "en",
                "search": {"provider": "codex", "model": "fixture-search"},
            }
        )["id"]
        self.papers = [
            {"id": f"p{i}", "title": f"Graph search {i}", "url": f"https://example.test/{i}"}
            for i in range(12)
        ]
        with self.app.store.db() as db:
            self.config = self.app.store.project(db, self.project)
            for paper in self.papers[:2]:
                self.app.store.put_paper(db, self.project, paper)

    def post(self, path, **body):
        return self.app.post("/api/" + path, {"project": self.project, **body})

    def wait(self, job):
        deadline = monotonic() + 6
        while monotonic() < deadline:
            jobs = self.app.get("/api/jobs", {"project": [str(self.project)]})
            current = next(j for j in jobs if j["id"] == job)
            if current["state"] not in ("queued", "running"):
                return current
            sleep(0.01)
        self.fail(f"Timeout waiting for {job}")

    def inbox(self):
        with self.app.store.db() as db:
            return [p["id"] for p in self.app.store.papers(db, self.project) if p["status"] == "inbox"]

    @staticmethod
    def results(papers):
        return ({p["id"]: p for p in papers}, [], [], {"papers": [{"id": p["id"]} for p in papers]}, None)

    def test_topic_and_title_have_independent_limits_and_routes(self):
        candidates = [
            {**self.papers[0], "title": "Never overwrite"},
            {**self.papers[1], "id": "different", "title": "Graph SEARCH-1."},
            *self.papers[2:],
        ]
        with patch.object(literature, "run", return_value=self.results(candidates)) as agent:
            done = self.wait(self.post("jobs", kind="discover", intent="topic")["id"])
            self.assertEqual(done["state"], "done")
            self.assertEqual(done["data"]["added"], 5)
            self.assertEqual(self.inbox(), [f"p{i}" for i in range(7)])
            self.assertEqual(agent.call_args.args[0]["model"], "fixture-search")
            self.assertEqual(agent.call_args.args[1]["count"], 5)
            self.assertEqual(len(self.app.cards.enqueue.call_args.args[1]), 5)
            agent.return_value = self.results(
                [*candidates, {"id": "exact", "title": "Graph search", "url": "https://example.test/exact"}]
            )
            done = self.wait(
                self.post(
                    "jobs",
                    kind="discover",
                    intent="title",
                    query="Graph search",
                    openCode={"provider": "opencode", "model": "fixture/test#high"},
                )["id"]
            )
            self.assertEqual(done["data"]["added"], 1)
            self.assertEqual(agent.call_args.args[0]["model"], "fixture/test#high")
            agent.return_value = self.results(self.papers[7:])
            partial = self.wait(
                self.post(
                    "jobs",
                    kind="discover",
                    intent="title",
                    query="Graph",
                    openCode={"provider": "opencode", "model": "fixture/test"},
                )["id"]
            )
            self.assertEqual(partial["data"]["added"], 3)
            self.assertEqual(self.inbox()[7], "exact")
            with self.app.store.db() as db:
                self.assertEqual(self.app.store.paper(db, self.project, "p0")["title"], "Graph search 0")
                self.assertEqual(
                    self.app.store.project(db, self.project)["settings"]["search"]["provider"], "codex"
                )
            done = self.wait(
                self.post(
                    "jobs",
                    kind="discover",
                    intent="title",
                    query="Completely unrelated",
                    openCode={"provider": "opencode", "model": "fixture/test"},
                )["id"]
            )
            self.assertEqual(done["data"]["added"], 0)
            with self.assertRaises(ValueError):
                self.post("jobs", kind="discover", intent="title", query="   ")

    def test_external_queues_one_search_per_status_change_and_skips_duplicate_edits(self):
        started, release = Event(), Event()
        calls = []

        def fake(route, topic, seeds, _progress):
            calls.append((route["model"], topic["intent"], seeds[0]["id"]))
            started.set()
            release.wait(5)
            return self.results(self.papers)

        with patch.object(literature, "run", side_effect=fake):
            first = self.post("decision", paper="p0", status="external")["searchJob"]
            self.assertTrue(started.wait(3))
            self.assertNotIn(
                "searchJob", self.post("decision", paper="p0", status="external", note="New note")
            )
            second = self.post("decision", paper="p1", status="external")["searchJob"]
            self.assertEqual(len(calls), 1)
            release.set()
            for job in (first, second):
                self.assertEqual(self.wait(job)["data"]["added"], 1)
        self.assertEqual(calls, [("fixture-search", "similar", "p0"), ("fixture-search", "similar", "p1")])
        self.assertEqual(self.inbox(), ["p2", "p3"])

    def test_cancel_and_undo_discard_late_results(self):
        started, release = Event(), Event()

        def fake(*_):
            started.set()
            release.wait(5)
            return self.results(self.papers)

        with patch.object(literature, "run", side_effect=fake) as agent:
            first = self.post("jobs", kind="discover", intent="topic")["id"]
            self.assertTrue(started.wait(3))
            second = self.post("decision", paper="p0", status="external")["searchJob"]
            self.post("undo")
            self.assertTrue(self.post("cancel-search", job=first)["cancelled"])
            release.set()
            self.app.pool.shutdown()
            self.assertEqual(agent.call_count, 1)
        for job in (first, second):
            self.assertEqual(self.wait(job)["state"], "cancelled")
        self.assertEqual(self.inbox(), ["p0", "p1"])
        self.app.cards.enqueue.assert_not_called()

    def test_agent_failure_uses_ranked_catalogs_without_streaming_unrelated_hits(self):
        def catalog(_queries, _seeds, progress, **_kwargs):
            batch = [
                {"id": "other", "title": "Fish biology", "url": "https://example.test/fish"},
                *self.papers,
            ]
            progress(65, batch=batch)
            self.assertEqual(self.inbox(), ["p0", "p1"])
            return batch, [], []

        with (
            patch.object(
                literature,
                "run",
                return_value=({}, [], [], {}, providers.ProviderError("offline", "quota")),
            ),
            patch.object(sources, "discover", side_effect=catalog),
        ):
            result = self.app.discover(
                self.project, self.config, {"intent": "similar", "seed": "p0"}, Mock()
            )
        self.assertEqual(result["added"], 1)
        self.assertEqual(result["modelIssue"]["code"], "quota")
        self.assertEqual(self.inbox(), ["p0", "p1", "p2"])

    def test_title_lookup_enriches_fast_hits_before_card_generation(self):
        candidate = {
            "id": "arxiv:2301.00001",
            "title": "Graph search",
            "origin": "alphaXiv Title",
            "arxiv": "2301.00001",
            "url": "https://arxiv.org/abs/2301.00001",
        }
        with (
            patch.object(literature, "run", return_value=self.results([candidate])),
            patch.object(
                sources,
                "arxiv_query",
                return_value=[{**candidate, "abstract": "Original abstract", "authors": ["First Author"]}],
            ) as fetch,
        ):
            done = self.wait(
                self.post(
                    "jobs",
                    kind="discover",
                    intent="title",
                    query="Graph search",
                    openCode={"provider": "opencode", "model": "fixture/test"},
                )["id"]
            )
        self.assertEqual(done["data"]["added"], 1)
        fetch.assert_called_once_with({"id_list": "2301.00001"})
        with self.app.store.db() as db:
            saved = self.app.store.paper(db, self.project, candidate["id"])
            self.assertEqual(saved["abstract"], "Original abstract")
            self.assertEqual(saved["authors"], ["First Author"])

    def test_builtin_and_api_ranking_keep_focused_limits(self):
        config = self.config
        route = {"provider": "builtin"}
        config["settings"]["search"] = route
        with (
            patch.object(sources, "discover", return_value=(self.papers, [], [])),
            patch.object(providers, "generate") as api,
            patch.object(literature, "run", side_effect=AssertionError),
        ):
            initial = self.app.discover(self.project, config, {"intent": "topic"}, Mock())
            self.assertEqual(initial["added"], 5)
            api.assert_not_called()
            route.update(provider="api", model="fixture-only")
            api.side_effect = [{"queries": ["method"]}, {"papers": [{"id": "p11"}]}]
            single = self.app.discover(self.project, config, {"intent": "similar", "seed": "p1"}, Mock())
            self.assertEqual(single["added"], 1)
            self.assertEqual(api.call_args.args[2]["seed"]["title"], "Graph search 1")
            self.assertEqual(self.inbox()[-1], "p11")
