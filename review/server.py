"""Single-user loopback HTTP service and persistent job runner."""

import argparse
import json
import logging
import os
import re
import socket
import subprocess
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import suppress
from hashlib import sha256
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import parse_qs, unquote, urlsplit

from . import agents, cards, embeddings, figures, knowledge, literature, providers, sources, workspaces
from .store import LANGUAGES, Store, dumps, source_blocks

WEB = Path(__file__).resolve().parents[1] / "web"
LOG = logging.getLogger("review")
MAX_BODY = 600_000
VERIFIED_TERMS = b"verified-terms"
JOB_NAMES = {"discover", "research", "build", "import", "answer"}
SEARCH_COUNTS = {"topic": 5, "title": 3, "similar": 1}


class SearchCancelled(ValueError):
    """A search was cancelled before it could publish its results."""


STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
}


def line(data, field, limit):
    value = data.get(field, "")
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    return value.strip()[:limit]


def object_field(data, field):
    value = data.get(field, {})
    if not isinstance(value, dict):
        raise ValueError(f"{field} must be an object")
    return value


def card_route(data):
    route = providers.validate_route(object_field(data, "cards"))
    if route["provider"] not in ("builtin", "opencode", "codex"):
        raise ValueError("Invalid card provider")
    if route["provider"] == "opencode" and not route["model"]:
        raise ValueError("Choose an OpenCode model for cards")
    return route


def language_of(data):
    language = data.get("language")
    if language not in LANGUAGES:
        raise ValueError("Invalid language")
    return language


class InvalidPaperIdentifier(ValueError):
    pass


def paper_input(body):
    identifier = line(body, "identifier", 280)
    abstract = line(body, "abstract", 11000)
    title = line(body, "title", 350)
    if identifier.startswith(("https://doi.org/", "http://doi.org/")):
        identifier = identifier.split("doi.org/", 1)[1]
    if identifier.startswith(("https://arxiv.org/", "http://arxiv.org/")):
        identifier = (
            urlsplit(identifier)
            .path.lstrip("/")
            .removeprefix("abs/")
            .removeprefix("pdf/")
            .removesuffix(".pdf")
        )
    if sources.ARXIV.fullmatch(identifier):
        arxiv = re.sub(r"v\d+$", "", identifier)
        try:
            return sources.arxiv_query({"id_list": identifier, "max_results": 1})[0]
        except (OSError, ValueError, KeyError, TypeError, IndexError):
            if title:
                return {
                    "id": "arxiv:" + arxiv,
                    "url": "https://arxiv.org/abs/" + identifier,
                    "arxiv": identifier,
                    "title": title,
                    "abstract": abstract,
                    "origin": "Manual",
                }
    if sources.DOI.fullmatch(identifier):
        doi = identifier.lower()
        from urllib.parse import quote

        try:
            result = sources.crossref_request("/" + quote(doi, safe="/"))
            found = sources.crossref_paper(result["message"])
            if abstract and not found.get("abstract"):
                found.update(abstract=abstract, abstractIsExcerpt=True)
            return found
        except (OSError, ValueError, KeyError, TypeError):
            if title:
                return {
                    "id": "doi:" + doi,
                    "url": "https://doi.org/" + doi,
                    "doi": doi,
                    "title": title,
                    "abstract": abstract,
                    "origin": "Manual",
                }
    if title:
        url = urlsplit(identifier)
        if url.scheme == "https" and url.hostname and not url.username and not url.password:
            return {
                "id": "manual:" + sha256(identifier.encode()).hexdigest()[:20],
                "url": identifier,
                "title": title,
                "abstract": abstract,
                "origin": "Manual",
            }
    raise InvalidPaperIdentifier(
        "Enter an arXiv ID or DOI. If lookup fails, provide the title, or enter an HTTPS URL and title."
    )


class App:
    def __init__(
        self, path, *, workspace_root=None, folder_picker=None, cli_picker=None, export_picker=None
    ):
        self.store = Store(path)
        self.workspace_root = (
            Path(workspace_root or self.store.path.parent / "projects").expanduser().resolve()
        )
        self.cards = cards.CardQueue(self.store)
        self.workspace_lock = Lock()
        self.folder_picker = folder_picker
        self.cli_picker = cli_picker
        self.export_picker = export_picker
        self.pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="review-work")

    def capabilities(self):
        return {
            "agentCards": True,
            "cardPhotos": bool(os.getenv("REVIEW_CARD_API_KEY")),
            "localProjects": True,
            "folderPicker": self.folder_picker is not None,
            "nativeDesktop": os.name == "nt",
            "defaultWorkspace": str(self.workspace_root),
            "embeddings": embeddings.available(),
            "cliPicker": self.cli_picker is not None,
            "exportPicker": self.export_picker is not None,
        }

    def sync_workspace(self, project):
        with self.workspace_lock, self.store.db() as db:
            try:
                # Release the read snapshot before file I/O and the pending_sync write.
                with db:
                    db.execute("BEGIN")
                    location = workspaces.available_workspace(self.store.project(db, project)["workspace"])
                    snapshot = self.store.snapshot(db, project) if location else None
                if location:
                    workspaces.materialize(location, snapshot)
            except (OSError, ValueError):
                db.execute("INSERT OR IGNORE INTO pending_sync VALUES(?)", (project,))
                LOG.warning("Could not update workspace files for project %s", project)
                return False
            db.execute("DELETE FROM pending_sync WHERE project=?", (project,))
        return True

    def new_project(self, body):
        name, question = line(body, "title", 150), line(body, "question", 900)
        if not name:
            raise ValueError("Project name is required")
        language = language_of(body)
        settings = {
            role: providers.validate_route(object_field(body, role)) for role in ("search", "verify")
        }
        settings["cards"] = card_route(body)
        settings["workspaceId"] = uuid.uuid4().hex
        settings["autoPhotos"] = bool(os.getenv("REVIEW_CARD_API_KEY")) and body.get("autoPhotos") is True
        try:
            parent = workspaces.project_parent(line(body, "parentFolder", 4096), self.workspace_root)
            with workspaces.create_folder(parent, name) as folder, self.store.db() as db:
                project = db.execute(
                    """INSERT INTO projects(id,title,question,language,settings,workspace)
                       SELECT COALESCE(MAX(id),0)+1,?,?,?,?,?
                       FROM (SELECT id FROM projects UNION ALL SELECT id FROM removed_projects)""",
                    (name, question or name, language, dumps(settings), str(folder)),
                ).lastrowid
                workspaces.materialize(folder, self.store.snapshot(db, project), creating=True)
        except OSError as exc:
            raise ValueError("Could not create the review files in the chosen folder") from exc
        return {"id": project, "workspace": str(folder)}

    def get(self, route, query):
        project = int(query.get("project", ["1"])[0])
        if route == "/api/publications":
            with self.store.db() as db:
                db.execute("BEGIN")
                pairs, _ = knowledge.evidence_payload(self.store, db, project)
            return sources.publication_data(pairs)
        if route == "/api/figures":
            with self.store.db() as db:
                paper = self.store.paper(db, project, query.get("paper", [""])[0])
            return figures.for_card(paper.get("arxiv"))
        with self.store.db() as db:
            if route == "/api/verified-terms":
                row = db.execute(
                    """SELECT c.data FROM review_cache c JOIN projects p ON p.id=c.project
                    WHERE p.id=? AND c.request=? AND p.revision=json_extract(c.data,'$.revision')
                    AND p.language=json_extract(c.data,'$.language')""",
                    (project, VERIFIED_TERMS),
                ).fetchone()
                if not row:
                    raise LookupError("Verified terms are no longer available")
                return json.loads(row[0])
            if route == "/api/card":
                return self.cards.get(project, query.get("paper", [""])[0])
            if route == "/api/state":
                if query.get("home") == ["1"]:
                    return {
                        "project": None,
                        "projects": self.store.projects(db),
                        "capabilities": self.capabilities(),
                    }
                if project == 1:
                    first = db.execute("SELECT MIN(id) FROM projects").fetchone()[0]
                    if first is None:
                        return {"project": None, "projects": [], "capabilities": self.capabilities()}
                    project = first
                pending = db.execute("SELECT 1 FROM pending_sync WHERE project=?", (project,)).fetchone()
                warning = bool(pending and not self.sync_workspace(project))
                db.execute("BEGIN")
                active = db.execute("SELECT DISTINCT project FROM jobs WHERE state IN ('queued','running')")
                snapshot = self.store.snapshot(db, project)
                pending_index = db.execute(
                    """SELECT json_extract(data,'$.count') FROM review_cache WHERE project=? AND request=?
                    AND json_extract(data,'$.revision')=? AND json_extract(data,'$.language')=?""",
                    (
                        project,
                        VERIFIED_TERMS,
                        snapshot["project"]["revision"],
                        snapshot["project"]["language"],
                    ),
                ).fetchone()
                if pending_index:
                    snapshot["verifiedTerms"] = pending_index[0]
                statuses = {
                    r["paper"]: (r["id"], r["state"])
                    for r in db.execute(
                        "SELECT id,paper,state FROM reading_guides WHERE project=?", (project,)
                    )
                }
                for paper in snapshot["papers"]:
                    if paper["id"] in statuses:
                        paper["guide"] = statuses[paper["id"]]
                answer = db.execute(
                    "SELECT data FROM jobs WHERE project=? AND kind='answer' AND state='done' "
                    "AND json_extract(data, '$.language')=? ORDER BY id DESC LIMIT 1",
                    (project, snapshot["project"]["language"]),
                ).fetchone()
                last_answer = json.loads(answer["data"]) if answer else None
                if last_answer and last_answer.get("corpusDigest") != self.store.corpus_digest(db, project):
                    last_answer = None
                return {
                    **snapshot,
                    "workspaceWarning": warning,
                    "lastAnswer": last_answer,
                    "capabilities": self.capabilities(),
                    "activeJobProjects": [row["project"] for row in active],
                }
            if route == "/api/catalog":
                if query.get("provider") == ["codex"] and query.get("cached") == ["1"]:
                    return agents.cached_codex_models()
                role = query.get("role", ["search"])[0]
                if role not in ("search", "verify", "cards"):
                    raise ValueError("Invalid role")
                raw = {
                    key: values[0]
                    for key, values in query.items()
                    if key in ("provider", "model", "baseUrl", "keyEnv", "auth")
                }
                return providers.catalog(raw or self.store.project(db, project)["settings"].get(role, {}))
            if route == "/api/source":
                paper = self.store.paper(db, project, query.get("paper", [""])[0])
                source = self.store.source(db, project, paper, query.get("version", [""])[0])
                block_id = query.get("block", [""])[0]
                blocks = source["blocks"]
                if block_id:
                    return {
                        **source,
                        "blocks": [b for b in blocks if b["id"] == block_id],
                        "total": len(blocks),
                    }
                offset = min(len(blocks), max(0, int(query.get("offset", ["0"])[0])))
                return {
                    **source,
                    "blocks": blocks[offset : offset + 12],
                    "total": len(blocks),
                    "offset": offset,
                }
            if route == "/api/jobs":
                self.store.project(db, project)
                rows = db.execute(
                    """SELECT id,kind,state,data FROM jobs WHERE project=? AND (
                       state IN ('queued','running') OR id IN (
                       SELECT id FROM jobs WHERE project=? ORDER BY id DESC LIMIT 20))
                       ORDER BY id DESC""",
                    (project, project),
                )
                return [{**dict(row), "data": json.loads(row["data"])} for row in rows]
            db.execute("BEGIN")
            config = self.store.project(db, project)
            review = self.store.review(db, project, config["language"])
            if route == "/api/export":
                return TextDocument(knowledge.export_index(config, review, self.store.papers(db, project)))
            if route == "/api/search":
                return self.search(db, project, config, query.get("q", [""])[0][:400])
        raise LookupError("Unknown route")

    def search(self, db, project, config, query):
        snapshot = self.store.snapshot(db, project)
        corpus = {
            p["id"]: self.store.source(db, project, p)
            for p in snapshot["papers"]
            if p["status"] in ("include", "external")
        }
        return knowledge.graph_search(
            query, config, snapshot["review"], snapshot["papers"], snapshot["links"], corpus
        )

    def post(self, route, body):
        if route == "/api/projects":
            return self.new_project(body)
        if route == "/api/pick-folder":
            if self.folder_picker is None:
                raise LookupError("A native folder picker is unavailable in this session")
            raw = line(body, "parentFolder", 4096)
            start = Path(raw).expanduser() if raw else self.workspace_root
            folder = self.folder_picker(start if start.is_absolute() and start.is_dir() else Path.home())
            return {"folder": folder}
        if route == "/api/choose-cli":
            if self.cli_picker is None:
                raise LookupError("A native CLI picker is unavailable in this session")
            provider = agents.cli_name(line(body, "provider", 30))
            if provider not in agents.COMMANDS:
                raise ValueError("Unknown CLI")
            return {"chosen": self.cli_picker(provider)}
        if route == "/api/agent-login":
            try:
                agents.open_login(line(body, "provider", 30))
            except OSError as exc:
                raise ValueError("The sign-in terminal could not open") from exc
            return {"ok": True}
        project = body.get("project")
        if type(project) is not int:
            raise ValueError("Project ID required")
        if route == "/api/delete-project":
            with self.workspace_lock, self.store.db() as db:
                db.execute("BEGIN IMMEDIATE")
                self.store.delete_project(db, project, body.get("confirmTitle"))
            return {"ok": True}
        if route == "/api/save-export" and self.export_picker is not None:
            document = self.get("/api/export", {"project": [str(project)]})
            selected = self.export_picker()
            if not selected:
                return {"saved": False}
            target = Path(selected)
            if not target.is_absolute():
                raise ValueError("Choose an absolute export path")
            try:
                workspaces.atomic_text(target, document.content)
            except OSError as exc:
                raise ValueError("Could not save the Markdown export") from exc
            return {"saved": True}
        if route == "/api/card":
            paper_id = line(body, "paper", 300)
            with self.store.db() as db:
                settings = self.store.project(db, project)["settings"]
                self.store.paper(db, project, paper_id)
            self.cards.enqueue(
                project, [paper_id], settings, retry=True, regenerate=body.get("regenerate") is True
            )
            return self.cards.get(project, paper_id)
        if route in {"/api/slides", "/api/photos"}:
            with self.store.db() as db:
                config = self.store.project(db, project)
                paper = self.store.paper(db, project, line(body, "paper", 300))
                source = self.store.source(db, project, paper, prefer_full_text=True)
            language = config["language"]
            prompts = cards.PROMPTS
            if route == "/api/photos":
                return providers.card_photos(prompts["photos"], paper["title"], body.get("slides"))
            text = cards.source_text(source, paper["title"])
            summary = knowledge.paper_summary(paper, language)
            try:
                guide = providers.generate(
                    config["settings"].get("verify", {}),
                    prompts["slides"] + prompts["brief"],
                    {
                        "title": paper["title"],
                        "summary": summary,
                        "text": text,
                        "suggestedSlides": cards.suggested_slides(text or summary),
                    },
                    language,
                    cwd=config.get("workspace"),
                )
                if not isinstance(guide.get("slides"), list) or not 5 <= len(guide["slides"]) <= 14:
                    raise ValueError("Expected 5 to 14 slides")
                return guide
            except agents.ProviderError as exc:
                raise ValueError("Could not generate the reading guide") from exc
        if route == "/api/open-folder":
            with self.store.db() as db:
                folder = workspaces.available_workspace(self.store.project(db, project)["workspace"])
            if folder is None:
                raise ValueError("This review has no workspace folder")
            try:
                workspaces.open_folder(folder)
            except OSError as exc:
                raise ValueError("The workspace folder could not open") from exc
            return {"ok": True}
        if route == "/api/pdf":
            with self.store.db() as db:
                paper = self.store.paper(db, project, line(body, "paper", 300))
            try:
                upload = sources.pdf_source(body["pdf"], paper["url"])
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                raise ValueError("Unreadable PDF") from exc
        if route == "/api/papers":
            paper = paper_input(body)
        reply = {"ok": True}
        with self.store.db() as db:
            db.execute("BEGIN IMMEDIATE")
            config = self.store.project(db, project)
            if route == "/api/settings":
                settings = config["settings"]
                language = language_of(body)
                for role in ("search", "verify"):
                    settings[role] = providers.validate_route(object_field(body, role))
                if "cards" in body:
                    settings["cards"] = card_route(body)
                embedding = body.get("embedding", "lexical")
                if embedding not in ("lexical", *knowledge.EMBEDDERS):
                    raise ValueError("Unknown embedding setting")
                settings["embedding"] = embedding
                settings["autoPhotos"] = (
                    bool(os.getenv("REVIEW_CARD_API_KEY")) and body.get("autoPhotos") is True
                )
                db.execute(
                    "UPDATE projects SET language=?,settings=? WHERE id=?",
                    (language, dumps(settings), project),
                )
            elif route == "/api/decision":
                seed, status = line(body, "paper", 300), body.get("status")
                prior = self.store.paper(db, project, seed)["status"]
                self.store.decide(db, project, seed, status, line(body, "note", 2500))
                if (
                    prior != status
                    and status == "external"
                    and (
                        config["settings"].get("search", {}).get("provider", "builtin") != "builtin"
                        or body.get("findSimilar") is True
                    )
                ):
                    data = {"intent": "similar", "seed": seed, "automatic": True}
                    reply["searchJob"] = db.execute(
                        "INSERT INTO jobs(project,kind,data) VALUES(?,'discover',?)",
                        (project, dumps(data)),
                    ).lastrowid
            elif route == "/api/undo":
                self.store.undo(db, project)
            elif route == "/api/cancel-search":
                if type(body.get("job")) is not int:
                    raise ValueError("Search ID required")
                reply["cancelled"] = bool(
                    db.execute(
                        """UPDATE jobs SET state='cancelled' WHERE id=? AND project=? AND kind='discover'
                       AND state IN ('queued','running') AND json_extract(data,'$.intent') IS NOT NULL
                       AND COALESCE(json_extract(data,'$.stage'),'')!='saveResults'""",
                        (body["job"], project),
                    ).rowcount
                )
            elif route == "/api/papers":
                ident = self.store.put_paper(db, project, paper, confirm=body.get("confirmUpdate", False))
                if not ident:
                    return {"confirmUpdate": True}
                reply = {"id": ident}
                excerpt = line(body, "abstract", 11000)
                if excerpt and excerpt != paper.get("abstract"):
                    saved = self.store.paper(db, project, ident)
                    self.store.save_source(
                        db,
                        project,
                        saved,
                        {"kind": "excerpt", "url": saved["url"], "blocks": source_blocks(excerpt)},
                    )
            elif route == "/api/pdf":
                paper = self.store.paper(db, project, paper["id"])
                refresh_guide = self.store.save_source(db, project, paper, upload)
            elif route == "/api/source":
                paper = self.store.paper(db, project, line(body, "paper", 300))
                value = line(body, "text", 260001)
                if len(value) > 260000:
                    raise ValueError("Source exceeds 260000 characters")
                if not value:
                    raise ValueError("Enter source text")
                ref = line(body, "url", 900) or paper["url"]
                parts = urlsplit(ref)
                if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
                    raise ValueError("The source citation must be a public HTTPS URL")
                refresh_guide = self.store.save_source(
                    db,
                    project,
                    paper,
                    {
                        "kind": "fulltext" if body.get("fullText") is True else "excerpt",
                        "url": ref,
                        "blocks": source_blocks(value),
                    },
                )
            elif route == "/api/jobs":
                kind = body.get("kind")
                if kind not in JOB_NAMES:
                    raise ValueError("Unknown job")
                intent = line(body, "intent", 30)
                if intent and (kind != "discover" or intent not in SEARCH_COUNTS):
                    raise ValueError("Unknown search intent")
                if intent == "title" and not line(body, "query", 350):
                    raise ValueError("Enter a paper title")
                if intent == "similar":
                    self.store.paper(db, project, line(body, "seed", 300))
                active = db.execute(
                    "SELECT id FROM jobs WHERE project=? AND state IN ('queued','running')", (project,)
                ).fetchone()
                if active:
                    raise ValueError("A job is already active for this project")
                job = db.execute(
                    "INSERT INTO jobs(project,kind,data) VALUES(?,?,?)",
                    (project, kind, dumps({"intent": intent} if intent else {})),
                ).lastrowid
            else:
                raise LookupError("Unknown route")
            if route in ("/api/decision", "/api/undo"):
                db.execute(
                    """UPDATE jobs SET state='cancelled' WHERE project=? AND state IN ('queued','running')
                       AND json_extract(data,'$.automatic')=1 AND NOT EXISTS (
                       SELECT 1 FROM papers WHERE project=jobs.project AND id=json_extract(jobs.data,'$.seed')
                       AND status='external')""",
                    (project,),
                )
        if route in ("/api/decision", "/api/undo", "/api/cancel-search"):
            self.start_similar(project)
        if route in ("/api/source", "/api/pdf") and refresh_guide and paper["status"] == "inbox":
            self.cards.enqueue(project, [paper["id"]], config["settings"])
        if route == "/api/jobs":
            self.pool.submit(self.job, job, project, kind, body, config)
            return {"id": job}
        return {**reply, "workspaceWarning": not self.sync_workspace(project)}

    def start_similar(self, project):
        # A swipe should not fail or lose its search when a previous agent is still running.
        with self.store.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                """SELECT id,data FROM jobs WHERE project=? AND state IN ('queued','running')
                   ORDER BY state='running' DESC,id LIMIT 1""",
                (project,),
            ).fetchone()
            if not row or not (body := json.loads(row["data"])).get("automatic"):
                return
            if not db.execute(
                "UPDATE jobs SET state='running' WHERE id=? AND state='queued'", (row["id"],)
            ).rowcount:
                return
            config = self.store.project(db, project)
        self.pool.submit(self.job, row["id"], project, "discover", body, config)

    def update_job(self, job, state, data):
        with self.store.db() as db:
            changed = db.execute(
                "UPDATE jobs SET state=?,data=? WHERE id=? AND state!='cancelled'",
                (state, dumps(data), job),
            ).rowcount
        if not changed and state == "running":
            raise SearchCancelled

    def job(self, job, project, kind, body, config):
        snapshot = {"stages": []}
        if kind == "discover" and body.get("intent"):
            snapshot.update(intent=body["intent"], seed=body.get("seed"))
            if body.get("automatic"):
                snapshot["automatic"] = True

        def progress(stage, percent, **details):
            if stage != snapshot.get("stage"):
                snapshot["stages"].append(stage)
                for key in (
                    "source",
                    "checked",
                    "total",
                    "activity",
                    "found",
                    "active",
                    "elapsed",
                    "draining",
                ):
                    snapshot.pop(key, None)
            snapshot.update(stage=stage, progress=max(percent, snapshot.get("progress", 0)), **details)
            self.update_job(job, "running", snapshot)

        try:
            location = workspaces.available_workspace(config["workspace"])
            if location:
                workspaces.check_owner(location, config)
            if kind in ("discover", "research"):
                data = self.discover(project, config, body, progress, expand=kind == "research", job=job)
            elif kind == "build":
                progress(kind, 3)
                with self.store.db() as db:
                    db.execute("BEGIN")
                    pairs, revision = knowledge.evidence_payload(self.store, db, project)
                if not any(p["status"] == "include" for p, _ in pairs):
                    raise ValueError("Include at least one paper before building a review")
                settings = config["settings"]
                if settings.get("verify", {}).get("provider", "builtin") == "builtin":
                    raise ValueError("Select a verification model to generate analytic cards")
                missing = [(p, src) for p, src in pairs if src["kind"] != "fulltext" or not src["blocks"]]
                warnings = [p["id"] for p, _ in missing]
                if missing and body.get("importSources", True):
                    pairs, revision, warnings = self.import_missing(
                        project, pairs, missing, revision, progress
                    )
                snapshot["sourceWarnings"] = warnings
                checks = agents.LoginChecks()
                request_locks, hits, split = {}, set(), set()
                with self.store.db() as db:
                    if body.get("fresh"):
                        db.execute("DELETE FROM review_cache WHERE project=?", (project,))
                    disk = dict(
                        db.execute(
                            "SELECT request,data FROM review_cache WHERE project=? AND request!=?",
                            (project, VERIFIED_TERMS),
                        )
                    )
                    previous_size = db.execute(
                        "SELECT max(json_array_length(data,'$.verdicts')) FROM review_cache WHERE project=?",
                        (project,),
                    ).fetchone()[0]
                previous_keys = set(disk)
                corpus = sha256(
                    dumps([config["question"], [(p["id"], row["version"]) for p, row in pairs]]).encode()
                ).digest()

                def save_step(key, result):
                    data = dumps(result)
                    with self.store.db() as db:
                        db.execute(
                            "INSERT OR REPLACE INTO review_cache VALUES(?,?,?)", (project, key, data)
                        )
                    return data

                def show_index(index, accepted):
                    save_step(
                        VERIFIED_TERMS,
                        {
                            "count": len(index),
                            "revision": revision,
                            "language": config["language"],
                            "termIndex": index,
                            "supporting": accepted,
                            "concepts": [],
                        },
                    )
                    snapshot["verifiedTerms"] = len(index)

                def generate(*args, **kwargs):
                    # Cache by complete model request, including evidence, language, route and effort.
                    instruction, payload = args[1:3]
                    evidence = instruction.startswith(
                        (knowledge.PROMPTS["extract"], knowledge.PROMPTS["verify"])
                    )
                    key = sha256((b"" if evidence else corpus) + dumps([args, kwargs]).encode()).digest()
                    with request_locks.setdefault(key, Lock()):
                        if key in disk:
                            result = json.loads(disk[key])
                            if result is None:
                                split.add(key)
                                raise providers.ProviderError("Split previously timed out part", "timeout")
                            hits.add(key)
                            return result
                        try:
                            result = providers.generate(*args, **kwargs, checks=checks)
                        except providers.ProviderError as exc:
                            if (
                                args[1].startswith(knowledge.PROMPTS["extract"])
                                and exc.code == "timeout"
                                and len(args[2]["blocks"]) > 1
                                and not args[2].get("subpart")
                            ):
                                save_step(key, None)
                            raise
                        if instruction.startswith(knowledge.PROMPTS["synthesize"]):
                            valid = knowledge.generated_review(
                                result, payload["claims"], config, allow_empty=True
                            )["concepts"]
                        elif instruction.startswith(knowledge.PROMPTS["audit"]):
                            ids = {c["id"] for c in payload["concepts"]}
                            valid = any(
                                isinstance(i, str) and i in ids
                                for key_name in ("concepts", "definitionsOnly")
                                if isinstance(result.get(key_name), list)
                                for i in result[key_name]
                            )
                        else:
                            valid = (
                                isinstance(result.get("claims"), list)
                                or knowledge.rows(result, "verdicts")
                                or isinstance(result.get("groups"), list)
                            )
                        if valid:
                            disk[key] = save_step(key, result)
                        return result

                review = knowledge.review_with_models(
                    config,
                    pairs,
                    settings.get("search", {}),
                    settings.get("verify", {}),
                    progress,
                    generate=generate,
                    on_index=show_index,
                    legacy_verify=bool(previous_size and previous_size <= 9),
                )
                with self.store.db() as db:
                    db.execute("BEGIN IMMEDIATE")
                    if self.store.revision(db, project) != revision:
                        raise ValueError("The corpus changed during generation. Run the build again.")
                    review["revision"] = revision
                    review["corpusDigest"] = self.store.corpus_digest(db, project)
                    db.execute(
                        "INSERT OR REPLACE INTO reviews VALUES(?,?,?)",
                        (project, config["language"], dumps(review)),
                    )
                    db.executemany(
                        "DELETE FROM review_cache WHERE project=? AND request=?",
                        ((project, key) for key in (previous_keys - hits - split) | {VERIFIED_TERMS}),
                    )
                data = {
                    "concepts": len(review["concepts"]),
                    "coverage": review.get("coverage"),
                    "reused": len(hits),
                    "typedRelations": sum(bool(edge.get("predicate")) for edge in review["edges"]),
                    "omitted": len(review["omitted"]),
                    "language": config["language"],
                    "sourceWarnings": warnings,
                }
            elif kind == "answer":
                progress(kind, 3)
                query = line(body, "q", 400)
                if (
                    not query
                    or config["settings"].get("verify", {}).get("provider", "builtin") == "builtin"
                ):
                    raise ValueError("Enter a question and select a verification model")
                with self.store.db() as db:
                    retrieved = self.search(db, project, config, query)
                    digest = self.store.corpus_digest(db, project)
                answer = knowledge.answer_query(config, query, retrieved)
                data = {
                    **answer,
                    "outcome": "answered" if answer.get("answer") else "insufficient",
                    "q": query,
                    "corpusDigest": digest,
                    "retrieved": len(retrieved["citations"]),
                    "language": config["language"],
                }
            else:
                progress(kind, 3)
                with self.store.db() as db:
                    paper = self.store.paper(db, project, line(body, "paper", 300))
                source = sources.import_full_text(paper)
                with self.store.db() as db:
                    db.execute("BEGIN IMMEDIATE")
                    refresh_guide = self.store.save_source(db, project, paper, source)
                if refresh_guide:
                    self.cards.enqueue(project, [paper["id"]], config["settings"])
                data = {"blocks": len(source["blocks"]), "paper": paper["id"]}
            if kind != "answer" and not self.sync_workspace(project):
                data["workspaceWarning"] = True
            self.update_job(job, "done", {**snapshot, **data, "progress": 100})
        except SearchCancelled:
            pass
        except providers.ProviderError as exc:
            self.update_job(job, "failed", {**snapshot, "message": str(exc), "code": exc.code})
        except (ValueError, LookupError) as exc:
            self.update_job(job, "failed", {**snapshot, "message": str(exc)})
        except (OSError, subprocess.SubprocessError) as exc:
            self.update_job(
                job,
                "failed",
                {
                    **snapshot,
                    "message": f"Source or local process unavailable ({getattr(exc, 'code', type(exc).__name__)})",
                },
            )
        except Exception:
            LOG.exception("Unhandled job error")
            self.update_job(job, "failed", {**snapshot, "code": "internal"})
        finally:
            self.start_similar(project)

    def import_missing(self, project, pairs, missing, revision, progress=None):
        def acquire(item):
            paper, _ = item
            try:
                return paper, sources.import_full_text(paper)
            except sources.IMPORT_ERRORS:
                return paper, None

        imported, warnings = {}, []
        with ThreadPoolExecutor(max_workers=3) as pool:
            tasks = {pool.submit(acquire, item): item[0]["title"] for item in missing}
            result = []
            if progress:
                progress("import", 4, checked=0, total=len(missing), activity=next(iter(tasks.values())))
            for task in as_completed(tasks):
                result.append(task.result())
                title = tasks.pop(task)
                if progress:
                    progress(
                        "import",
                        4 + 3 * len(result) // len(missing),
                        checked=len(result),
                        total=len(missing),
                        activity=next(iter(tasks.values()), title),
                    )
        with self.store.db() as db:
            db.execute("BEGIN IMMEDIATE")
            if self.store.revision(db, project) != revision:
                raise ValueError("The corpus changed during source import. Run the research again.")
            for paper, source in result:
                if source is None:
                    warnings.append(paper["id"])
                    continue
                self.store.save_source(db, project, paper, source)
                imported[paper["id"]] = self.store.source(db, project, paper)
            revision = self.store.revision(db, project)
        return [(p, imported.get(p["id"], src)) for p, src in pairs], revision, warnings

    def discover(self, project, config, body, progress, expand=False, job=None):
        intent = line(body, "intent", 30)
        cap = SEARCH_COUNTS.get(intent)
        query, seed_id = line(body, "query", 350), line(body, "seed", 300)
        if intent == "topic":
            query, seed_id = "", ""
        if intent == "title":
            if not query:
                raise ValueError("Enter a paper title")
            seed_id = ""
        if intent == "similar" and not seed_id:
            raise ValueError("Select a seed paper")
        with self.store.db() as db:
            existing = self.store.papers(db, project)
            seeds = (
                [self.store.paper(db, project, seed_id)]
                if seed_id
                else [p for p in existing if p["status"] == "include"][:2]
            )
        route = config["settings"].get("search", {})
        if intent == "title":
            seeds = []
            if "openCode" in body:
                route = providers.validate_route(object_field(body, "openCode"))
            if route.get("provider") != "opencode" or not route.get("model"):
                raise providers.ProviderError("Choose an OpenCode model", "model_required")
        elif intent == "similar":
            query = seeds[0]["title"][:350]
        excluded = set()
        if cap:
            for paper in existing:
                excluded.update(sources.discovery_keys(paper))
        route_view = {
            key: route[key]
            for key in ("provider", "model", "modelLabel", "reasoningEffort")
            if key in route
        }
        question = knowledge.localized_question(config)
        queries = [query] if query else []
        model_issue = None

        native_search = route.get("provider") in agents.RESEARCH_PROVIDERS

        candidates, aliases = {}, {p["id"]: p["id"] for p in existing}
        edges, warnings, added = [], set(), set()

        def ordered(papers):
            if intent == "title":
                return knowledge.title_matches(papers, query)
            if intent == "similar":
                return knowledge.nearest_papers(papers, seeds[0])
            ranked = knowledge.rank_discovery(papers, config, {}, query or question)
            if seed_id:
                linked = {edge[key] for edge in edges for key in ("source", "target")} - {seed_id}
                ranked.sort(key=lambda paper: paper["id"] not in linked)
            return ranked

        def publish(papers, cap, *, include_links=False):
            registered, new_ids = 0, set()
            remapped = aliases.copy()
            with self.store.db() as db:
                db.execute("BEGIN IMMEDIATE")
                if (
                    intent
                    and job
                    and not db.execute(
                        "SELECT 1 FROM jobs WHERE id=? AND project=? AND state='running'", (job, project)
                    ).fetchone()
                ):
                    raise SearchCancelled
                if intent:
                    # Check again under the write lock: a manual import may have raced the agent.
                    for saved in self.store.papers(db, project):
                        excluded.update(sources.discovery_keys(saved))
                known = {
                    row["id"] for row in db.execute("SELECT id FROM papers WHERE project=?", (project,))
                }
                for paper in papers:
                    ident = paper["id"]
                    if intent:
                        if len(new_ids) >= cap:
                            break
                        keys = sources.discovery_keys(paper)
                        if excluded.intersection(keys):
                            continue
                        excluded.update(keys)
                    if len(added) + len(new_ids) >= cap and ident not in remapped and ident not in known:
                        continue
                    target = self.store.put_paper(db, project, paper)
                    remapped[ident] = target
                    if target not in known:
                        known.add(target)
                        new_ids.add(target)
                if include_links:
                    for edge in edges:
                        source, target = remapped.get(edge["source"]), remapped.get(edge["target"])
                        if source and target:
                            registered += self.store.put_link(
                                db, project, {**edge, "source": source, "target": target}
                            )
            aliases.update(remapped)
            added.update(new_ids)
            return registered

        def collect(stage, first, last, searches, anchors, cap, **options):
            if len(candidates) >= sources.SEARCH_LIMIT:
                return
            progress(stage, first, added=len(added), route=route_view)

            # Keep room for subsequent citation searches even when the first catalog is large.
            limit = sources.SEARCH_LIMIT
            if stage == "references" and seed_id and not intent:
                limit = 15
            elif stage == "catalogs" and (expand or (seeds and (not seed_id or intent))):
                limit -= 15
            elif stage == "references" and expand:
                limit -= 8
            remapped = {}

            def register(batch):
                hits = []
                for paper in batch:
                    if intent and excluded.intersection(sources.discovery_keys(paper)):
                        continue
                    if hit := sources.merge_hit(candidates, paper, limit):
                        remapped[paper["id"]] = hit["id"]
                        hits.append(hit)
                return hits

            def batch_progress(percent, batch=(), **details):
                hits = [] if intent else register(batch)
                if hits and len(added) < cap:
                    publish(ordered(hits)[:3], cap)
                progress(stage, first + int(percent / 65 * (last - first)), added=len(added), **details)

            papers, links, issues = sources.discover(searches, anchors, batch_progress, **options)
            register(papers)
            sources.remap_links(links, remapped)
            edges.extend(links)
            warnings.update(issues)

        def model_failed(stage, percent, error, *, fallback=True):
            nonlocal model_issue
            model_issue = {
                "stage": stage,
                "code": error.code,
                "provider": route["provider"],
                "fallback": fallback,
            }
            progress(stage, percent, modelIssue=model_issue)

        def save_focused(ranked):
            if intent == "title":
                # The fast title index often has neither an abstract nor authors.
                bare = {
                    paper["id"]: paper
                    for paper in ranked[:cap]
                    if paper.get("origin") == "alphaXiv Title" and not paper.get("abstract")
                }
                if bare:
                    progress("catalogs", 94, source="arXiv")
                    try:
                        records = sources.arxiv_query(
                            {"id_list": ",".join(p["arxiv"] for p in bare.values())}
                        )
                        for item in records:
                            if item["id"] in bare:
                                bare[item["id"]].update(item)
                    except (ValueError, OSError):
                        warnings.add("arXiv: unavailable")
            progress("saveResults", 96, added=0)
            registered = publish(ranked, cap, include_links=True)
            if added:
                self.cards.enqueue(project, list(added), config["settings"])
            return {
                "added": len(added),
                "requested": cap,
                "links": registered,
                "warnings": sorted(warnings),
                "modelIssue": model_issue,
            }

        if native_search:
            topic = {
                "language": {"ru": "Russian", "en": "English"}[config["language"]],
                "question": question,
                "query": query,
                "seed": seed_id,
                "anchors": [{"id": p["id"], "title": p["title"]} for p in seeds],
                "traceReferences": bool(expand or seed_id),
            }
            if intent:
                topic.update(intent=intent, count=cap, _exclude=excluded)
                if intent == "similar":
                    topic["anchors"][0]["abstract"] = seeds[0].get("abstract", "")[:1200]
                elif intent == "title":
                    topic["question"] = query

            phase = "agentConnect"

            def agent_progress(stage, percent, **details):
                nonlocal phase
                phase = stage
                progress(stage, percent, added=len(added), route=route_view, **details)

            found, links, issues, screening, error = literature.run(route, topic, seeds, agent_progress)
            candidates.update(found)
            edges.extend(links)
            warnings.update(issues)
            if error:
                model_failed(phase, 86 if candidates else 10, error, fallback=not candidates)
            if candidates:
                progress("agentScreen", 90, added=len(added), found=len(candidates))
                selected = [
                    candidates[ident]
                    for row in knowledge.rows(screening, "papers")
                    if (ident := knowledge.string(row.get("id"), 240)) in candidates
                ]
                if intent:
                    if intent == "title":
                        # The exact title wins even if a model listed a near match first.
                        ranked = ordered(
                            knowledge.screened_papers(
                                screening, list(candidates.values()), config["language"]
                            )
                        )
                    elif error:
                        ranked = ordered(candidates.values())
                    else:
                        ranked = knowledge.screened_papers(screening, selected, config["language"])
                    return save_focused(ranked)
                progress("agentScreen", 92, skipped=max(0, len({p["id"] for p in selected}) - 15))
                ranked = knowledge.screened_papers(
                    screening, selected or ordered(candidates.values()), config["language"]
                )[:15]
                progress("saveResults", 96, added=len(added))
                registered = publish(ranked, 15, include_links=True)
                self.cards.enqueue(
                    project, [aliases[p["id"]] for p in ranked if p["id"] in aliases], config["settings"]
                )
                return {
                    "added": len(added),
                    "links": registered,
                    "warnings": sorted(warnings),
                    "modelIssue": model_issue,
                }
            progress("catalogFallbackStage", 10, added=len(added), route=route_view)

        if not native_search and route.get("provider", "builtin") != "builtin":
            progress("plan", 5, route=route_view)
            try:
                planned = providers.generate(
                    route,
                    knowledge.PROMPTS["plan"],
                    {
                        "question": query if intent == "similar" else question,
                        "query": query,
                        "seeds": [p["title"] for p in seeds],
                    },
                    config["language"],
                    cwd=config.get("workspace"),
                    timeout=120,
                ).get("queries", [])
                if isinstance(planned, list):
                    queries.extend(knowledge.string(item, 180) for item in planned[:3])
            except providers.ProviderError as exc:
                model_failed("plan", 5, exc)
        queries = list(dict.fromkeys(q for q in queries if q)) or [
            seeds[0]["title"] if seeds and intent != "topic" else question[:260]
        ]
        if intent:
            if intent == "title":
                collect("catalogs", 12, 24, queries, [], 0, catalog="alphaXiv Title")
            collect("catalogs", 25, 55, queries, [], 0)
            if seeds:
                collect("references", 56, 80, [], seeds, 0)
            if not candidates and warnings:
                raise ValueError(
                    "No scholarly catalog returned candidates. " + " · ".join(sorted(warnings))
                )
            progress("rank", 84, added=0)
            ranked = ordered(candidates.values())
            if not native_search and not model_issue and route.get("provider", "builtin") != "builtin":
                try:
                    if candidates:
                        ranked = knowledge.rank_discovery(
                            list(candidates.values()),
                            config,
                            route,
                            query or question,
                            seed=seeds[0] if intent == "similar" else None,
                        )
                except providers.ProviderError as exc:
                    model_failed("rank", 84, exc)
            return save_focused(ranked)
        if seed_id:
            collect("references", 12, 27, [], seeds, 6)
            publish(ordered(candidates.values()), 6)
        collect("catalogs", 28 if seed_id else 12, 45, queries, [], 10)
        publish(ordered(candidates.values()), 10)
        progress("catalogs", 45, added=len(added))
        if seeds and not seed_id:
            collect("references", 46, 61, [], seeds, 13)
        if not candidates and warnings:
            raise ValueError("No scholarly catalog returned candidates. " + " · ".join(sorted(warnings)))
        preliminary = ordered(candidates.values())
        if expand:
            follow = [p for p in preliminary if p.get("arxiv") or p.get("s2") or p.get("doi")][:2]
            follow = [p for p in follow if p["id"] not in {seed["id"] for seed in seeds}]
            if follow:
                collect("follow", 63, 81, [], follow, 16)
                publish(ordered(candidates.values()), 16)
                progress("follow", 81, added=len(added))
        progress("rank", 84, added=len(added))
        ranked = ordered(candidates.values())
        if (
            ranked
            and not native_search
            and not model_issue
            and route.get("provider", "builtin") != "builtin"
        ):
            try:
                model_ranked = knowledge.rank_discovery(ranked, config, route, query or question)
                ranked_ids = {paper["id"] for paper in model_ranked}
                ranked = model_ranked + [p for p in ranked if p["id"] not in ranked_ids]
            except providers.ProviderError as exc:
                model_failed("rank", 84, exc)
        progress("saveResults", 96, added=len(added))
        registered = publish(ranked[:40], 30, include_links=True)
        self.cards.enqueue(project, list(added), config["settings"])
        return {
            "added": len(added),
            "links": registered,
            "warnings": sorted(warnings),
            "modelIssue": model_issue,
        }


class TextDocument:
    def __init__(self, content):
        self.content = content


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def __init__(self, address, app):
        super().__init__(address, Handler)
        self.app = app
        port = self.server_address[1]
        self.hosts = {f"{address[0]}:{port}", f"localhost:{port}", f"127.0.0.1:{port}"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format_string, *args):
        LOG.info(format_string, *args)

    def send(self, code, payload, content_type="application/json; charset=utf-8", filename=None):
        data = payload if isinstance(payload, bytes) else dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        with suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(data)

    def handle_route(self, method):
        if self.headers.get("Host", "") not in self.server.hosts:
            self.send(HTTPStatus.FORBIDDEN, {"error": "Connect through the loopback address"})
            return
        origin = self.headers.get("Origin")
        if origin and origin not in {"http://" + host for host in self.server.hosts}:
            self.send(HTTPStatus.FORBIDDEN, {"error": "Cross-origin requests are blocked"})
            return
        path = urlsplit(self.path)
        try:
            if method == "POST":
                pdf = path.path == "/api/pdf"
                expected_type = "application/pdf" if pdf else "application/json"
                if (
                    self.headers.get("X-Review-Request") != "1"
                    or self.headers.get_content_type() != expected_type
                ):
                    self.send(HTTPStatus.FORBIDDEN, {"error": "Expected a local application request"})
                    return
                size = int(self.headers.get("Content-Length", "0"))
                limit = sources.MAX_SOURCE_BYTES if pdf else MAX_BODY
                if not 0 < size <= limit:
                    raise ValueError(f"Request body must be between 1 and {limit} bytes")
                if pdf:
                    query = parse_qs(path.query)
                    body = {
                        "project": int(query.get("project", [""])[0]),
                        "paper": query.get("paper", [""])[0],
                        "pdf": self.rfile.read(size),
                    }
                else:
                    body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError("Request body must be a JSON object")
                self.send(200, self.server.app.post(path.path, body))
            elif path.path.startswith("/api/"):
                response = self.server.app.get(path.path, parse_qs(path.query))
                if isinstance(response, TextDocument):
                    self.send(200, response.content.encode(), "text/markdown; charset=utf-8", "index.md")
                else:
                    self.send(200, response)
            else:
                file = (WEB / (unquote(path.path).lstrip("/") or "index.html")).resolve()
                if WEB not in file.parents or file.suffix not in STATIC_TYPES or not file.is_file():
                    raise LookupError("File not found")
                self.send(200, file.read_bytes(), STATIC_TYPES[file.suffix])
        except LookupError as exc:
            self.send(404, {"error": str(exc)})
        except InvalidPaperIdentifier as exc:
            self.send(400, {"error": str(exc), "code": "invalid_paper_identifier"})
        except (ValueError, TypeError) as exc:
            self.send(400, {"error": str(exc)})
        except Exception:
            LOG.exception("Unhandled request error")
            self.send(500, {"error": "Internal server error"})

    def do_GET(self):
        self.handle_route("GET")

    def do_POST(self):
        self.handle_route("POST")


def main():
    parser = argparse.ArgumentParser(description="Conceptual Literature Review")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data", default=".review-data/review.sqlite")
    parser.add_argument("--workspace-root", help="Default parent directory for new reviews")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    app = App(args.data, workspace_root=args.workspace_root)
    with Server(("127.0.0.1", args.port), app) as httpd:
        print("Review workspace: http://127.0.0.1:" + str(httpd.server_address[1]), flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            app.pool.shutdown(wait=False, cancel_futures=True)
            app.cards.pool.shutdown(wait=False, cancel_futures=True)
