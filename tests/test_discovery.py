"""Exercise the desktop literature tools without external CLIs or network access."""

import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

from review import literature, sources


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.session = literature.Literature([], Mock())

    def search(self, catalog, **options):
        return self.session.call("search_papers", {"query": "graph search", "catalog": catalog, **options})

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
