"""Scholarly metadata and source-text acquisition."""

import os
import re
import shutil
import subprocess
import unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from http.client import HTTPException
from io import BytesIO
from itertools import zip_longest
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic, sleep, time
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, build_opener
from xml.etree import ElementTree

from .providers import read_http_bytes, request_json
from .store import identifiers, source_blocks

ARXIV = re.compile(r"(?:[a-z.\-]+/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?", re.I)
DOI = re.compile(r"10\.\d{4,9}/[^\s]+", re.I)
S2 = "https://api.semanticscholar.org/graph/v1"
S2_FIELDS = "paperId,title,abstract,year,authors,externalIds,url,openAccessPdf"
OPENALEX = "https://api.openalex.org/works"
CROSSREF = "https://api.crossref.org/works"
ATOM = "https://export.arxiv.org/api/query"
ATOM_NS = {"a": "http://www.w3.org/2005/Atom"}
SEARCH_LIMIT = 50
MAX_SOURCE_BYTES = 16_000_000


class CatalogLimited(OSError):
    code = 429


class CatalogLimit:
    def __init__(self, interval):
        self.interval = interval
        self.lock = Lock()
        self.next_request = 0.0
        self.blocked_until = 0.0

    def call(self, fetch):
        with self.lock:
            if monotonic() < self.blocked_until:
                raise CatalogLimited("Catalog retry window is still active")
            sleep(max(0, self.next_request - monotonic()))
            for attempt in range(2):
                self.next_request = monotonic() + self.interval
                try:
                    return fetch()
                except HTTPError as exc:
                    if exc.code != 429:
                        raise
                    delay = retry_after(exc.headers.get("Retry-After") if exc.headers else None)
                    if attempt or not 0 <= delay <= 2:
                        self.blocked_until = monotonic() + max(20, delay)
                        raise CatalogLimited("Catalog temporarily rate-limited") from exc
                    sleep(max(delay, self.interval))


def retry_after(value):
    if not value:
        return -1
    try:
        if value.strip().isdigit():
            return int(value)
        return max(0, parsedate_to_datetime(value).timestamp() - time())
    except (ValueError, TypeError, OverflowError, OSError):
        return -1


CATALOG_LIMITS = {
    "alphaXiv": CatalogLimit(0.25),
    "PubMed": CatalogLimit(0.36),
    "arXiv": CatalogLimit(3),
    "Crossref": CatalogLimit(0.25),
    "Semantic Scholar": CatalogLimit(1.1),
    "OpenAlex": CatalogLimit(0.25),
}


def metadata_text(text):
    return " ".join(unescape(re.sub(r"<[^>]{1,160}>", " ", text or "")).split())[:11000]


def s2_paper(data):
    ids = data.get("externalIds") or {}
    arxiv, doi = ids.get("ArXiv"), (ids.get("DOI") or "").lower()
    return {
        "id": "arxiv:" + arxiv if arxiv else "doi:" + doi if doi else "s2:" + data["paperId"],
        "arxiv": arxiv,
        "doi": doi,
        "s2": data["paperId"],
        "title": data["title"],
        "abstract": metadata_text(data.get("abstract")),
        "authors": [a["name"] for a in data.get("authors", []) if a.get("name")],
        "year": data.get("year"),
        "url": (
            "https://arxiv.org/abs/" + arxiv
            if arxiv
            else "https://doi.org/" + doi
            if doi
            else "https://www.semanticscholar.org/paper/" + data["paperId"]
        ),
        "origin": "Semantic Scholar",
    }


def alex_paper(data):
    openalex_id = data["id"].rsplit("/", 1)[-1]
    doi = (data.get("doi") or "").removeprefix("https://doi.org/").lower()
    found = re.fullmatch(r"10\.48550/arxiv\.(.+)", doi)
    arxiv = found[1] if found and ARXIV.fullmatch(found[1]) else None
    positions = data.get("abstract_inverted_index") or {}
    abstract = " ".join(word for _, word in sorted((p, w) for w, pp in positions.items() for p in pp))
    return {
        "id": "arxiv:" + arxiv if arxiv else "doi:" + doi if doi else "oa:" + openalex_id,
        "arxiv": arxiv,
        "doi": doi,
        "openalex": openalex_id,
        "title": data["display_name"],
        "abstract": metadata_text(abstract),
        "authors": [a["author"]["display_name"] for a in data.get("authorships", []) if a.get("author")],
        "year": data.get("publication_year"),
        "url": "https://arxiv.org/abs/" + arxiv
        if arxiv
        else "https://doi.org/" + doi
        if doi
        else "https://openalex.org/" + openalex_id,
        "origin": "OpenAlex",
    }


def crossref_paper(data):
    doi = data["DOI"].lower()
    year = (data.get("published") or {}).get("date-parts", [[None]])[0][0]
    found = re.fullmatch(r"10\.48550/arxiv\.(.+)", doi)
    arxiv = found[1] if found and ARXIV.fullmatch(found[1]) else None
    return {
        "id": "arxiv:" + arxiv if arxiv else "doi:" + doi,
        "arxiv": arxiv,
        "doi": doi,
        "title": metadata_text(data["title"][0]),
        "abstract": metadata_text(data.get("abstract")),
        "authors": [
            " ".join(x for x in (a.get("given"), a.get("family")) if x)
            for a in data.get("author", [])
            if a.get("family")
        ],
        "year": year,
        "url": "https://arxiv.org/abs/" + arxiv if arxiv else "https://doi.org/" + doi,
        "origin": "Crossref",
    }


def s2_request(path, params, timeout=9):
    key = os.getenv("REVIEW_S2_API_KEY")
    return CATALOG_LIMITS["Semantic Scholar"].call(
        lambda: request_json(
            S2 + path + "?" + urlencode(params), headers={"x-api-key": key} if key else {}, timeout=timeout
        )
    )


def alex_request(path="", **params):
    if key := os.getenv("REVIEW_OPENALEX_API_KEY"):
        params["api_key"] = key
    return CATALOG_LIMITS["OpenAlex"].call(
        lambda: request_json(OPENALEX + path + "?" + urlencode(params), timeout=10)
    )


def arxiv_query(params):
    url = ATOM + "?" + urlencode({"max_results": 16, **params})
    req = Request(url, headers={"Accept": "application/atom+xml", "User-Agent": "ConceptualReview/0.1"})  # noqa: S310 - fixed arXiv HTTPS origin
    raw = CATALOG_LIMITS["arXiv"].call(lambda: read_http_bytes(req, 9, 2_000_000))
    # XML character references in arXiv records need no DOCTYPE or custom entities.
    if b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper() or b"\0" in raw:
        raise ValueError("Unexpected XML declarations in arXiv response")
    try:
        feed = ElementTree.fromstring(raw)  # noqa: S314 - bounded UTF-8 input; entity declarations rejected
    except ElementTree.ParseError as exc:
        raise ValueError("Invalid arXiv catalog response") from exc
    entries = []
    for entry in feed.findall("a:entry", ATOM_NS):
        loc = entry.findtext("a:id", "", ATOM_NS).split("/abs/")[-1]
        if not ARXIV.fullmatch(loc):
            continue
        versionless = re.sub(r"v\d+$", "", loc)
        title = metadata_text(entry.findtext("a:title", "", ATOM_NS))
        date = entry.findtext("a:published", "", ATOM_NS)
        if title:
            entries.append(
                {
                    "id": "arxiv:" + versionless,
                    "arxiv": loc,
                    "title": title,
                    "authors": [a.text for a in entry.findall("a:author/a:name", ATOM_NS) if a.text],
                    "year": int(date[:4]) if date[:4].isdigit() else None,
                    "abstract": metadata_text(entry.findtext("a:summary", "", ATOM_NS)),
                    "url": "https://arxiv.org/abs/" + loc,
                    "origin": "arXiv",
                }
            )
    return entries


def search_arxiv(query):
    words = [
        w
        for w in re.findall(r"[^\W_]+", query.casefold())
        if len(w) > 2 and w not in {"the", "and", "for", "from", "with", "what", "about", "does", "can"}
    ]
    if not words:
        return []
    keywords = " AND ".join('all:"' + w + '"' for w in dict.fromkeys(words[:5]))
    return arxiv_query({"search_query": keywords, "sortBy": "relevance"})


def search_s2(query):
    response = s2_request("/paper/search", {"query": query, "limit": 16, "fields": S2_FIELDS})
    return [s2_paper(p) for p in response.get("data", []) if p.get("title") and p.get("paperId")]


def crossref_request(path="", **params):
    if mailto := os.getenv("REVIEW_CROSSREF_MAILTO"):
        params["mailto"] = mailto
    query = "?" + urlencode(params) if params else ""
    return CATALOG_LIMITS["Crossref"].call(lambda: request_json(CROSSREF + path + query, timeout=9))


def search_crossref(query):
    response = crossref_request(
        **{
            "query.bibliographic": query,
            "rows": 12,
            "filter": "type:journal-article,type:proceedings-article,type:posted-content",
        }
    )
    return [
        crossref_paper(p) for p in response["message"].get("items", []) if p.get("title") and p.get("DOI")
    ]


PRIORITIES = ("default", "recency", "historical", "popular")
DISCOVERY = ("alphaXiv", "alphaXiv Semantic", "OpenAlex", "bioRxiv", "PubMed")


def search_options(args):
    options = {
        k: args[k] for k in ("publishedAfter", "publishedBefore", "prioritize", "limit") if k in args
    }
    if options.get("prioritize", "default") not in PRIORITIES:
        raise ValueError("Invalid ranking priority")
    limit = options.get("limit", 15)
    if type(limit) is not int or not 1 <= limit <= SEARCH_LIMIT:
        raise ValueError(f"Expected limit from 1 to {SEARCH_LIMIT}")
    for key in ("publishedAfter", "publishedBefore"):
        if key in options:
            value = options[key]
            if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d\d-\d\d", value):
                raise ValueError("Expected YYYY-MM-DD")
            date.fromisoformat(value)
    if options.get("publishedAfter", "") > options.get("publishedBefore", "9999-12-31"):
        raise ValueError("Invalid publication window")
    return options


def in_window(published, after, before):
    if not (after or before):
        return True
    stamp = str(published or "")[:10]
    if not re.fullmatch(r"\d{4}(?:-\d\d(?:-\d\d)?)?", stamp):
        return False
    return bool(
        stamp
        and (not after or stamp >= after[: len(stamp)])
        and (not before or stamp <= before[: len(stamp)])
    )


def rerank(papers, priority, limit):
    if priority in ("recency", "historical"):
        papers.sort(
            key=lambda p: p.get("publicationDate") or ("0000" if priority == "recency" else "9999"),
            reverse=priority == "recency",
        )
    elif priority == "popular":
        papers.sort(key=lambda p: p.get("citations", 0), reverse=True)
    return papers[:limit]


def search_alex(
    query, *, bio=False, publishedAfter=None, publishedBefore=None, prioritize="default", limit=15
):
    filters = ["primary_location.source.id:S4306402567"] if bio else []
    if publishedAfter:
        filters.append("from_publication_date:" + publishedAfter)
    if publishedBefore:
        filters.append("to_publication_date:" + publishedBefore)
    size = limit if prioritize == "default" else SEARCH_LIMIT
    response = alex_request(
        search=query,
        per_page=size,
        select="id,doi,display_name,publication_date,publication_year,cited_by_count,abstract_inverted_index,authorships",
        **({"filter": ",".join(filters)} if filters else {}),
    )
    papers = []
    for row in response["results"]:
        if not row.get("display_name") or not row.get("id"):
            continue
        if not in_window(row.get("publication_date"), publishedAfter, publishedBefore):
            continue
        paper = alex_paper(row)
        paper.update(publicationDate=row.get("publication_date"), citations=row.get("cited_by_count") or 0)
        if bio:
            paper["origin"] = "bioRxiv"
        papers.append(paper)
    return rerank(papers, prioritize, limit)


def pubmed_article(node):
    pmid = node.findtext("MedlineCitation/PMID", "")
    article = node.find("MedlineCitation/Article")
    if not pmid.isdigit() or article is None:
        return None

    def content(path):
        return metadata_text(" ".join("".join(e.itertext()) for e in article.findall(path)))

    title = content("ArticleTitle")
    if not title:
        return None
    doi = node.findtext("PubmedData/ArticleIdList/ArticleId[@IdType='doi']", "").lower()
    if not DOI.fullmatch(doi):
        doi = ""
    pub = article.find("ArticleDate")
    if pub is None:
        pub = article.find("Journal/JournalIssue/PubDate")
    published = ""
    if pub is not None:
        year = pub.findtext("Year") or pub.findtext("MedlineDate", "")[:4]
        if year.isdigit() and len(year) == 4:
            published = year
            month = pub.findtext("Month", "")[:3]
            months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
            if month in months:
                month = str(months.index(month) + 1)
            if month.isdigit() and 1 <= int(month) <= 12:
                published += "-" + month.zfill(2)
                day = pub.findtext("Day", "")
                if day.isdigit() and 1 <= int(day) <= 31:
                    published += "-" + day.zfill(2)
    authors = [
        " ".join(a.findtext(k, "") for k in ("ForeName", "LastName", "CollectiveName")).strip()
        for a in article.findall("AuthorList/Author")
    ]
    return {
        "id": "doi:" + doi if doi else "pmid:" + pmid,
        "doi": doi,
        "pmid": pmid,
        "title": title,
        "authors": [a for a in authors if a],
        "year": int(published[:4]) if published else None,
        "publicationDate": published,
        "abstract": content("Abstract/AbstractText"),
        "url": "https://pubmed.ncbi.nlm.nih.gov/" + pmid + "/",
        "origin": "PubMed",
    }


def search_pubmed(
    query, *, publishedAfter=None, publishedBefore=None, prioritize="default", limit=15, feedback=None
):
    base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/"
    params = {"db": "pubmed", "tool": "Revision"}
    if email := os.getenv("REVIEW_NCBI_EMAIL"):
        params["email"] = email
    size = SEARCH_LIMIT if prioritize in ("historical", "recency") else limit
    search = dict(params, term=query, retmode="json", retmax=size, sort="relevance")
    if publishedAfter or publishedBefore:
        search.update(
            datetype="pdat",
            mindate=(publishedAfter or "1000-01-01").replace("-", "/"),
            maxdate=(publishedBefore or "3000-12-31").replace("-", "/"),
        )
    call = CATALOG_LIMITS["PubMed"].call
    data = call(lambda: request_json(base + "esearch.fcgi?" + urlencode(search), timeout=10))[
        "esearchresult"
    ]
    if data.get("ERROR"):
        raise ValueError("Invalid PubMed search")
    if feedback is not None:
        for group, field, reason in (
            ("errorlist", "phrasesnotfound", "phrases not found"),
            ("errorlist", "fieldsnotfound", "fields not found"),
            ("warninglist", "quotedphrasesnotfound", "quoted phrases not found"),
            ("warninglist", "phrasesignored", "phrases ignored"),
        ):
            terms = (data.get(group) or {}).get(field)
            if isinstance(terms, list) and terms:
                feedback.append("PubMed " + reason + ": " + ", ".join(str(term) for term in terms)[:350])
    ids = [v for v in data["idlist"][:size] if isinstance(v, str) and v.isdigit()]
    if not ids:
        return []
    req = Request(  # noqa: S310 - fixed NCBI HTTPS origin
        base + "efetch.fcgi?" + urlencode(dict(params, id=",".join(ids), retmode="xml"))
    )
    raw = call(lambda: read_http_bytes(req, 12, 16_000_000))
    # NCBI includes an external public DTD. Strip it and reject inline declarations.
    raw = re.sub(rb'<!DOCTYPE PubmedArticleSet PUBLIC "[^"]*" "[^"]*"\s*>', b"", raw, count=1)
    if b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper() or b"\0" in raw:
        raise ValueError("Unexpected PubMed XML declarations")
    try:
        root = ElementTree.fromstring(raw)  # noqa: S314 - bounded, entity declarations rejected
    except ElementTree.ParseError as exc:
        raise ValueError("Invalid PubMed XML") from exc
    if root.tag != "PubmedArticleSet":
        raise ValueError("Invalid PubMed response")
    papers = [
        p
        for node in root.findall("PubmedArticle")
        if (p := pubmed_article(node))
        and p["pmid"] in ids
        and in_window(p["publicationDate"], publishedAfter, publishedBefore)
    ]
    return rerank(papers, prioritize, limit)


def s2_identifier(paper):
    if paper.get("s2"):
        return paper["s2"]
    if paper.get("arxiv"):
        return "ARXIV:" + re.sub(r"v\d+$", "", paper["arxiv"])
    if paper.get("doi"):
        return "DOI:" + paper["doi"]
    return None


def publication_data(pairs):
    """Match the selected corpus, not the truncated neighbor list used during discovery."""
    result = {}
    identifiers = {}
    for paper, source in pairs:
        pid = paper["id"]
        result[pid] = {}
        if source["kind"] == "fulltext":
            text = " ".join(block["text"] for block in source["blocks"])
            heading = re.search(
                r"\b(?:R\s*EFERENCES|References|Bibliography|BIBLIOGRAPHY|Список литературы|Литература)\b(?!\s+(?:to|in|for|are|and|на)\b)",
                text,
            )
            if heading:
                result[pid]["bibliography"] = re.split(
                    r"\b(?:Appendix A|APPENDIX A|Appendices|APPENDICES|Приложение [A\u0410])\b",
                    text[heading.end() :],
                    maxsplit=1,
                )[0]
        ident = s2_identifier(paper) or ("PMID:" + str(paper["pmid"]) if paper.get("pmid") else None)
        if ident:
            identifiers[pid] = ident

    def fetch(ids):
        key = os.getenv("REVIEW_S2_API_KEY")
        return CATALOG_LIMITS["Semantic Scholar"].call(
            lambda: request_json(
                S2
                + "/paper/batch?fields=authors,year,citationCount,references.externalIds,references.title",
                {"ids": ids},
                headers={"x-api-key": key} if key else {},
                timeout=10,
            )
        )

    keys = list(identifiers)
    for start in range(0, len(keys), SEARCH_LIMIT):
        batch = keys[start : start + SEARCH_LIMIT]
        try:
            records = fetch([identifiers[k] for k in batch])
        except (OSError, ValueError, HTTPException):
            break
        if isinstance(records, list) and len(records) == len(batch):
            for pid, row in zip(batch, records, strict=True):
                if isinstance(row, dict):
                    result[pid]["record"] = row
    return result


def s2_neighbors(paper, direction):
    identifier = s2_identifier(paper)
    if not identifier:
        return [], []
    path = "/paper/" + quote(identifier, safe=":") + "/" + direction
    result = s2_request(path, {"limit": 12, "fields": S2_FIELDS})
    nested = "citingPaper" if direction == "citations" else "citedPaper"
    papers = [
        s2_paper(row[nested])
        for row in result.get("data", [])
        if isinstance(row.get(nested), dict) and row[nested].get("paperId") and row[nested].get("title")
    ]
    links = [
        {
            "source": p["id"] if direction == "citations" else paper["id"],
            "target": paper["id"] if direction == "citations" else p["id"],
            "kind": "cites",
            "origin": "Semantic Scholar",
        }
        for p in papers
    ]
    return papers, links


def alex_neighbors(paper):
    key = paper.get("openalex") or (
        "https://doi.org/" + paper["doi"]
        if paper.get("doi")
        else "https://doi.org/10.48550/arXiv." + paper["arxiv"]
        if paper.get("arxiv")
        else ""
    )
    if not key:
        return [], []
    work = alex_request("/" + quote(key, safe=":/"))
    papers, links = [], []
    for field in ("referenced_works", "related_works"):
        ids = [w.rsplit("/", 1)[-1] for w in work.get(field, [])[:12]]
        if not ids:
            continue
        records = alex_request(filter="openalex_id:" + "|".join(ids), per_page=len(ids))["results"]
        for record in records:
            if record.get("display_name"):
                item = alex_paper(record)
                papers.append(item)
                links.append(
                    {
                        "source": paper["id"],
                        "target": item["id"],
                        "kind": "cites" if field == "referenced_works" else "related",
                        "origin": "OpenAlex",
                    }
                )
    for record in alex_request(filter="cites:" + work["id"].rsplit("/", 1)[-1], per_page=10)["results"]:
        if record.get("display_name"):
            item = alex_paper(record)
            papers.append(item)
            links.append(
                {"source": item["id"], "target": paper["id"], "kind": "cites", "origin": "OpenAlex"}
            )
    return papers, links


def crossref_neighbors(paper):
    if not paper.get("doi"):
        return [], []
    data = crossref_request("/" + quote(paper["doi"], safe="/"))["message"]
    references = [r["DOI"] for r in data.get("reference", []) if r.get("DOI")][:8]

    def fetch(doi):
        try:
            return crossref_paper(crossref_request("/" + quote(doi, safe="/"))["message"])
        except (OSError, ValueError, KeyError, TypeError):
            return None

    with ThreadPoolExecutor(max_workers=4) as pool:
        papers = [p for p in pool.map(fetch, references) if p]
    return papers, [
        {"source": paper["id"], "target": p["id"], "kind": "cites", "origin": "Crossref"} for p in papers
    ]


class BibliographyLinks(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.identifiers = []

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        href = dict(attrs).get("href", "")
        match = re.match(r"https?://(?:www\.)?arxiv\.org/(?:abs|pdf)/([^?#]+)", href, re.I)
        ident = match[1].removesuffix(".pdf") if match else ""
        if ARXIV.fullmatch(ident):
            self.identifiers.append(re.sub(r"v\d+$", "", ident))


def arxiv_neighbors(paper):
    ident = paper.get("arxiv") or ""
    if not ARXIV.fullmatch(ident):
        return [], []
    req = Request("https://arxiv.org/html/" + ident, headers={"User-Agent": "ConceptualReview/0.1"})
    with build_opener().open(req, timeout=9) as response:
        html = response.read(4_000_000).decode("utf-8", errors="replace")
    start = re.search(r'<section\b[^>]*class="[^"]*\bltx_bibliography\b', html)
    if not start:
        return [], []
    section = html[start.start() :].partition("</section>")[0]
    parser = BibliographyLinks()
    parser.feed(section)
    base = re.sub(r"v\d+$", "", ident)
    ids = list(dict.fromkeys(i for i in parser.identifiers if i != base))[:10]
    papers = arxiv_query({"id_list": ",".join(ids), "max_results": len(ids)}) if ids else []
    return papers, [
        {"source": paper["id"], "target": item["id"], "kind": "cites", "origin": "arXiv bibliography"}
        for item in papers
    ]


def search_alphaxiv(
    query,
    *,
    semantic=False,
    fast=False,
    publishedAfter=None,
    publishedBefore=None,
    prioritize="default",
    limit=15,
):
    params = {"q": query, "prioritize": prioritize}
    if publishedAfter:
        params["publishedAfter"] = publishedAfter
    if publishedBefore:
        params["publishedBefore"] = publishedBefore
    strategy = "embedding" if semantic else "keyword"
    url = "https://api.alphaxiv.org/search/v2/paper/discover/" + strategy + "?" + urlencode(params)
    if fast:
        url = "https://api.alphaxiv.org/search/v2/paper/fast?" + urlencode(
            {"q": query, "includePrivate": "false"}
        )
    records = CATALOG_LIMITS["alphaXiv"].call(lambda: request_json(url, timeout=12))
    if not isinstance(records, list):
        raise ValueError("Unexpected alphaXiv response")
    papers = []
    for record in records:
        if not isinstance(record, dict):
            continue
        ident = record.get("paperId") if isinstance(record.get("paperId"), str) else ""
        title = metadata_text(record["title"]) if isinstance(record.get("title"), str) else ""
        if not ARXIV.fullmatch(ident) or not title:
            continue
        if not in_window(record.get("publicationDate"), publishedAfter, publishedBefore):
            continue
        year = str(record.get("publicationDate") or "")[:4]
        papers.append(
            {
                "id": "arxiv:" + re.sub(r"v\d+$", "", ident),
                "arxiv": ident,
                "title": title,
                "abstract": metadata_text(record["abstract"])
                if isinstance(record.get("abstract"), str)
                else "",
                "year": int(year) if year.isdigit() else None,
                "url": "https://arxiv.org/abs/" + ident,
                "origin": "alphaXiv Title" if fast else "alphaXiv",
                "publicationDate": record.get("publicationDate"),
                "votes": record.get("votes", 0),
                "snippets": [
                    {"page": s.get("pageNumber"), "text": metadata_text(s["snippet"])[:400]}
                    for s in (record["snippets"] if isinstance(record.get("snippets"), list) else [])[:2]
                    if isinstance(s, dict) and isinstance(s.get("snippet"), str)
                ],
            }
        )
    return papers[:limit]


def search_catalogs(feedback=None):
    return {
        "alphaXiv": search_alphaxiv,
        "alphaXiv Title": lambda q, **opts: search_alphaxiv(q, fast=True, **opts),
        "alphaXiv Semantic": lambda q, **opts: search_alphaxiv(q, semantic=True, **opts),
        "OpenAlex": search_alex,
        "bioRxiv": lambda q, **opts: search_alex(q, bio=True, **opts),
        "PubMed": lambda q, **opts: search_pubmed(q, feedback=feedback, **opts),
        "arXiv": search_arxiv,
        "Crossref": search_crossref,
        "Semantic Scholar": search_s2,
    }


def automatic_catalogs(query):
    if re.search(
        r"biomed|clinical|patient|medical|disease|therap|клинич|пациент|медицин|терап|заболев", query, re.I
    ):
        return ["PubMed", "OpenAlex", "Crossref"]
    if re.search(r"biology|genom|protein|biolog|биолог|геном|белк", query, re.I):
        return ["bioRxiv", "PubMed", "OpenAlex"]
    return ["alphaXiv", "alphaXiv Semantic", "OpenAlex", "arXiv", "Crossref", "Semantic Scholar"]


def normalized_title(title):
    return re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", title).casefold()).strip()


def discovery_keys(paper):
    keys = {"id:" + paper["id"], *identifiers(paper)}
    if title := normalized_title(paper["title"]):
        keys.add("title:" + title)
    return keys


def merge_hit(found, paper, limit=SEARCH_LIMIT):
    ident = paper["id"]
    if ident not in found:
        keys = identifiers(paper)
        title = normalized_title(paper["title"])
        for other in found.values():
            if keys & identifiers(other) or (
                title
                and other.get("origin") != paper.get("origin")
                and title == normalized_title(other["title"])
                and not any(
                    paper.get(k) and other.get(k) and paper[k] != other[k]
                    for k in ("arxiv", "doi", "pmid", "openalex", "year")
                )
            ):
                ident = other["id"]
                break
    if ident not in found and len(found) >= limit:
        return None
    old = found.get(ident, {})
    if old.get("origin") == "alphaXiv":
        old, paper = paper, old
    found[ident] = {**old, **{k: v for k, v in paper.items() if v or k not in old}, "id": ident}
    return found[ident]


def discover(queries, seeds, progress, *, catalog="auto", **options):
    options = search_options(options)
    if (
        options
        and catalog not in (*DISCOVERY, "auto")
        and not (catalog == "alphaXiv Title" and set(options) == {"limit"})
    ):
        raise ValueError("This catalog does not support discovery controls")
    feedback = []
    catalogs = search_catalogs(feedback)
    work = []
    for query in queries[:4]:
        chosen = automatic_catalogs(query) if catalog == "auto" else [catalog]
        for name in chosen:
            if options and name not in (*DISCOVERY, "alphaXiv Title"):
                continue
            phrases = [query]
            if name == "alphaXiv":
                acronyms = [
                    w
                    for w in re.findall(r"\b[A-Za-z][A-Za-z0-9-]{1,9}\b", query)
                    if sum(c.isupper() for c in w) >= 2
                ]
                if acronyms and " ".join(acronyms) != query:
                    phrases.append(" ".join(acronyms))
            work.extend(
                (name, lambda fetch=catalogs[name], q=q: (fetch(q, **options), [])) for q in phrases
            )
    for seed in seeds[:3]:
        if seed.get("arxiv"):
            work.append(("arXiv bibliography", lambda seed=seed: arxiv_neighbors(seed)))
        work.extend(
            ("Semantic Scholar", lambda seed=seed, d=d: s2_neighbors(seed, d))
            for d in ("references", "citations")
        )
        if os.getenv("REVIEW_OPENALEX_API_KEY"):
            work.append(("OpenAlex", lambda seed=seed: alex_neighbors(seed)))
        if seed.get("doi"):
            work.append(("Crossref", lambda seed=seed: crossref_neighbors(seed)))

    def safe(task):
        name, fetch = task
        try:
            return name, fetch(), None
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
            code = getattr(exc, "code", None)
            return name, ([], []), f"{name}: HTTP {code}" if code else f"{name}: unavailable"

    found, links, warnings, aliases = {}, [], set(), {}
    batches = [()] * len(work)
    with ThreadPoolExecutor(max_workers=5) as pool:
        tasks = {pool.submit(safe, task): i for i, task in enumerate(work)}
        for index, task in enumerate(as_completed(tasks), 1):
            name, (papers, edges), warning = task.result()
            if warning:
                warnings.add(warning)
            batches[tasks[task]] = papers[:SEARCH_LIMIT]
            links.extend(edges)
            progress(
                round(index / len(tasks) * 65),
                source=name,
                checked=index,
                total=len(tasks),
                batch=batches[tasks[task]],
            )
    # Interleave per-source ranks so the fastest API cannot fill the whole tool response.
    for row in zip_longest(*batches):
        for paper in row:
            if paper and (hit := merge_hit(found, paper, options.get("limit", SEARCH_LIMIT))):
                aliases[paper["id"]] = hit["id"]
    remap_links(links, aliases)
    return list(found.values()), links, sorted(warnings.union(feedback))


def remap_links(links, aliases):
    for edge in links:
        for key in ("source", "target"):
            edge[key] = aliases.get(edge[key], edge[key])


def import_arxiv_text(paper):
    arxiv = paper.get("arxiv", "")
    if not ARXIV.fullmatch(arxiv):
        raise ValueError("This publication has no arXiv identifier. Paste a source excerpt instead.")
    # Resolve a concrete revision before downloading. Citations keep the version they were checked against.
    if not re.search(r"v\d+$", arxiv):
        request = Request("https://arxiv.org/abs/" + arxiv, headers={"User-Agent": "ConceptualReview/0.1"})
        metadata = read_http_bytes(request, 20, 1_500_000).decode("utf-8", errors="replace")
        versions = re.findall(re.escape(arxiv) + r"v(\d+)", metadata, re.I)
        if not versions:
            raise ValueError("Could not resolve a stable arXiv revision. Paste source text instead.")
        arxiv += "v" + str(max(map(int, versions)))
    url = "https://arxiv.org/pdf/" + arxiv
    return import_pdf(url)


def import_pdf(url):
    request = Request(url, headers={"User-Agent": "ConceptualReview/0.1"})  # noqa: S310 - allowlisted HTTPS origins only
    pdf = read_http_bytes(request, 25, MAX_SOURCE_BYTES)
    return pdf_source(pdf, url)


def pdf_source(pdf, url):
    if not pdf.startswith(b"%PDF-") or len(pdf) > MAX_SOURCE_BYTES:
        raise ValueError("Source PDF is missing or larger than 16 MB")
    blocks = source_blocks(pdf_text(pdf))
    if not blocks:
        raise ValueError("No searchable text in the PDF. Add the complete article text.")
    return {"kind": "fulltext", "url": url, "blocks": blocks}


def pdf_text(pdf):
    pdftotext = shutil.which("pdftotext")
    if not pdftotext:
        # Packaged desktop builds also work without a system Poppler installation.
        try:
            from pypdf import PdfReader

            return "".join(page.extract_text() for page in PdfReader(BytesIO(pdf)).pages)
        except Exception as exc:
            raise ValueError("Could not read the PDF. Add the complete article text.") from exc
    with TemporaryDirectory(prefix="review-paper-") as cwd:
        file = Path(cwd) / "paper.pdf"
        file.write_bytes(pdf)
        result = subprocess.run(  # noqa: S603 - resolved Poppler executable, temporary input
            [
                pdftotext,
                "-enc",
                "UTF-8",
                str(file),
                "-",
            ],
            check=True,
            capture_output=True,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            timeout=35,
        )
    return result.stdout.decode("utf-8", errors="replace")


# Use fixed academic hosts. Catalog URLs and redirects are not trusted as arbitrary download targets.
PDF_HOSTS = {
    "aclanthology.org",
    "openreview.net",
    "proceedings.mlr.press",
    "papers.nips.cc",
    "proceedings.neurips.cc",
    "www.jmlr.org",
    "jmlr.org",
    "openaccess.thecvf.com",
    "acm.org",
    "dl.acm.org",
    "www.nature.com",
    "link.springer.com",
    "www.mdpi.com",
    "journals.plos.org",
    "www.frontiersin.org",
    "pdfs.semanticscholar.org",
    "pmc.ncbi.nlm.nih.gov",
    "europepmc.org",
    "www.sciencedirect.com",
}
IMPORT_ERRORS = (OSError, ValueError, HTTPException, subprocess.SubprocessError)


def import_full_text(paper):
    if paper.get("arxiv"):
        return import_arxiv_text(paper)
    doi = paper.get("doi") or ""
    if doi.lower().startswith("10.48550/arxiv."):
        return import_arxiv_text({"arxiv": doi[len("10.48550/arxiv.") :]})
    urls = [paper.get("url")]
    key = paper.get("openalex") or ("https://doi.org/" + doi if doi else "")
    if key:
        try:
            record = alex_request("/" + quote(key, safe=":/"))
            locations = record.get("locations") if isinstance(record, dict) else None
            if isinstance(locations, list):
                urls.extend(
                    item.get("pdf_url")
                    for item in locations
                    if isinstance(item, dict) and item.get("is_oa")
                )
        except (OSError, HTTPException, ValueError):
            pass
    identifier = s2_identifier(paper) or ("PMID:" + paper["pmid"] if paper.get("pmid") else None)
    if identifier:
        try:
            record = s2_request(
                "/paper/" + quote(identifier, safe=":"), {"fields": "externalIds,openAccessPdf"}
            )
            if isinstance(record, dict):
                if isinstance(pdf := record.get("openAccessPdf"), dict):
                    urls.append(pdf.get("url"))
                if isinstance(external := record.get("externalIds"), dict):
                    arxiv = external.get("ArXiv")
                    if isinstance(arxiv, str) and ARXIV.fullmatch(arxiv):
                        return import_arxiv_text({"arxiv": arxiv})
        except IMPORT_ERRORS:
            pass
    for url in dict.fromkeys(u for u in urls if isinstance(u, str)):
        try:
            parts = urlsplit(url)
            if parts.scheme != "https" or parts.username is not None or parts.port is not None:
                continue
            if parts.hostname == "arxiv.org":
                ident = parts.path.removeprefix("/pdf/").removeprefix("/abs/").removesuffix(".pdf")
                if ARXIV.fullmatch(ident):
                    return import_arxiv_text({"arxiv": ident})
            if parts.netloc in PDF_HOSTS:
                return import_pdf(url)
        except IMPORT_ERRORS:
            continue
    raise ValueError("No readable open PDF found. Add the complete article text.")
