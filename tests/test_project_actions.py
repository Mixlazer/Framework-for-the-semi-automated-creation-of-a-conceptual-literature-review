import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from review import agents, sources
from review.server import App


class ProjectActions(unittest.TestCase):
    def test_delete_is_scoped_confirmed_and_never_reuses_ids(self):
        with TemporaryDirectory() as temp:
            app = App(Path(temp) / "test.sqlite")
            with app.pool, app.cards.pool:
                a = app.new_project({"title": "Study", "language": "en"})
                b = app.new_project({"title": "Other study", "language": "en"})
                body = {"project": a["id"], "confirmTitle": "Study"}
                endpoint = "/api/delete-project"
                with self.assertRaisesRegex(ValueError, "title"):
                    app.post(endpoint, {**body, "confirmTitle": "Other study"})
                with app.store.db() as db:
                    db.execute("INSERT INTO jobs(project,kind) VALUES(?, 'build')", (a["id"],))
                    db.execute("INSERT INTO review_cache VALUES(?, ?, ?)", (a["id"], b"key", "{}"))
                with self.assertRaisesRegex(ValueError, "busy"):
                    app.post(endpoint, body)
                with app.store.db() as db:
                    db.execute("UPDATE jobs SET state='failed'")
                app.post(endpoint, body)
                self.assertTrue((Path(a["workspace"]) / "project.json").is_file())
                self.assertEqual(app.get("/api/state", {})["project"]["id"], b["id"])
                with app.store.db() as db:
                    self.assertFalse(db.execute("SELECT 1 FROM review_cache").fetchall())
                app.post(endpoint, {"project": b["id"], "confirmTitle": "Other study"})
                self.assertFalse(app.get("/api/state", {})["projects"])
                self.assertGreater(app.new_project({"title": "Study", "language": "en"})["id"], b["id"])

    def test_bibliography_survives_catalog_outage(self):
        p = {"id": "example", "arxiv": "2106.09685"}
        source = {"kind": "fulltext", "blocks": [{"text": "Body. R EFERENCES A. Author. arXiv:1234.56789"}]}
        with patch.object(sources, "request_json", side_effect=TimeoutError()):
            data = sources.publication_data([(p, source)])
        self.assertEqual(data["example"]["bibliography"].strip(), "A. Author. arXiv:1234.56789")

    def test_only_successful_login_checks_are_reused(self):
        cli = Mock(provider="opencode", version="2.1.0", major=2)
        cli.status.side_effect = [("missing", []), ("account", [])]
        checks = agents.LoginChecks()
        self.assertEqual(checks.status(cli)[0], "missing")
        result = checks.status(cli)
        cli.version, cli.major = "", 0
        self.assertEqual(result, checks.status(cli))
        self.assertEqual((cli.version, cli.major), ("2.1.0", 2))
        self.assertEqual(cli.status.call_count, 2)
