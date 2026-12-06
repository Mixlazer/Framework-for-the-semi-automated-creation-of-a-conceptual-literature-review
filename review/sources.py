"""Scholarly metadata and source-text acquisition."""

import json
import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor, as_completed
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic, sleep, time
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, build_opener
from xml.etree import ElementTree

from .providers import read_http_bytes, request_json
from .store import source_blocks

ARXIV = re.compile(r"(?:[a-z.\-]+/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?", re.I)
DOI = re.compile(r"10\.\d{4,9}/[^\s]+", re.I)
S2 = "https://api.semanticscholar.org/graph/v1"
S2_FIELDS = "paperId,title,abstract,year,authors,externalIds,url,openAccessPdf"
OPENALEX = "https://api.openalex.org/works"
CROSSREF = "https://api.crossref.org/works"
ATOM = "https://export.arxiv.org/api/query"
ATOM_NS = {"a": "http://www.w3.org/2005/Atom"}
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
    params["api_key"] = os.environ["REVIEW_OPENALEX_API_KEY"]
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


def search_alex(query):
    response = alex_request(search=query, per_page=14)
    return [alex_paper(p) for p in response.get("results", []) if p.get("display_name")]


def s2_identifier(paper):
    if paper.get("s2"):
        return paper["s2"]
    if paper.get("arxiv"):
        return "ARXIV:" + re.sub(r"v\d+$", "", paper["arxiv"])
    if paper.get("doi"):
        return "DOI:" + paper["doi"]
    return None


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


def openresearch_cli():
    override = os.getenv("REVISION_ORX_CLI")
    found = shutil.which("orx")
    if override or found:
        exe = Path(override or found)
        if exe.is_absolute() and exe.is_file() and (os.name != "nt" or exe.suffix.lower() == ".exe"):
            return exe
        return None
    if os.name == "nt":
        program = Path.home() / "AppData" / "Local" / "Programs" / "OpenResearch" / "orx.exe"
        if program.is_file():
            return program
    return None


def search_alphaxiv(query):
    cli = openresearch_cli()
    if not cli:
        return []
    run = subprocess.run(  # noqa: S603 - fixed CLI and flags, query is a positional argument after --
        [str(cli), "discover", "--no-telemetry", "keyword", "--limit", "12", "--", query],
        capture_output=True,
        stdin=subprocess.DEVNULL,
        timeout=22,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        check=True,
    )
    records = json.loads(run.stdout)
    if not isinstance(records, list):
        raise ValueError("Unexpected OpenResearch discovery response")
    papers = []
    for record in records[:12]:
        if not isinstance(record, dict) or record.get("source") != "alphaxiv":
            continue
        ident = str(record.get("id") or "")
        title = metadata_text(str(record.get("title") or ""))
        if not ARXIV.fullmatch(ident) or not title:
            continue
        year = str(record.get("publicationDate") or "")[:4]
        papers.append(
            {
                "id": "arxiv:" + re.sub(r"v\d+$", "", ident),
                "arxiv": ident,
                "title": title,
                "abstract": metadata_text(str(record.get("abstract") or "")),
                "year": int(year) if year.isdigit() else None,
                "url": "https://arxiv.org/abs/" + ident,
                "origin": "alphaXiv",
            }
        )
    return papers


def search_catalogs():
    catalogs = {"arXiv": search_arxiv, "Crossref": search_crossref, "Semantic Scholar": search_s2}
    if os.getenv("REVIEW_OPENALEX_API_KEY"):
        catalogs["OpenAlex"] = search_alex
    if openresearch_cli():
        catalogs["alphaXiv"] = search_alphaxiv
    return catalogs


def discover(queries, seeds, progress, *, catalog="auto"):
    catalogs = search_catalogs()
    chosen = (
        [catalog]
        if catalog != "auto"
        else [
            "arXiv",
            "Crossref",
            "OpenAlex" if os.getenv("REVIEW_OPENALEX_API_KEY") else "Semantic Scholar",
        ]
    )
    if catalog == "auto" and "alphaXiv" in catalogs:
        chosen.insert(0, "alphaXiv")
    work = [
        (name, lambda fetch=catalogs[name], query=query: (fetch(query), []))
        for query in queries[:4]
        for name in chosen
    ]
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
        except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError) as exc:
            code = getattr(exc, "code", None)
            return name, ([], []), f"{name}: HTTP {code}" if code else f"{name}: unavailable"

    found, links, warnings = {}, [], set()
    with ThreadPoolExecutor(max_workers=5) as pool:
        tasks = [pool.submit(safe, task) for task in work]
        for index, task in enumerate(as_completed(tasks), 1):
            name, (papers, edges), warning = task.result()
            if warning:
                warnings.add(warning)
            for paper in papers:
                old = found.get(paper["id"], {})
                found[paper["id"]] = {**old, **{k: v for k, v in paper.items() if v}}
            links.extend(edges)
            progress(
                round(index / len(tasks) * 65), source=name, checked=index, total=len(tasks), batch=papers
            )
    return list(found.values()), links, sorted(warnings)


def import_arxiv_text(paper):
    arxiv = paper.get("arxiv", "")
    if not ARXIV.fullmatch(arxiv):
        raise ValueError("This publication has no arXiv identifier. Paste a source excerpt instead.")
    pdftotext = shutil.which("pdftotext")
    if not pdftotext:
        raise ValueError("Install Poppler pdftotext or paste source text.")
    # Resolve a concrete revision before downloading. Citations keep the version they were checked against.
    if not re.search(r"v\d+$", arxiv):
        request = Request("https://arxiv.org/abs/" + arxiv, headers={"User-Agent": "ConceptualReview/0.1"})
        metadata = read_http_bytes(request, 20, 1_500_000).decode("utf-8", errors="replace")
        versions = re.findall(re.escape(arxiv) + r"v(\d+)", metadata, re.I)
        if not versions:
            raise ValueError("Could not resolve a stable arXiv revision. Paste source text instead.")
        arxiv += "v" + str(max(map(int, versions)))
    url = "https://arxiv.org/pdf/" + arxiv
    request = Request(url, headers={"User-Agent": "ConceptualReview/0.1"})  # noqa: S310 - fixed arXiv HTTPS origin
    pdf = read_http_bytes(request, 25, MAX_SOURCE_BYTES)
    if not pdf.startswith(b"%PDF-"):
        raise ValueError("Source PDF is missing or larger than 16 MB")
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
            timeout=35,
        )
    blocks = source_blocks(result.stdout.decode("utf-8", errors="replace"))
    if not blocks:
        raise ValueError("No searchable text in the PDF. Paste an excerpt instead.")
    return {"kind": "fulltext", "url": url, "blocks": blocks}
