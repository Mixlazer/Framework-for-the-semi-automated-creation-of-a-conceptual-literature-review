CREATE TABLE workspace_project (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL,
    seed_slot INTEGER,
    revision INTEGER NOT NULL DEFAULT 0,
    row_version INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    UNIQUE (owner, seed_slot)
);
--> statement-breakpoint
CREATE INDEX workspace_project_owner ON workspace_project (owner, id);
--> statement-breakpoint
CREATE TABLE workspace_source (
    project INTEGER NOT NULL REFERENCES workspace_project(id) ON DELETE CASCADE,
    paper TEXT NOT NULL,
    digest TEXT NOT NULL,
    saved_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (project, paper, digest)
);
--> statement-breakpoint
CREATE TABLE workspace_job (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project INTEGER NOT NULL REFERENCES workspace_project(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),
    lease_until INTEGER NOT NULL DEFAULT 0,
    lease_key TEXT,
    data TEXT NOT NULL,
    work TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX workspace_job_active ON workspace_job (project)
    WHERE status IN ('queued','running');
--> statement-breakpoint
CREATE INDEX workspace_job_project ON workspace_job (project, id);
