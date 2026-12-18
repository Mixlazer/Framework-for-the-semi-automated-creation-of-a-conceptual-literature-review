import json
import os
import sqlite3
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from time import monotonic
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from review import agents, providers, sources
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
elif args == ["api", "model.list"]:
    if os.environ.get("FIXTURE_NO_MODEL_API"):
        raise SystemExit(2)
    print(json.dumps({"data":[
        {"providerID":"openai","id":"test-model","name":"Test Chat","headers":{"secret":"private"},
         "variants":[{"id":"low"},{"id":"high"},{"id":"max"},{"id":"bad#variant"}]},
        {"providerID":"paid","id":"expensive","name":"Paid model"},
    ]}))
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
    effort = os.environ.get("FIXTURE_CODEX_EFFORT")
    assert [a for a in sys.argv if a.startswith("model_reasoning_effort=")] == (
        ["model_reasoning_effort=" + json.dumps(effort)] if effort else []
    )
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
            result = {"data":[None,{"model":"codex-second","defaultReasoningEffort":"medium",
                "supportedReasoningEfforts":[{"reasoningEffort":"medium"},{"reasoningEffort":"high"}]},
                {"id":"placeholder"}],"nextCursor":None}
    else:
        raise AssertionError(method)
    reply = {"error":error} if error else {"result":result}
    print(json.dumps({"id":request["id"], **reply}), flush=True)
"""


class Agents(unittest.TestCase):
    def test_codex_preview_is_filtered_and_contains_no_account_fields(self):
        with TemporaryDirectory() as folder, patch.dict(os.environ, {"CODEX_HOME": folder}):
            file = Path(folder) / "models_cache.json"
            for content in ("", "[]", '{"models":null}'):
                file.write_text(content, encoding="utf-8")
                self.assertEqual(agents.cached_codex_models()["models"], [])
            model = {
                "visibility": "list",
                "slug": "codex-123",
                "display_name": "Codex Test",
                "supported_reasoning_levels": [{"effort": "high"}, {"effort": "unknown"}, None],
                "instructions": "private",
            }
            rows = [model, {**model, "slug": "special", "visibility": "hide"}, {"slug": "missing"}, None]
            file.write_text(json.dumps({"identity": "private", "models": rows}), encoding="utf-8")
            data = agents.cached_codex_models()
            self.assertEqual(data["models"], ["codex-123"])
            self.assertEqual(data["modelLabels"], {"codex-123": "Codex Test"})
            self.assertEqual(data["reasoningEfforts"], {"codex-123": ["high"]})
            self.assertNotIn("private", json.dumps(data))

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
                self.assertEqual(options["modelLabels"], {"openai/test-model": "Test Chat"})
                self.assertEqual(options["reasoningEfforts"], {"openai/test-model": ["low", "high", "max"]})
                self.assertNotIn("private", json.dumps(options))
                profile = providers.catalog({"provider": "opencode", "auth": "configured"})
                self.assertEqual(profile["reasoningEfforts"]["paid/expensive"], [])
                with patch.dict(os.environ, {"FIXTURE_NO_MODEL_API": "1"}):
                    fallback = providers.catalog({"provider": "opencode"})
                    self.assertEqual(fallback["models"], ["openai/test-model"])
                    self.assertNotIn("reasoningEfforts", fallback)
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

    def test_cli_deadline_survives_a_helper_inheriting_output(self):
        child = "import time; time.sleep(8)"
        parent = (
            "import subprocess, sys, time; "
            f"subprocess.Popen([sys.executable, '-c', {child!r}]); "
            "time.sleep(8)"
        )
        started = monotonic()
        with self.assertRaises(providers.ProviderError) as error:
            agents.run_cli(
                [sys.executable, "-c", parent], cwd=Path.cwd(), env=os.environ.copy(), timeout=0.5
            )
        self.assertEqual(error.exception.code, "timeout")
        self.assertLess(monotonic() - started, 7)

    def test_opencode_final_step_returns_even_if_cli_stays_open(self):
        events = [
            {"type": "step_finish", "part": {"reason": "tool-calls"}},
            {"type": "text", "part": {"text": "Result after the tool"}},
            {"type": "step_finish", "part": {"reason": "stop"}},
        ]
        lines = chr(10).join(json.dumps(event) for event in events)
        program = f"import time; print({lines!r}, flush=True); time.sleep(8)"
        output = agents.run_cli(
            [sys.executable, "-c", program],
            cwd=Path.cwd(),
            env=os.environ.copy(),
            timeout=4,
            finish_event=agents.opencode_finished,
        )
        self.assertEqual(agents.normalized_output(output, "opencode"), "Result after the tool")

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
                self.assertEqual(result["reasoningEfforts"]["codex-second"], ["medium", "high"])
                with patch.dict(os.environ, {"FIXTURE_CODEX_OVERRIDE": "1"}):
                    self.assertEqual(providers.catalog(route)["models"], [])
                self.assertEqual(providers.run_model({**route, "model": "codex-second"}, "Review"), "ok")
                with patch.dict(os.environ, {"FIXTURE_CODEX_EFFORT": "high"}):
                    explicit = {**route, "model": "codex-second", "reasoningEffort": "high"}
                    self.assertEqual(providers.run_model(explicit, "Review"), "ok")
                with self.assertRaises(ValueError):
                    providers.validate_route({**route, "reasoningEffort": "invalid"})
                for kind, expected in (("apiKey", "other_account"), ("", "login_required")):
                    with patch.dict(os.environ, {"FIXTURE_CODEX_ACCOUNT": kind}):
                        options = providers.catalog(route)
                        self.assertEqual(options["auth"], expected)
                        self.assertEqual(options["models"], [])
                with patch.dict(os.environ, {"FIXTURE_CODEX_RPC_ERROR": "1"}):
                    self.assertEqual(providers.catalog(route)["auth"], "incompatible")

    def test_codex_execs_overlap_with_separate_databases(self):
        barrier = Barrier(2, timeout=5)

        def run(_):
            agent = agents.Agent(Path("codex"), ("codex",))
            cli = agents.CliSession("codex", agent, ".")
            with (
                patch.object(cli, "status", return_value=("account", [], "catalog")),
                patch.object(cli, "call") as call,
            ):
                cli.submit("codex", "test", "prompt", ready=barrier.wait)
                return next(arg for arg in call.call_args.args if arg.startswith("sqlite_home="))

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(len(set(pool.map(run, range(2)))), 2)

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
        self.assertEqual(
            agents.classify("Variant unavailable for example/model: medium").code, "variant_unavailable"
        )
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


class NativeResearch(unittest.TestCase):
    def test_agent_drives_search_and_graph_is_saved_to_the_correct_project(self):
        seed = {
            "id": "arxiv:2501.00123",
            "arxiv": "2501.00123",
            "title": "Seed on agent reliability",
            "url": "https://arxiv.org/abs/2501.00123",
        }
        candidate = {
            "id": "arxiv:2501.00456",
            "arxiv": "2501.00456",
            "title": "Reliability across tools",
            "url": "https://arxiv.org/abs/2501.00456",
            "abstract": "Evidence about tool reliability.",
        }
        edge = {"source": seed["id"], "target": candidate["id"], "kind": "cites", "origin": "arXiv"}
        with TemporaryDirectory() as root:
            app = App(Path(root) / "review.sqlite")
            other = app.new_project({"title": "Unrelated project", "language": "en"})["id"]
            new = app.new_project(
                {
                    "title": "Tool reliability",
                    "language": "en",
                    "search": {"provider": "opencode", "model": "openai/test"},
                }
            )
            project = new["id"]
            self.addCleanup(app.pool.shutdown)
            with app.store.db() as db:
                app.store.put_paper(db, project, seed)
                config = app.store.project(db, project)

            def catalog(queries, seeds, progress, *, catalog="auto"):
                self.assertEqual(catalog, "auto")
                if queries:
                    self.assertEqual(queries, ["tool reliability benchmarks"])
                    batch = [
                        {
                            "id": "not-selected",
                            "title": "Unrelated work",
                            "url": "https://example.test/other",
                        },
                        candidate,
                    ]
                    progress(65, batch, source="arXiv", checked=1, total=1)
                    return batch, [], ["Crossref: HTTP 429"]
                self.assertEqual(seeds[0]["id"], seed["id"])
                return [candidate], [edge], []

            def run_agent(route, prompt, *, literature_url=None, timeout, ready=None):
                if not literature_url:
                    self.assertIn(candidate["abstract"], prompt)
                    return json.dumps(
                        {
                            "slides": [
                                {
                                    "en": f"Question {i}?",
                                    "ru": f"Вопрос {i}?",
                                    "quote": "tool reliability",
                                    "diagram": "compare",
                                    "labels": {"ru": ["Опыт", "Тест"], "en": ["A", "B"]},
                                }
                                for i in range(11)
                            ]
                        }
                    )
                self.assertEqual(route["provider"], "opencode")
                self.assertIn("Tool reliability", prompt)
                self.assertGreater(timeout, 60)
                ready()

                def call(method, params=None):
                    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
                    request = Request(  # noqa: S310 - test uses only the loopback MCP endpoint
                        literature_url,
                        data=json.dumps(payload).encode(),
                        headers={"Content-Type": "application/json"},
                    )
                    with urlopen(request, timeout=5) as response:  # noqa: S310
                        return json.load(response)["result"]

                init = call("initialize", {"protocolVersion": "2025-03-26"})
                self.assertEqual(init["protocolVersion"], "2025-03-26")
                self.assertEqual(len(call("tools/list")["tools"]), 2)
                params = {"name": "search_papers", "arguments": {"query": "tool reliability benchmarks"}}
                self.assertIn(candidate["id"], call("tools/call", params)["content"][0]["text"])
                self.assertIn(candidate["id"], call("tools/call", params)["content"][0]["text"])
                refs = {"name": "trace_citations", "arguments": {"id": seed["id"]}}
                self.assertIn(candidate["id"], call("tools/call", refs)["content"][0]["text"])
                return json.dumps(
                    {
                        "papers": [
                            {"id": candidate["id"], "reason": "Direct evidence"},
                            {"id": "invented-paper", "summary": "Invalid"},
                        ]
                    }
                )

            stages = Mock()
            with (
                patch.object(providers, "run_model", side_effect=run_agent),
                patch.object(sources, "discover", side_effect=catalog) as lookup,
            ):
                result = app.discover(project, config, {"seed": seed["id"]}, stages, expand=True)
                app.cards.pool.shutdown()
                guide = app.get("/api/card", {"project": [project], "paper": [candidate["id"]]})
                self.assertEqual(guide["state"], "ready")
                self.assertEqual(len(guide["slides"]), 11)
                self.assertEqual(guide["slides"][0]["ru"], "Вопрос 0?")
                self.assertEqual(app.cards.get(other, candidate["id"])["state"], "absent")
                app.cards.enqueue(project, [candidate["id"]], config["settings"])
            self.assertEqual(lookup.call_count, 2)
            self.assertEqual(result["added"], 1)
            self.assertEqual(result["links"], 1)
            self.assertIsNone(result["modelIssue"])
            self.assertEqual(result["warnings"], ["Crossref: HTTP 429"])
            self.assertTrue(
                {
                    "agentConnect",
                    "agentPlan",
                    "agentSearch",
                    "agentReferences",
                    "agentScreen",
                    "saveResults",
                }
                <= {call.args[0] for call in stages.call_args_list}
            )
            with app.store.db() as db:
                state = app.store.snapshot(db, project)
                self.assertEqual([p["id"] for p in state["papers"]], [seed["id"], candidate["id"]])
                self.assertEqual(state["papers"][1]["triage"]["en"], "Direct evidence")
                self.assertEqual(state["links"][0]["target"], candidate["id"])
                self.assertNotIn(candidate["id"], {p["id"] for p in app.store.papers(db, other)})

    def test_search_continues_after_cli_timeout_before_first_tool(self):
        candidate = {"id": "p1", "title": "A verified candidate", "url": "https://example.test/paper"}
        with TemporaryDirectory() as root:
            app = App(Path(root) / "review.sqlite")
            new = app.new_project(
                {
                    "title": "Fallback",
                    "language": "en",
                    "search": {"provider": "codex", "model": "fixture"},
                }
            )
            with app.store.db() as db:
                config = app.store.project(db, new["id"])
            stages = Mock()
            with (
                patch.object(
                    providers, "run_model", side_effect=providers.ProviderError("Timeout", "timeout")
                ),
                patch.object(sources, "discover", return_value=([candidate], [], [])) as lookup,
            ):
                result = app.discover(new["id"], config, {"query": "fallback"}, stages)
                app.cards.pool.shutdown()
                self.assertEqual(app.cards.get(new["id"], candidate["id"])["state"], "missing")
            lookup.assert_called_once()
            self.assertEqual(result["added"], 1)
            self.assertEqual(result["modelIssue"]["code"], "timeout")
            self.assertTrue(result["modelIssue"]["fallback"])
            self.assertIn("catalogFallbackStage", [call.args[0] for call in stages.call_args_list])

    def test_catalog_pauses_after_a_rate_limit_and_retries_a_short_retry_after(self):
        limit = sources.CatalogLimit(0)
        short_limit = HTTPError("https://example.test", 429, "limited", {"Retry-After": "1"}, None)
        with patch.object(sources, "sleep") as pause:
            retry = Mock(side_effect=[short_limit, ["paper"]])
            self.assertEqual(limit.call(retry), ["paper"])
            pause.assert_called_with(1)
        long_limit = HTTPError("https://example.test", 429, "limited", {"Retry-After": "90"}, None)
        blocked = Mock(side_effect=long_limit)
        with self.assertRaises(sources.CatalogLimited):
            limit.call(blocked)
        with self.assertRaises(sources.CatalogLimited):
            limit.call(blocked)
        self.assertEqual(blocked.call_count, 1)


class Workspaces(unittest.TestCase):
    def test_home_lists_saved_reviews_without_opening_one_and_preserves_card_route(self):
        with TemporaryDirectory() as temp:
            app = App(Path(temp) / "store.sqlite")
            try:
                body = {"title": "Past review", "language": "en", "search": {"provider": "builtin"}}
                route = {"provider": "codex", "model": "slides", "reasoningEffort": "high"}
                created = app.new_project({**body, "cards": route})
                home = app.get("/api/state", {"project": ["812"], "home": ["1"]})
                self.assertIsNone(home["project"])
                self.assertNotIn("papers", home)
                self.assertEqual([p["title"] for p in home["projects"]], ["Past review"])
                path = Path(created["workspace"]) / "project.json"
                self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["cards"], route)
                body["project"] = created["id"]
                app.post("/api/settings", body)
                settings = app.get("/api/state", {})["project"]["settings"]
                self.assertEqual(settings["cards"]["reasoningEffort"], "high")
                for bad in ({"provider": "claude"}, {"provider": "opencode"}):
                    with self.assertRaises(ValueError):
                        app.post("/api/settings", {**body, "cards": bad})
                app.post("/api/settings", {**body, "cards": {"provider": "builtin"}})
                self.assertEqual(
                    app.get("/api/state", {})["project"]["settings"]["cards"]["provider"], "builtin"
                )
            finally:
                app.pool.shutdown()
                app.cards.pool.shutdown()

    def test_project_manifest_preserves_effort_without_connection_details(self):
        with TemporaryDirectory() as temp:
            app = App(Path(temp) / "store.sqlite")
            try:
                search = {"provider": "codex", "model": "fixture", "reasoningEffort": "low"}
                verify = {"provider": "opencode", "model": "fixture/model#high", "auth": "configured"}
                created = app.new_project(
                    {"title": "Routes", "language": "ru", "search": search, "verify": verify}
                )
                path = Path(created["workspace"]) / "project.json"
                saved = json.loads(path.read_text(encoding="utf-8"))
                self.assertEqual(saved["search"], search)
                self.assertEqual(saved["verify"], {"provider": "opencode", "model": "fixture/model#high"})
                defaults = {"project": created["id"], "language": "en", "search": {"provider": "codex"}}
                app.post("/api/settings", defaults)
                self.assertNotIn("reasoningEffort", json.loads(path.read_text(encoding="utf-8"))["search"])
            finally:
                app.pool.shutdown()
                app.cards.pool.shutdown()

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
