import json
import re
import sqlite3
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path

CORPUS = {"include", "external"}
STATUSES = ("inbox", "include", "external", "exclude", "later")
LANGUAGES = ("ru", "en")
CORPUS_FIELDS = ("title", "url", "abstract", "abstractIsExcerpt")
EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
SCHEMA = """
CREATE TABLE IF NOT EXISTS removed_projects (id INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pending_sync (project INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, question TEXT NOT NULL,
    language TEXT NOT NULL CHECK(language IN ('ru','en')), settings TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS review_cache (
    project INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    request BLOB NOT NULL, data TEXT NOT NULL, PRIMARY KEY(project, request)
);
CREATE TABLE IF NOT EXISTS papers (
    project INTEGER NOT NULL REFERENCES projects(id), id TEXT NOT NULL, data TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'inbox', note TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (project, id)
);
CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL, paper TEXT NOT NULL,
    old_status TEXT NOT NULL, old_note TEXT NOT NULL, new_status TEXT NOT NULL,
    created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, undone INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS links (
    project INTEGER NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
    origin TEXT NOT NULL, PRIMARY KEY(project,source,target,kind)
);
CREATE TABLE IF NOT EXISTS sources (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL, paper TEXT NOT NULL,
    version TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL, blocks TEXT NOT NULL,
    UNIQUE(project,paper,version)
);
CREATE TABLE IF NOT EXISTS reading_guides (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL, paper TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', route TEXT NOT NULL, photos INTEGER NOT NULL, data TEXT NOT NULL DEFAULT '{}',
    UNIQUE(project,paper), FOREIGN KEY(project,paper) REFERENCES papers(project,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS reviews (
    project INTEGER NOT NULL, language TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(project,language)
);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', data TEXT NOT NULL DEFAULT '{}',
    created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
"""


def dumps(value):
    return json.dumps(value, ensure_ascii=False)


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.db() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in db.execute("PRAGMA table_info(projects)")}
            if "workspace" not in columns:
                db.execute("ALTER TABLE projects ADD COLUMN workspace TEXT")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS project_workspace ON projects(workspace)")
            db.execute(
                "UPDATE jobs SET state='failed',data=? WHERE state IN ('queued','running')",
                (dumps({"code": "interrupted"}),),
            )

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    def seed(self, db):
        data = json.loads((EXAMPLES / "hallucinations.json").read_text(encoding="utf-8"))
        project = db.execute(
            "INSERT INTO projects(title,question,language,settings) VALUES(?,?,?,?)",
            (
                data["title"]["ru"],
                data["question"]["ru"],
                "ru",
                dumps({"localizedTitle": data["title"], "localizedQuestion": data["question"]}),
            ),
        ).lastrowid
        for paper in data["papers"]:
            self.put_paper(db, project, paper)
        for link in data["links"]:
            self.put_link(db, project, link)
        for language, review in data["reviews"].items():
            revision = self.revision(db, project)
            review.update(revision=revision, origin="curated")
            db.execute("INSERT INTO reviews VALUES(?,?,?)", (project, language, dumps(review)))

    def delete_project(self, db, project, title):
        if self.project(db, project)["title"] != title:
            raise ValueError("Confirm the project title")
        busy = db.execute(
            """SELECT 1 FROM jobs WHERE project=? AND state IN ('queued','running')
               UNION ALL SELECT 1 FROM reading_guides WHERE project=? AND state='running' LIMIT 1""",
            (project, project),
        ).fetchone()
        if busy:
            raise ValueError("Project is busy")
        # A stale tab must never be able to delete a new project with the same ID.
        db.execute("INSERT INTO removed_projects(id) VALUES(?)", (project,))
        for table in ("pending_sync", "jobs", "reviews", "sources", "links", "decisions", "papers"):
            db.execute(f"DELETE FROM {table} WHERE project=?", (project,))  # noqa: S608 - fixed table list
        db.execute("DELETE FROM projects WHERE id=?", (project,))

    def projects(self, db):
        return [
            dict(row) for row in db.execute("SELECT id,title,question,language FROM projects ORDER BY id")
        ]

    def project(self, db, project):
        row = db.execute("SELECT * FROM projects WHERE id=?", (project,)).fetchone()
        if not row:
            raise LookupError("Project not found")
        return {**dict(row), "settings": json.loads(row["settings"])}

    def revision(self, db, project):
        return db.execute("SELECT revision FROM projects WHERE id=?", (project,)).fetchone()[0]

    def touch(self, db, project):
        db.execute("UPDATE projects SET revision=revision+1 WHERE id=?", (project,))

    def corpus_digest(self, db, project):
        rows = db.execute(
            """SELECT p.id,p.status,p.data,
               (SELECT version FROM sources WHERE project=p.project AND paper=p.id ORDER BY sequence DESC LIMIT 1)
               FROM papers p WHERE p.project=? AND p.status IN ('include','external') ORDER BY p.rowid""",
            (project,),
        )
        entries = []
        for ident, status, raw, version in rows:
            paper = json.loads(raw)
            entries.append([ident, status, version, *(paper.get(key) for key in CORPUS_FIELDS)])
        return sha256(dumps(entries).encode()).hexdigest()

    def snapshot(self, db, project):
        config = self.project(db, project)
        papers = self.papers(db, project)
        links = [
            dict(row)
            for row in db.execute(
                "SELECT source,target,kind,origin FROM links WHERE project=? ORDER BY source,target,kind",
                (project,),
            )
        ]
        decisions = [
            dict(row, noteOnly=bool(row["noteOnly"]))
            for row in db.execute(
                "SELECT paper,new_status,created,old_status=new_status AS noteOnly "
                "FROM decisions WHERE project=? AND undone=0 ORDER BY id DESC LIMIT 300",
                (project,),
            )
        ]
        return {
            "project": config,
            "projects": self.projects(db),
            "papers": papers,
            "links": links,
            "decisions": decisions,
            "review": self.review(db, project, config["language"]),
        }

    def papers(self, db, project):
        rows = db.execute("SELECT * FROM papers WHERE project=? ORDER BY rowid", (project,))
        return [{**json.loads(row["data"]), "status": row["status"], "note": row["note"]} for row in rows]

    def paper(self, db, project, paper_id):
        row = db.execute("SELECT * FROM papers WHERE project=? AND id=?", (project, paper_id)).fetchone()
        if not row:
            raise LookupError("Publication not found")
        return {**json.loads(row["data"]), "status": row["status"], "note": row["note"]}

    def put_paper(self, db, project, paper, *, confirm=None):
        aliases = identifiers(paper)
        target_id = paper["id"]
        existing = db.execute("SELECT id,data,status FROM papers WHERE project=?", (project,)).fetchall()
        old, status = {}, paper.get("status", "inbox")
        for row in existing:
            candidate = json.loads(row["data"])
            previous = identifiers(candidate)
            if row["id"] == target_id or aliases & previous:
                target_id, old, status = row["id"], candidate, row["status"]
                break
        merged = {
            **old,
            **{k: v for k, v in paper.items() if v and k not in ("status", "note")},
            "id": target_id,
        }
        if confirm is False and old and any(old.get(k) != merged.get(k) for k in CORPUS_FIELDS):
            return None
        for field in ("summaries", "triage"):
            if field in old and field in paper:
                merged[field] = {**old[field], **paper[field]}
        if paper.get("abstract") and not paper.get("abstractIsExcerpt"):
            merged.pop("abstractIsExcerpt", None)
        db.execute(
            """
            INSERT INTO papers(project,id,data,status) VALUES(?,?,?,?)
            ON CONFLICT(project,id) DO UPDATE SET data=excluded.data
        """,
            (project, target_id, dumps(merged), paper.get("status", "inbox")),
        )
        if old and any(old.get(k) != merged.get(k) for k in ("title", "abstract", "url")):
            db.execute("DELETE FROM reading_guides WHERE project=? AND paper=?", (project, target_id))
        if status in CORPUS and (not old or any(old.get(key) != merged.get(key) for key in CORPUS_FIELDS)):
            self.touch(db, project)
        return target_id

    def put_link(self, db, project, link):
        source, target, kind = (link[key] for key in ("source", "target", "kind"))
        if source == target:
            return 0
        if kind == "related":
            source, target = sorted((source, target))
        return db.execute(
            "INSERT OR IGNORE INTO links VALUES(?,?,?,?,?)", (project, source, target, kind, link["origin"])
        ).rowcount

    def decide(self, db, project, paper_id, status, note):
        if status not in STATUSES:
            raise ValueError("Invalid status")
        paper = self.paper(db, project, paper_id)
        if (paper["status"], paper["note"]) != (status, note):
            corpus_changed = status != paper["status"] and ({status, paper["status"]} & CORPUS)
            if corpus_changed:
                # Preserve the baseline of a current review created before corpus digests were stored.
                prior = db.execute(
                    """SELECT language,data FROM reviews WHERE project=?
                       AND json_extract(data,'$.revision')=? AND json_type(data,'$.corpusDigest') IS NULL""",
                    (project, self.revision(db, project)),
                ).fetchall()
                if prior:
                    digest = self.corpus_digest(db, project)
                    for lang, raw in prior:
                        review = json.loads(raw)
                        review["corpusDigest"] = digest
                        db.execute(
                            "UPDATE reviews SET data=? WHERE project=? AND language=?",
                            (dumps(review), project, lang),
                        )
            db.execute(
                "UPDATE papers SET status=?,note=? WHERE project=? AND id=?",
                (status, note, project, paper_id),
            )
            db.execute(
                "INSERT INTO decisions(project,paper,old_status,old_note,new_status) VALUES(?,?,?,?,?)",
                (project, paper_id, paper["status"], paper["note"], status),
            )
            if corpus_changed:
                self.touch(db, project)

    def undo(self, db, project):
        row = db.execute(
            "SELECT * FROM decisions WHERE project=? AND undone=0 ORDER BY id DESC LIMIT 1", (project,)
        ).fetchone()
        if not row:
            return
        db.execute("UPDATE decisions SET undone=1 WHERE id=?", (row["id"],))
        if row["old_status"] != row["new_status"] and ({row["old_status"], row["new_status"]} & CORPUS):
            self.touch(db, project)
        db.execute(
            "UPDATE papers SET status=?,note=? WHERE project=? AND id=?",
            (row["old_status"], row["old_note"], project, row["paper"]),
        )

    def source(self, db, project, paper, version="", *, prefer_full_text=False):
        if version:
            row = db.execute(
                "SELECT version,kind,url,blocks FROM sources WHERE project=? AND paper=? AND version=?",
                (project, paper["id"], version),
            ).fetchone()
        else:
            row = db.execute(
                """SELECT version,kind,url,blocks FROM sources WHERE project=? AND paper=?
                   ORDER BY (? AND kind='fulltext') DESC, sequence DESC LIMIT 1""",
                (project, paper["id"], prefer_full_text),
            ).fetchone()
        if row:
            return {**dict(row), "blocks": json.loads(row["blocks"])}
        body = paper.get("abstract", "")
        result = {
            "kind": "excerpt" if paper.get("abstractIsExcerpt") else "abstract",
            "url": paper["url"],
            "blocks": [{"id": "abstract", "text": body}] if body else [],
        }
        result["version"] = source_version(result)
        if version and version != result["version"]:
            raise LookupError(
                "This source version is no longer available locally. Open the original citation link."
            )
        return result

    def save_source(self, db, project, paper, source):
        digest = source_version(source)
        latest = self.source(db, project, paper)
        if latest["version"] == digest:
            return
        db.execute(
            """INSERT OR REPLACE INTO sources(project,paper,version,kind,url,blocks)
                      VALUES(?,?,?,?,?,?)""",
            (project, paper["id"], digest, source["kind"], source["url"], dumps(source["blocks"])),
        )
        if paper["status"] in CORPUS:
            self.touch(db, project)
        if source["kind"] == "fulltext" and paper.get("abstract") and not paper.get("abstractIsExcerpt"):
            # The abstract remains valid after an automatic PDF import. put_paper invalidates
            # its guide if the abstract or bibliographic identity changes.
            if latest["kind"] == "abstract":
                db.execute(
                    """UPDATE reading_guides SET data=json_set(data,'$.sourceKind','abstract','$.sourceVersion',?)
                    WHERE project=? AND paper=? AND json_extract(data,'$.sourceKind') IS NULL""",
                    (latest["version"], project, paper["id"]),
                )
            guide = db.execute(
                "SELECT json_extract(data,'$.sourceKind') FROM reading_guides WHERE project=? AND paper=?",
                (project, paper["id"]),
            ).fetchone()
            if guide and guide[0] == "abstract":
                return False
        return db.execute(
            "DELETE FROM reading_guides WHERE project=? AND paper=?", (project, paper["id"])
        ).rowcount

    def review(self, db, project, language):
        row = db.execute(
            "SELECT data FROM reviews WHERE project=? AND language=?", (project, language)
        ).fetchone()
        if not row:
            return None
        review = json.loads(row[0])
        digest = review.get("corpusDigest")
        review["stale"] = review["revision"] != self.revision(db, project) and (
            not digest or digest != self.corpus_digest(db, project)
        )
        if review["stale"]:
            papers = {p["id"]: p for p in self.papers(db, project)}
            versions = {}
            for concept in review["concepts"]:
                valid = []
                for item in concept["evidence"]:
                    ident = item["paper"]
                    paper = papers.get(ident)
                    if (
                        not paper
                        or paper["status"] not in CORPUS
                        or (review.get("coverage", {}).get("fullTexts") and paper["status"] != "include")
                    ):
                        continue
                    if ident not in versions:
                        versions[ident] = self.source(
                            db,
                            project,
                            paper,
                            prefer_full_text=bool(review.get("coverage", {}).get("fullTexts")),
                        )["version"]
                    if item.get("sourceVersion", versions[ident]) != versions[ident]:
                        continue
                    if item.get("sourceTitle", paper["title"]) != paper["title"]:
                        continue
                    valid.append(item)
                concept["evidence"] = valid
            review["concepts"] = [c for c in review["concepts"] if c["evidence"]]
            review["intro"] = ""
            review["edges"] = []
        return review


def source_version(source):
    return sha256(dumps([source["kind"], source["url"], source["blocks"]]).encode()).hexdigest()


def identifiers(paper):
    return {
        re.sub(r"v\d+$", "", str(paper[key]).lower()) if key == "arxiv" else str(paper[key]).lower()
        for key in ("doi", "arxiv", "openalex", "s2", "pmid")
        if paper.get(key)
    }


def source_blocks(text):
    blocks = []
    for page_no, page in enumerate(text.split("\f"), 1):
        for para_no, paragraph in enumerate(re.split(r"\n[ \t]*\n", page.strip()), 1):
            value = " ".join(paragraph.split())
            for offset in range(0, len(value), 2400):
                if value[offset : offset + 2400]:
                    suffix = f"-{offset // 2400 + 1}" if len(value) > 2400 else ""
                    blocks.append(
                        {
                            "id": f"p{page_no}-{para_no}{suffix}",
                            "page": page_no,
                            "text": value[offset : offset + 2400],
                        }
                    )
    return blocks
