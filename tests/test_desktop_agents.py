import json
import os
import sqlite3
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from review import agents, providers
from review.server import App
from review.store import SCHEMA

OPENCODE_FIXTURE = """
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
version = os.environ.get("FIXTURE_OPENCODE_VERSION", "v2.0.12")
if args == ["--version"]:
    print("opencode " + version)
elif args[:2] == ["auth", "list"]:
    assert "--standalone" in args
    print(json.dumps([
        {"id":"openai","connections":[{"type":"credential","method":"oauth"}]},
        {"id":"paid","connections":[{"type":"credential","method":"key"}]},
    ]))
elif args[0] == "models":
    assert ("--standalone" in args) == version.startswith("v2.")
    print("openai/test-model\\npaid/expensive")
elif args[0] == "run":
    assert "--standalone" in args
    info = {
        "prompt":sys.stdin.buffer.read().decode('utf-8'),
        "cwd":str(Path.cwd()),
        "model":args[args.index("--model")+1],
        "hasKey":"OPENAI_API_KEY" in os.environ,
        "config":json.loads(os.environ["OPENCODE_CONFIG_CONTENT"]),
    }
    print(json.dumps({"type":"text","part":{"text":json.dumps(info)}}))
else:
    raise SystemExit(2)
"""

CODEX_FIXTURE = """
import json, os, sys

if sys.argv[1:] == ["--version"]:
    print("codex-cli 0.172.0")
    raise SystemExit
if sys.argv[1] == "exec":
    assert sys.argv[sys.argv.index("--model") + 1] == "codex-second"
    assert sys.stdin.buffer.read().decode("utf-8") == "Review"
    print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"ok"}}))
    raise SystemExit
assert sys.argv[1] == "app-server"
steps = []
for line in sys.stdin.buffer:
    request = json.loads(line)
    method = request["method"]
    steps.append(method)
    if method == "initialized":
        continue
    error = None
    if method == "initialize":
        print(json.dumps({"method":"notification/test"}), flush=True)
        result = {"userAgent":"fixture"}
    elif method == "account/read":
        assert steps[:3] == ["initialize", "initialized", "account/read"]
        kind = os.environ.get("FIXTURE_CODEX_ACCOUNT", "chatgpt")
        result = {"account": {"type":kind} if kind else None}
    elif method == "config/read":
        assert any("chatgpt.com/backend-api/codex/models" in arg for arg in sys.argv)
        result = {"config": {"model_providers": {"openai": {
            "model_catalog_url": "https://chatgpt.com/backend-api/codex/models"
        }}}}
        if os.environ.get("FIXTURE_CODEX_OVERRIDE"):
            result["config"]["model_catalog_json"] = "/local/catalog.json"
    elif method == "model/list":
        assert kind == "chatgpt"
        assert request["params"]["includeHidden"] is False
        if os.environ.get("FIXTURE_CODEX_RPC_ERROR"):
            error = {"code":-32601,"message":"Method not found"}
        elif request["params"]["cursor"] is None:
            result = {"data":[{"id":"internal-id","model":"codex-first","displayName":"First model","isDefault":True},
                              {"id":"hidden-model","hidden":True}],"nextCursor":"next-page"}
        else:
            assert request["params"]["cursor"] == "next-page"
            result = {"data":[None,{"model":"codex-second"},{"id":"placeholder"}],"nextCursor":None}
    else:
        raise AssertionError(method)
    reply = {"error":error} if error else {"result":result}
    print(json.dumps({"id":request["id"], **reply}), flush=True)
"""


class Agents(unittest.TestCase):
    def test_opencode_account_and_local_routes_use_the_same_real_process_boundary(self):
        with TemporaryDirectory() as root:
            folder = Path(root) / "Данные проекта"
            folder.mkdir()
            script = folder / "test_cli.py"
            script.write_text(OPENCODE_FIXTURE, encoding="utf-8")
            cli = agents.Agent(script, (sys.executable, str(script)))
            with (
                patch.object(agents, "executable", return_value=cli),
                patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-key"}),
            ):
                options = providers.catalog({"provider": "opencode"})
                self.assertEqual(options["auth"], "account")
                self.assertEqual(options["models"], ["openai/test-model"])
                self.assertEqual(options["version"], "2.0.12")
                with patch.dict(os.environ, {"FIXTURE_OPENCODE_VERSION": "v1.19.6"}):
                    legacy = providers.catalog({"provider": "opencode", "auth": "configured"})
                    self.assertEqual(legacy["models"], ["openai/test-model", "paid/expensive"])
                    self.assertEqual(legacy["version"], "1.19.6")
                payload = 'Кириллица: "\n' * 1600
                result = json.loads(
                    providers.run_model(
                        {"provider": "opencode", "model": "openai/test-model"}, payload, cwd=folder
                    )
                )
                self.assertEqual(result["prompt"], payload)
                self.assertEqual(Path(result["cwd"]).resolve(), folder.resolve())
                self.assertFalse(result["hasKey"])
                self.assertEqual(result["config"]["permissions"][0]["effect"], "deny")
                with self.assertRaises(providers.ProviderError) as error:
                    providers.run_model({"provider": "opencode", "model": "paid/expensive"}, "test")
                self.assertEqual(error.exception.code, "other_account")
                configured = json.loads(
                    providers.run_model(
                        {"provider": "opencode", "model": "paid/expensive", "auth": "configured"}, "test"
                    )
                )
                self.assertEqual(configured["model"], "paid/expensive")
                self.assertTrue(configured["hasKey"])
                local = json.loads(
                    providers.run_model(
                        {"provider": "omlx", "baseUrl": "http://127.0.0.1:8001/v1", "model": "some/model"},
                        "test",
                    )
                )
                self.assertEqual(local["model"], "revision-local/some/model")
                runtime = local["config"]["providers"]["revision-local"]
                self.assertEqual(runtime["settings"]["baseURL"], "http://127.0.0.1:8001/v1")
                self.assertFalse(local["hasKey"])

    def test_windows_opencode_discovers_new_and_legacy_desktop_installations(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            roaming = root / "Roaming"
            local = root / "Local"
            cli = roaming / "ai.opencode.desktop" / "cli"
            for version in ("2.0.9", "2.0.12"):
                (cli / version).mkdir(parents=True)
            older = local / "Programs" / "@opencode-aidesktop" / "resources"
            older.mkdir(parents=True)
            candidates = list(agents.windows_opencode_candidates(local, roaming))
            self.assertEqual(candidates[0], cli / "2.0.12" / "opencode-cli.exe")
            self.assertIn(older / "opencode-cli.exe", candidates)
            self.assertNotIn(older.parent / "OpenCode.exe", candidates)

    def test_codex_catalog_and_model_selection_use_native_process_protocol(self):
        with TemporaryDirectory() as root:
            script = Path(root) / "fixture codex.py"
            script.write_text(CODEX_FIXTURE, encoding="utf-8")
            cli = agents.Agent(script, (sys.executable, str(script)))
            route = {"provider": "codex"}
            with patch.object(agents, "executable", return_value=cli):
                result = providers.catalog(route)
                self.assertEqual(result["auth"], "account")
                self.assertEqual(result["models"], ["codex-first", "codex-second"])
                self.assertEqual(result["version"], "0.172.0")
                self.assertEqual(result["modelLabels"]["codex-first"], "First model")
                self.assertEqual(result["defaultModel"], "codex-first")
                with patch.dict(os.environ, {"FIXTURE_CODEX_OVERRIDE": "1"}):
                    self.assertEqual(providers.catalog(route)["models"], [])
                self.assertEqual(providers.run_model({**route, "model": "codex-second"}, "Review"), "ok")
                for kind, expected in (("apiKey", "other_account"), ("", "login_required")):
                    with patch.dict(os.environ, {"FIXTURE_CODEX_ACCOUNT": kind}):
                        options = providers.catalog(route)
                        self.assertEqual(options["auth"], expected)
                        self.assertEqual(options["models"], [])
                with patch.dict(os.environ, {"FIXTURE_CODEX_RPC_ERROR": "1"}):
                    self.assertEqual(providers.catalog(route)["auth"], "incompatible")

    def test_windows_npm_codex_can_use_native_binary(self):
        with TemporaryDirectory() as root:
            modules = Path(root) / "node_modules"
            triple = "x86_64-pc-windows-msvc"
            vendor = Path("@openai/codex-win32-x64/vendor") / triple
            native = modules / "@openai/codex/node_modules" / vendor / "bin/codex.exe"
            native.parent.mkdir(parents=True)
            native.touch()
            with patch.object(agents.platform, "machine", return_value="AMD64"):
                resolved = agents.bundled_codex(Path(root) / "codex.cmd")
            self.assertEqual(resolved.prefix, (str(native.resolve()),))

    def test_native_json_before_any_plain_text_uses_structured_terminal_result(self):
        stream = (
            '{"event":"session_started"}\n{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
        )
        self.assertEqual(agents.normalized_output(stream, "antigravity"), "ok")
        stream = '{"type":"error","message":"retry after rate limit"}\n' + (
            '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
        )
        self.assertEqual(agents.normalized_output(stream, "codex"), "ok")
        self.assertEqual(agents.classify("Redirected to a quota status page").code, "agent_error")
        with self.assertRaisesRegex(providers.ProviderError, "quota"):
            agents.normalized_output('{"type":"error","error":{"message":"rate limit"}}', "opencode")

    def test_opencode_does_not_infer_the_active_method_when_a_provider_has_mixed_connections(self):
        self.assertEqual(
            agents.opencode_accounts(
                '[{"id":"openai","connections":[{"type":"credential","method":"oauth"},'
                '{"type":"credential","method":"key"}]}]'
            ),
            set(),
        )
        self.assertEqual(agents.opencode_accounts('[{"id":"openai","connections":[null]}]'), set())


class Workspaces(unittest.TestCase):
    def test_migration_and_concurrent_projects_keep_existing_folders(self):
        with TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            existing = root / "_NUL"
            existing.mkdir()
            (existing / "reader.txt").write_text("original", encoding="utf-8")
            db_path = root / "old.sqlite"
            with closing(sqlite3.connect(db_path)) as db, db:
                db.executescript(SCHEMA)
                db.execute("INSERT INTO projects(title,question,language) VALUES('Existing','Test','en')")
            app = App(db_path, workspace_root=root)
            try:
                self.assertIsNone(app.get("/api/state", {"project": ["1"]})["project"]["workspace"])
                params = {"title": "NUL", "language": "en", "parentFolder": str(root)}
                with ThreadPoolExecutor(max_workers=2) as pool:
                    created = list(pool.map(app.new_project, (params, params)))
                paths = {Path(p["workspace"]) for p in created}
                self.assertEqual(paths, {root / "_NUL (2)", root / "_NUL (3)"})
                self.assertEqual((existing / "reader.txt").read_text(encoding="utf-8"), "original")
                for path in paths:
                    self.assertEqual(
                        sorted(p.name for p in path.iterdir()),
                        ["index.md", "project.json", "publications.json"],
                    )
                with self.assertRaisesRegex(ValueError, "absolute"):
                    app.new_project({**params, "parentFolder": "relative/unsafe"})
            finally:
                app.pool.shutdown()
