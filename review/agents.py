"""Local coding-agent adapters. Authentication stays inside each installed CLI."""

import json
import os
import platform
import re
import signal
import subprocess
import sys
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from queue import Empty, Queue
from tempfile import TemporaryDirectory, TemporaryFile
from threading import Lock, Thread
from time import monotonic

from . import __version__
from .store import dumps

COMMANDS = {
    "codex": ("codex",),
    "claude": ("claude",),
    "opencode": ("opencode", "opencode2"),
    "cursor": ("cursor-agent", "agent"),
    "antigravity": ("agy",),
}
LOCAL_RUNTIMES = {"lmstudio", "omlx"}
RESEARCH_PROVIDERS = {"codex", "claude", "antigravity", "opencode", *LOCAL_RUNTIMES}
LITERATURE_SERVER = "revision_literature"
LITERATURE_TOOLS = ("search_papers", "trace_citations")
MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@+,=\[\]\-]{0,180}(?:#[A-Za-z0-9_-]{1,28})?")
REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"})
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
VERSION = re.compile(r"\bv?(\d+\.\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9.-]+)?)\b", re.I)
CODEX_LOCK = Lock()
CODEX_CATALOG = "https://chatgpt.com/backend-api/codex/models"
KNOWN_NODE_ENTRIES = {
    "codex": ("@openai/codex/bin/codex.js",),
    "claude": ("@anthropic-ai/claude-code/cli.js",),
    "opencode": (
        "@opencode/cli/bin/opencode.cjs",
        "@opencode/cli/bin/opencode",
        "opencode-ai/bin/opencode",
    ),
}
INSTALL_DIRS = {
    "codex": (".local/bin", ".codex/bin"),
    "claude": (".local/bin", ".claude/bin"),
    "opencode": (".local/bin", ".opencode/bin"),
    "cursor": (".local/bin", ".cursor/bin", ".cursor/cli"),
    "antigravity": (".local/bin", ".gemini/bin", ".gemini/antigravity-cli/bin"),
}


class ProviderError(RuntimeError):
    def __init__(self, message, code="agent_error"):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Agent:
    path: Path
    prefix: tuple[str, ...]

    def argv(self, *args):
        return [*self.prefix, *args]


def cli_name(provider):
    return "opencode" if provider in LOCAL_RUNTIMES else provider


def user_paths():
    paths = os.get_exec_path()
    if os.name == "nt":
        import winreg

        # A launcher started from the desktop may have an older copy of PATH.
        for root, name in (
            (winreg.HKEY_CURRENT_USER, "Environment"),
            (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
        ):
            with suppress(OSError), winreg.OpenKey(root, name) as key:
                value, _ = winreg.QueryValueEx(key, "Path")
                paths.extend(os.path.expandvars(value).split(os.pathsep))
        roaming = os.environ.get("APPDATA")
        if roaming:
            paths.append(str(Path(roaming) / "npm"))
    return [
        Path(value.strip('"')) for value in dict.fromkeys(paths) if Path(value.strip('"')).is_absolute()
    ]


def bundled_cursor(shim):
    directory = shim.parent
    versions = directory / "versions"
    roots = [directory]
    with suppress(OSError):
        for folder in sorted(
            versions.iterdir(),
            key=lambda entry: tuple(map(int, re.findall(r"\d+", entry.name)[:4])),
            reverse=True,
        ):
            roots.append(folder)
    for root in roots:
        node, index = root / "node.exe", root / "index.js"
        if node.is_file() and index.is_file():
            return Agent(shim, (str(node.resolve()), str(index.resolve())))
    return None


def bundled_codex(shim):
    arch, target = (
        ("arm64", "aarch64-pc-windows-msvc")
        if platform.machine().casefold() in {"arm64", "aarch64"}
        else ("x64", "x86_64-pc-windows-msvc")
    )
    modules = shim.parent / "node_modules"
    package = modules / "@openai" / "codex"
    vendors = (
        package / "node_modules" / "@openai" / f"codex-win32-{arch}" / "vendor",
        modules / "@openai" / f"codex-win32-{arch}" / "vendor",
        package / "vendor",
    )
    for vendor in vendors:
        for binary_dir in ("bin", "codex"):
            binary = vendor / target / binary_dir / "codex.exe"
            if binary.is_file():
                return Agent(shim, (str(binary.resolve()),))
    return None


def resolve_agent(path, provider, paths):
    try:
        if not path.is_absolute() or not path.is_file():
            return None
        if os.name != "nt":
            return Agent(path, (str(path.resolve(strict=True)),)) if os.access(path, os.X_OK) else None
        return resolve_windows_agent(path, provider, paths)
    except (OSError, RuntimeError):
        return None


def resolve_windows_agent(path, provider, paths):
    if path.suffix.casefold() == ".exe":
        if (
            provider == "opencode"
            and (path.parent / "resources" / "app.asar").is_file()
            and path.name.casefold() != "opencode-cli.exe"
        ):
            return None
        return Agent(path, (str(path.resolve(strict=True)),))
    if path.suffix.casefold() != ".cmd":
        return None
    if provider == "cursor":
        return bundled_cursor(path)
    if provider == "codex" and (native := bundled_codex(path)):
        return native
    if provider == "opencode":
        for package in ("@opencode/cli", "opencode-ai"):
            native = path.parent / "node_modules" / package / "bin" / "opencode.exe"
            if native.is_file():
                return Agent(path, (str(native.resolve()),))
    # Invoke known npm entry points with Node, so prompts never go through cmd.exe.
    node = next((p / "node.exe" for p in [path.parent, *paths] if (p / "node.exe").is_file()), None)
    if node:
        for relative in KNOWN_NODE_ENTRIES.get(provider, ()):
            script = path.parent / "node_modules" / relative
            if script.is_file():
                return Agent(path, (str(node.resolve()), str(script.resolve())))
    return None


def cli_override_key(provider):
    return f"REVISION_{cli_name(provider).upper()}_CLI"


def windows_opencode_candidates(local, roaming):
    if roaming:
        staged = Path(roaming) / "ai.opencode.desktop" / "cli"
        with suppress(OSError):
            releases = sorted(
                staged.iterdir(),
                key=lambda entry: tuple(map(int, re.findall(r"\d+", entry.name))),
                reverse=True,
            )
            for release in releases:
                yield release / "opencode-cli.exe"
                yield release / "opencode.exe"
    if local:
        base = Path(local)
        installs = [base / "OpenCode"]
        with suppress(OSError):
            installs.extend(
                entry
                for entry in (base / "Programs").iterdir()
                if "opencode" in entry.name.casefold() and entry.is_dir()
            )
        for root in installs:
            yield root / "opencode-cli.exe"
            yield root / "resources" / "opencode-cli.exe"


def executable(provider):
    provider = cli_name(provider)
    paths = user_paths()
    override = os.getenv(cli_override_key(provider))
    if override:
        return resolve_agent(Path(override).expanduser(), provider, paths)
    home = Path.home()
    roots = [*paths, *(home / relative for relative in INSTALL_DIRS[provider])]
    if os.name == "nt" and os.getenv("LOCALAPPDATA"):
        local = Path(os.environ["LOCALAPPDATA"])
        roots.extend((local / "cursor-agent", local / "Programs" / "cursor-agent"))
    suffixes = (".exe", ".cmd") if os.name == "nt" else ("",)
    for name in COMMANDS[provider]:
        for root in dict.fromkeys(roots):
            for suffix in suffixes:
                path = root / (name + suffix)
                agent = resolve_agent(path, provider, paths)
                if agent and (
                    name != "agent"
                    or any("cursor" in item.casefold() for item in (str(path), *agent.prefix))
                ):
                    return agent
    if os.name == "nt" and provider == "opencode":
        for path in windows_opencode_candidates(os.getenv("LOCALAPPDATA"), os.getenv("APPDATA")):
            if agent := resolve_agent(path, provider, paths):
                return agent
    return None


def agent_env(provider, agent, *, configured=False):
    env = os.environ.copy()
    if sys.platform.startswith("linux") and getattr(sys, "frozen", False):
        # External CLIs need the system libraries, not the desktop bundle's libraries.
        if original := env.pop("LD_LIBRARY_PATH_ORIG", None):
            env["LD_LIBRARY_PATH"] = original
        else:
            env.pop("LD_LIBRARY_PATH", None)
    for name in tuple(env):
        normalized = name.upper()
        is_key = normalized.endswith(("_API_KEY", "_ACCESS_TOKEN", "_AUTH_TOKEN"))
        is_override = normalized.startswith(("CLAUDE_CODE_USE_", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"))
        if normalized.startswith("REVIEW_") or (not configured and (is_key or is_override)):
            env.pop(name)
    for key in (
        "CODEX_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_CUSTOM_HEADERS",
        "AGY_ADC_AUTH",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_CLOUD_PROJECT",
        "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
        "CLAUDE_CODE_SKIP_VERTEX_AUTH",
        "CLAUDECODE",
        "OPENAI_ORG_ID",
        "OPENAI_PROJECT_ID",
        "CODEX_HOME_OVERRIDE",
        "OPENCODE_CONFIG_CONTENT",
        "OPENCODE_SERVER",
        "OPENCODE_SERVER_URL",
        "OPENCODE_ATTACH",
    ):
        env.pop(key, None)
    localhost_exclusions = (env.get("NO_PROXY", ""), "localhost", "127.0.0.1", "::1")
    env.update(NO_COLOR="1", CI="1", NO_PROXY=",".join(filter(None, localhost_exclusions)))
    if os.name != "nt":
        env["no_proxy"] = env["NO_PROXY"]
    if provider == "cursor":
        env["CURSOR_INVOKED_AS"] = agent.path.stem
    return env


def classify(message, fallback="Agent returned an error"):
    text = ANSI.sub("", message).casefold()
    if "variant unavailable for " in text:
        return ProviderError("OpenCode rejected the selected reasoning variant", "variant_unavailable")
    if re.search(
        r"\b(model_not_found|model_not_available|unsupported_model)\b"
        r"|\bmodel\b[^\n]{0,135}\b(?:does not exist|not supported|is not available|not found)\b",
        text,
    ):
        return ProviderError("The selected model was rejected by the provider", "model_unavailable")
    if any(
        marker in text
        for marker in (
            "rate limit",
            "exceeded your current quota",
            "quota exceeded",
            "usage limit reached",
            "hit your usage limit",
            "too many requests",
            "insufficient credits",
            "insufficient_quota",
            "usage_limit_reached",
            "resource_exhausted",
            "ratelimit",
            "rate_limit",
        )
    ) or re.search(r"\b(?:http(?: status)?|status(?: code)?)\s*[:=]?\s*429\b", text):
        return ProviderError("The provider reported a quota or rate limit", "quota")
    if any(
        marker in text
        for marker in (
            "not logged in",
            "unauthorized",
            "sign in",
            "http 401",
            "authentication failed",
            "login required",
            "not authenticated",
        )
    ):
        return ProviderError("Sign in to the local CLI and check the connection again", "login_required")
    if any(
        marker in text
        for marker in (
            "unknown option",
            "unexpected argument",
            "unrecognized arguments",
            "unrecognized flag",
        )
    ):
        return ProviderError("Update the selected CLI to a supported version", "incompatible")
    return ProviderError(fallback)


def stop_process_tree(process):
    if os.name == "nt":
        taskkill = Path(os.environ.get("SYSTEMROOT", r"C:\Windows")) / "System32" / "taskkill.exe"
        with suppress(OSError, subprocess.TimeoutExpired):
            subprocess.run(  # noqa: S603 - Windows utility and the PID of the process we launched
                [str(taskkill), "/PID", str(process.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
                creationflags=subprocess.CREATE_NO_WINDOW,
                check=False,
            )
    else:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
    with suppress(ProcessLookupError):
        process.kill()


def wait_for_cli(process, output, timeout, finish_event):
    if finish_event is None:
        return process.wait(timeout=timeout)
    deadline = monotonic() + timeout
    pending = b""
    with output.open("rb") as reader:
        while (remaining := deadline - monotonic()) > 0:
            try:
                return process.wait(timeout=min(0.25, remaining))
            except subprocess.TimeoutExpired:
                lines = (pending + reader.read(1_000_000)).split(b"\n")
                pending = lines.pop()
                if any(finish_event(json_object(line)) for line in lines):
                    # Some standalone OpenCode releases keep a private helper alive after the final step.
                    try:
                        return process.wait(timeout=min(1, max(0, deadline - monotonic())))
                    except subprocess.TimeoutExpired:
                        stop_process_tree(process)
                        return 0
    raise subprocess.TimeoutExpired(process.args, timeout)


def opencode_finished(event):
    part = event.get("part")
    return event.get("type") == "step_finish" and isinstance(part, dict) and part.get("reason") == "stop"


def run_cli(
    argv: Sequence[str],
    *,
    cwd,
    env,
    input_text=None,
    timeout=180,
    allowed=(0,),
    include_stderr=False,
    finish_event=None,
):
    # Output files keep a Windows helper that inherits its parent's pipes from defeating the timeout.
    with TemporaryDirectory(prefix="revision-cli-io-", ignore_cleanup_errors=True) as scratch:
        output = Path(scratch) / "stdout"
        with (
            TemporaryFile() as input_file,
            output.open("w+b") as output_file,
            TemporaryFile() as error_file,
        ):
            if input_text is not None:
                input_file.write(input_text.encode("utf-8"))
                input_file.seek(0)
            try:
                with subprocess.Popen(  # noqa: S603 - fixed CLI and flags, prompt via stdin
                    argv,
                    cwd=cwd,
                    env=env,
                    stdin=input_file if input_text is not None else subprocess.DEVNULL,
                    stdout=output_file,
                    stderr=error_file,
                    start_new_session=os.name != "nt",
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                ) as process:
                    try:
                        code = wait_for_cli(process, output, timeout, finish_event)
                    except subprocess.TimeoutExpired as exc:
                        stop_process_tree(process)
                        raise ProviderError("The local agent timed out", "timeout") from exc
            except OSError as exc:
                raise ProviderError("The local agent could not start", "not_installed") from exc
            output_file.seek(0)
            error_file.seek(0)
            stdout = output_file.read(8_000_000).decode("utf-8-sig", errors="replace")
            stderr = error_file.read(1_000_000).decode("utf-8-sig", errors="replace")
    if code not in allowed:
        errors = [event for event in json_events(stdout) if event.get("type") in ("error", "turn.failed")]
        failure = dumps(errors[-1]) if errors else stderr or stdout
        raise classify(failure, f"Agent exited with code {code}")
    return stdout + stderr if include_stderr else stdout


def json_object(raw):
    try:
        value = json.loads(raw)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def json_events(raw):
    for line in raw.splitlines():
        event = json_object(line)
        if event:
            yield event


def names(items):
    return sorted({m for m in items if isinstance(m, str) and MODEL_ID.fullmatch(m)}, key=str.casefold)


def extract_catalog(raw, provider):
    try:
        value = json.loads(raw)
    except ValueError:
        value = None
    if isinstance(value, dict):
        value = value.get("models", value.get("data"))
    if isinstance(value, list):
        return names(
            item if isinstance(item, str) else (item.get("id") or item.get("model") or item.get("value"))
            for item in value
            if isinstance(item, (dict, str))
        )
    candidates = []
    for line in ANSI.sub("", raw).splitlines():
        words = line.strip().lstrip("•*- ").split()
        if not words:
            continue
        model = words[0]
        if provider == "opencode" and "/" not in model:
            continue
        if provider != "opencode" and not (
            "-" in model or any(c.isdigit() for c in model) or model == "auto"
        ):
            continue
        candidates.append(model)
    return names(candidates)


def cached_codex_models():
    """Preview only public model metadata while the CLI refreshes its account catalog."""
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    labels, efforts = {}, {}
    try:
        with (home / "models_cache.json").open("rb") as stream:
            data = json.loads(stream.read(8_000_000))
    except (OSError, ValueError, RecursionError):
        data = {}
    rows = data.get("models") if isinstance(data, dict) else None
    for row in rows if isinstance(rows, list) else ():
        if not isinstance(row, dict) or row.get("visibility") != "list" or row.get("hidden"):
            continue
        model = row.get("slug")
        if not isinstance(model, str) or not MODEL_ID.fullmatch(model):
            continue
        name = row.get("display_name")
        labels[model] = name.strip()[:120] if isinstance(name, str) and name.strip() else model
        levels = row.get("supported_reasoning_levels")
        if isinstance(levels, list):
            efforts[model] = list(
                dict.fromkeys(
                    item["effort"]
                    for item in levels
                    if isinstance(item, dict)
                    and isinstance(item.get("effort"), str)
                    and item["effort"] in REASONING_EFFORTS
                )
            )
    return {"mode": "cached", "models": list(labels), "modelLabels": labels, "reasoningEfforts": efforts}


def codex_status(agent, cwd, env, *, details):
    queue = Queue()

    def collect(stream):
        try:
            for event in stream:
                value = json_object(event)
                if "result" in value or "error" in value:
                    queue.put(value)
        finally:
            queue.put(None)

    catalog_args = (
        ("-c", "model_providers.openai.model_catalog_url=" + json.dumps(CODEX_CATALOG))
        if details is not None
        else ()
    )
    with (
        CODEX_LOCK,
        TemporaryDirectory(prefix="revision-codex-", ignore_cleanup_errors=True) as sqlite_home,
        subprocess.Popen(  # noqa: S603 - fixed Codex app-server command
            agent.argv(
                "app-server",
                "-c",
                'model_provider="openai"',
                *catalog_args,
                "-c",
                "sqlite_home=" + json.dumps(sqlite_home),
            ),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=cwd,
            env=env,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        ) as proc,
    ):
        Thread(target=collect, args=(proc.stdout,), daemon=True).start()

        def send(message):
            proc.stdin.write(dumps(message) + "\n")
            proc.stdin.flush()

        deadline = monotonic() + 45
        request_id = 0

        def request(method, params):
            nonlocal request_id
            request_id += 1
            send({"id": request_id, "method": method, "params": params})
            while (remaining := deadline - monotonic()) > 0:
                response = queue.get(timeout=remaining)
                if response is None:
                    break
                if response.get("id") != request_id:
                    continue
                if isinstance(response.get("result"), dict):
                    return response["result"]
                error = response.get("error")
                if isinstance(error, dict):
                    if error.get("code") == -32601:
                        raise ProviderError("Update Codex CLI and refresh the connection", "incompatible")
                    raise classify(str(error.get("message", "")), "Codex app-server request failed")
                break
            else:
                raise Empty
            raise ProviderError("Codex did not return a model catalog", "catalog_unavailable")

        try:
            request("initialize", {"clientInfo": {"name": "revision", "version": __version__}})
            send({"method": "initialized"})
            account = request("account/read", {"refreshToken": False}).get("account")
            if account is None:
                return "login_required", [], "unavailable"
            if not isinstance(account, dict) or account.get("type") != "chatgpt":
                return "other_account", [], "unavailable"
            if details is None:
                return "account", [], "unavailable"
            config = request("config/read", {"includeLayers": False}).get("config", {})
            match config:
                case {"model_providers": {"openai": {"model_catalog_url": url}}} if url == CODEX_CATALOG:
                    confirmed = not config.get("model_catalog_json")
                case _:
                    confirmed = False
            if not confirmed:
                return "account", [], "unavailable"
            cursor = None
            seen = set()
            labels = {}
            efforts = {}
            while True:
                result = request("model/list", {"cursor": cursor, "limit": 100, "includeHidden": False})
                items = result.get("data")
                if not isinstance(items, list):
                    raise ProviderError("Codex returned an invalid model catalog", "catalog_unavailable")
                for item in items:
                    if not isinstance(item, dict) or item.get("hidden"):
                        continue
                    model, label = item.get("model"), item.get("displayName")
                    if isinstance(model, str) and MODEL_ID.fullmatch(model):
                        labels.setdefault(
                            model,
                            label.strip()[:120] if isinstance(label, str) and label.strip() else model,
                        )
                        if item.get("isDefault") is True:
                            details["defaultModel"] = model
                        if isinstance(options := item.get("supportedReasoningEfforts"), list):
                            efforts[model] = list(
                                dict.fromkeys(
                                    option["reasoningEffort"]
                                    for option in options
                                    if isinstance(option, dict)
                                    and isinstance(option.get("reasoningEffort"), str)
                                    and option["reasoningEffort"] in REASONING_EFFORTS
                                )
                            )
                cursor = result.get("nextCursor")
                if cursor is None:
                    choices = list(labels)
                    details["modelLabels"] = labels
                    details["reasoningEfforts"] = efforts
                    return "account", choices, "catalog" if choices else "unavailable"
                if not isinstance(cursor, str) or not cursor or cursor in seen:
                    raise ProviderError("Codex returned an invalid model cursor", "catalog_unavailable")
                seen.add(cursor)
        except Empty as exc:
            raise ProviderError("Codex timed out while loading models", "timeout") from exc
        except OSError as exc:
            raise ProviderError("Codex did not return a model catalog", "catalog_unavailable") from exc
        finally:
            # EOF lets the npm launcher reap its native Codex child before the temp directory is removed.
            with suppress(OSError):
                proc.stdin.close()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()


CLAUDE_ARGS = (
    "--print",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--setting-sources",
    "user",
    "--settings",
    '{"disableAllHooks":true}',
    "--no-session-persistence",
)


def claude_catalog(call):
    request = {"type": "control_request", "request_id": "models", "request": {"subtype": "list_models"}}
    try:
        raw = call(
            *CLAUDE_ARGS,
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            input_text=dumps(request) + "\n",
            timeout=12,
        )
        for event in json_events(raw):
            response = event.get("response", {})
            if event.get("type") == "control_response" and response.get("request_id") == "models":
                data = response.get("response")
                if isinstance(data, dict):
                    models = extract_catalog(dumps(data), "claude")
                    if models:
                        return models, "catalog"
    except ProviderError:
        pass
    return ["sonnet", "opus", "haiku"], "aliases"


def opencode_accounts(raw):
    # V2 exposes only credential metadata. Mixed credentials for one provider are ambiguous.
    try:
        integrations = json.loads(raw)
    except ValueError:
        integrations = None
    if isinstance(integrations, list):
        return {
            item["id"]
            for item in integrations
            if isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and isinstance(item.get("connections"), list)
            and item["connections"]
            and all(
                isinstance(c, dict)
                and c.get("type") == "credential"
                and c.get("method") == "oauth"
                and not c.get("status")
                for c in item["connections"]
            )
        }
    # V1 prints the provider display name followed by its credential type.
    aliases = {
        "openai": "openai",
        "chatgpt": "openai",
        "github copilot": "github-copilot",
        "opencode": "opencode",
        "opencode go": "opencode-go",
    }
    result = set()
    for line in ANSI.sub("", raw).splitlines():
        match = re.search(
            r"\b(openai|chatgpt|github copilot|opencode go|opencode)\s+(?:\(\s*)?oauth\b", line, re.I
        )
        if match:
            result.add(aliases[match.group(1).casefold()])
    return result


def agy_cloud_profile(env):
    # This file is CLI configuration, not the credential store. Only classify the routing fields.
    path = Path.home() / ".gemini" / "antigravity-cli" / "settings.json"
    if env.get("AGY_CONFIG_DIR") or env.get("GEMINI_CLI_HOME") or env.get("ANTIGRAVITY_CLI_HOME"):
        return True
    if not path.is_file():
        return False
    try:
        settings = json_object(path.read_text(encoding="utf-8"))
    except OSError:
        return True
    return bool(settings.get("gcp") or settings.get("modelProvider") == "gemini")


class LoginChecks:
    """Share a successful CLI preflight within one build, never credentials or failed checks."""

    def __init__(self):
        self.lock = Lock()
        self.checked = {}

    def status(self, cli):
        key = (cli.provider, cli.agent.path, cli.cwd, cli.configured)
        with self.lock:
            previous = self.checked.get(key)
            if previous and monotonic() - previous[0] < 45:
                # OpenCode builds its invocation and parses events differently for v1 and v2.
                _, result, cli.version, cli.major = previous
                return result
            result = cli.status()
            if result[0] in ("account", "configured"):
                self.checked[key] = monotonic(), result, cli.version, cli.major
            return result


class CliSession:
    def __init__(self, provider, agent, cwd, *, configured=False, timeout=180):
        self.provider = cli_name(provider)
        self.agent = agent
        self.cwd = cwd
        self.configured = configured
        self.env = agent_env(self.provider, agent, configured=configured)
        self.version = ""
        self.major = 0
        self.catalog_details = {}
        self.timeout = timeout

    def call(self, *args, **kwargs):
        kwargs.setdefault("timeout", self.timeout)
        return run_cli(self.agent.argv(*args), cwd=self.cwd, env=self.env, **kwargs)

    def check_version(self):
        raw = self.call("--version", timeout=8)
        match = VERSION.search(raw)
        if match:
            self.version = match.group(1)
            self.major = int(self.version.split(".", 1)[0])
        if self.provider == "opencode" and not self.major:
            raise ProviderError("Could not identify the OpenCode CLI version", "incompatible")

    def opencode(self, *args, **kwargs):
        extended = (*args, "--standalone") if self.major >= 2 else args
        return self.call(*extended, **kwargs)

    def status(self, *, models=False):
        provider = self.provider
        if provider == "opencode":
            return self.opencode_status(models)
        if provider == "codex":
            return codex_status(
                self.agent, self.cwd, self.env, details=self.catalog_details if models else None
            )
        elif provider == "claude":
            value = json_object(self.call("auth", "status", timeout=12, allowed=(0, 1)))
            if value.get("authMethod") != "claude.ai" or value.get("apiProvider") not in (
                None,
                "firstParty",
            ):
                return ("other_account" if value.get("loggedIn") else "login_required"), [], "unavailable"
            if models:
                choices, mode = claude_catalog(self.call)
                return "account", choices, mode
        elif provider == "cursor":
            try:
                raw = self.call("status", "--format", "json", timeout=12, allowed=(0, 1))
            except ProviderError as exc:
                if exc.code != "incompatible":
                    raise
                raw = self.call("status", timeout=12, allowed=(0, 1))
            value = json_object(raw)
            if not (
                value.get("isAuthenticated") is True
                or value.get("status") == "authenticated"
                or "logged in as" in raw.casefold()
            ):
                return "login_required", [], "unavailable"
            if models:
                try:
                    raw = self.call("models", timeout=15)
                except ProviderError as exc:
                    if exc.code in ("quota", "login_required"):
                        raise
                    raw = self.call("--list-models", timeout=15)
                return "account", extract_catalog(raw, provider), "catalog"
        elif provider == "antigravity":
            if agy_cloud_profile(self.env):
                return "other_account", [], "unavailable"
            choices = extract_catalog(self.call("models", timeout=18), provider)
            if not choices:
                return "login_required", [], "unavailable"
            return "account", choices, "catalog"
        return "account", [], "unavailable"

    def opencode_status(self, models):
        self.check_version()
        auth = "configured" if self.configured else "account"
        accounts = None
        if not self.configured:
            flags = ("--format", "json") if self.major >= 2 else ()
            accounts = opencode_accounts(self.opencode("auth", "list", *flags, timeout=18))
            if not accounts:
                return "login_required", [], "unavailable"
        if not models:
            return auth, accounts or [], "catalog" if accounts else "unavailable"
        if self.major >= 2:
            # The private server can return an empty snapshot before providers have loaded.
            with suppress(ProviderError):
                data = json_object(self.call("api", "model.list", timeout=12)).get("data")
                labels, efforts = {}, {}
                for row in data if isinstance(data, list) else []:
                    if not isinstance(row, dict):
                        continue
                    provider, ident = row.get("providerID"), row.get("id")
                    if not isinstance(provider, str) or not isinstance(ident, str):
                        continue
                    model = f"{provider}/{ident}"
                    if not MODEL_ID.fullmatch(model) or (accounts and provider not in accounts):
                        continue
                    label = row.get("name")
                    labels[model] = (
                        label.strip()[:120] if isinstance(label, str) and label.strip() else model
                    )
                    variants = row.get("variants")
                    efforts[model] = [
                        variant["id"]
                        for variant in (variants if isinstance(variants, list) else [])
                        if isinstance(variant, dict)
                        and isinstance(variant.get("id"), str)
                        and MODEL_ID.fullmatch(f"{model}#{variant['id']}")
                    ]
                if labels:
                    self.catalog_details.update(modelLabels=labels, reasoningEfforts=efforts)
                    return auth, names(labels), "catalog"
        choices = extract_catalog(self.opencode("models", timeout=35), "opencode")
        if accounts:
            choices = [model for model in choices if model.split("/")[0] in accounts]
        return auth, choices, "catalog" if choices else "unavailable"

    def submit(
        self,
        provider,
        model,
        prompt,
        *,
        local=None,
        literature_url=None,
        ready=None,
        effort="",
        checks=None,
    ):
        if provider in LOCAL_RUNTIMES:
            self.check_version()
        else:
            status, accounts, _ = checks.status(self) if checks else self.status()
            if status not in ("account", "configured"):
                raise ProviderError(
                    "The selected CLI has no verified subscription login. Check its connection in Settings.",
                    status,
                )
            if provider == "opencode" and not self.configured and model.split("/")[0] not in accounts:
                raise ProviderError(
                    "Choose an OpenCode model from a verified OAuth connection", "other_account"
                )
        if ready and provider != "codex":
            ready()
        model_args = ("--model", model) if model else ()
        if provider == "codex":
            config_args = ["-c", "model_reasoning_effort=" + json.dumps(effort)] if effort else []
            if literature_url:
                prefix = f"mcp_servers.{LITERATURE_SERVER}"
                config_args += [
                    "-c",
                    f"{prefix}.url={dumps(literature_url)}",
                    "-c",
                    f"{prefix}.startup_timeout_sec=10",
                    "-c",
                    f"{prefix}.tool_timeout_sec=75",
                ]
            with TemporaryDirectory(prefix="revision-codex-", ignore_cleanup_errors=True) as sqlite_home:
                if ready:
                    ready()
                return self.call(
                    "exec",
                    "--ephemeral",
                    "--skip-git-repo-check",
                    "--sandbox",
                    "read-only",
                    "-c",
                    'approval_policy="never"',
                    "-c",
                    'model_provider="openai"',
                    "-c",
                    "sqlite_home=" + json.dumps(sqlite_home),
                    "--json",
                    *config_args,
                    *model_args,
                    "-",
                    input_text=prompt,
                )
        if provider == "claude":
            args = list(CLAUDE_ARGS)
            if literature_url:
                args[args.index("--mcp-config") + 1] = dumps(
                    {"mcpServers": {LITERATURE_SERVER: {"type": "http", "url": literature_url}}}
                )
                args += [
                    "--allowedTools",
                    *(f"mcp__{LITERATURE_SERVER}__{name}" for name in LITERATURE_TOOLS),
                ]
            return self.call(*args, "--output-format", "json", *model_args, input_text=prompt)
        if provider == "cursor":
            return self.call(
                "--print",
                "--mode",
                "ask",
                "--trust",
                "--output-format",
                "json",
                *model_args,
                input_text=prompt,
            )
        if provider == "antigravity":
            if literature_url:
                settings = Path(self.cwd) / ".agents"
                settings.mkdir()
                (settings / "mcp_config.json").write_text(
                    dumps(
                        {
                            "mcpServers": {
                                LITERATURE_SERVER: {
                                    "serverUrl": literature_url,
                                    "timeoutSeconds": 75,
                                    "tools": {name: {"eager": True} for name in LITERATURE_TOOLS},
                                }
                            }
                        }
                    ),
                    encoding="utf-8",
                )
            message = {"event": "user", "message": {"content": prompt}}
            return self.call(
                "--mode",
                "plan",
                "--sandbox",
                "--disable-slash-commands",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                *model_args,
                input_text=dumps(message) + "\n",
            )
        return self.run_opencode(model, prompt, local, literature_url)

    def run_opencode(self, model, prompt, local, literature_url):
        if "/" not in model and local is None:
            raise ProviderError("Choose the exact OpenCode provider/model ID", "model_required")
        config = {"model": model}
        if self.major >= 2:
            config.update(
                permissions=[{"action": "*", "resource": "*", "effect": "deny"}],
                policies=[{"action": "tool.use", "resource": "*", "effect": "deny"}],
                agents={name: {"model": model} for name in ("title", "compaction")},
            )
        else:
            config.update(permission={"*": "deny"}, share="disabled", small_model=model)
        if literature_url:
            server = {"type": "remote", "url": literature_url, "timeout": 75_000}
            if self.major >= 2:
                config["mcp"] = {
                    "servers": {LITERATURE_SERVER: {**server, "codemode": False, "protocol": "legacy"}}
                }
                for tool in LITERATURE_TOOLS:
                    action = f"{LITERATURE_SERVER}_{tool}"
                    config["permissions"].append({"action": action, "resource": "*", "effect": "allow"})
                    config["policies"].append(
                        {"action": "tool.use", "resource": f"{action}:*", "effect": "allow"}
                    )
            else:
                config["mcp"] = {LITERATURE_SERVER: server}
                config["permission"][f"{LITERATURE_SERVER}_*"] = "allow"
        if local is not None:
            self.env["OPENCODE_DISABLE_MODELS_FETCH"] = "1"
            model_id = model
            model = f"revision-local/{model_id}"
            base, key = local
            entry = {"name": "Revision local inference", "models": {model_id: {"name": model_id}}}
            settings = {"baseURL": base, "apiKey": key}
            if literature_url:
                entry["models"][model_id].update(
                    {"capabilities": {"tools": True}} if self.major >= 2 else {"tool_call": True}
                )
            if self.major >= 2:
                entry.update(package="@opencode/ai/providers/openai-compatible", settings=settings)
                config["providers"] = {"revision-local": entry}
                config["agents"] = {name: {"model": model} for name in ("title", "compaction")}
            else:
                entry.update(npm="@ai-sdk/openai-compatible", options=settings)
                config.update(
                    provider={"revision-local": entry},
                    enabled_providers=["revision-local"],
                    small_model=model,
                )
        config["model"] = model
        self.env.update(
            OPENCODE_CONFIG_CONTENT=dumps(config),
            OPENCODE_CONFIG_PROJECT_DISABLE="1",
            OPENCODE_DISABLE_AUTOUPDATE="1",
            OPENCODE_DISABLE_SHARE="1",
            OPENCODE_DISABLE_LSP_DOWNLOAD="1",
            OPENCODE_DISABLE_AUTOCOMPACT="1",
        )
        return self.opencode(
            "run",
            "--format",
            "json",
            "--model",
            model,
            input_text=prompt,
            finish_event=opencode_finished if self.major >= 2 else None,
        )


def cli_catalog(route):
    key = route["provider"]
    cli = None
    try:
        agent = executable(key)
        if not agent:
            return {"available": False, "models": [], "mode": "not_installed", "auth": "not_installed"}
        with TemporaryDirectory(prefix="revision-catalog-") as cwd:
            cli = CliSession(key, agent, cwd, configured=route.get("auth") == "configured")
            if key != "opencode":
                cli.check_version()
            auth, models, mode = cli.status(models=True)
    except (OSError, ProviderError) as exc:
        code = exc.code if isinstance(exc, ProviderError) else "catalog_unavailable"
        return {
            "available": True,
            "models": [],
            "auth": code,
            "mode": "unavailable",
            "version": cli.version if cli else "",
        }
    return {
        "available": True,
        "models": models,
        "auth": auth,
        "mode": mode,
        "version": cli.version,
        **cli.catalog_details,
    }


def open_login(provider):
    commands = {
        "codex": ("login",),
        "claude": ("auth", "login"),
        "opencode": ("auth", "login"),
        "cursor": ("login",),
        "antigravity": (),
    }
    if provider not in commands or os.name != "nt":
        raise ValueError("This agent cannot open a sign-in terminal here")
    agent = executable(provider)
    if not agent:
        raise ValueError("Install the selected CLI before signing in")
    env = agent_env(provider, agent)
    env.pop("CI", None)
    subprocess.Popen(  # noqa: S603 - fixed login command, launched only by the local user
        agent.argv(*commands[provider]),
        cwd=Path.home(),
        env=env,
        creationflags=subprocess.CREATE_NEW_CONSOLE,
    )


def normalized_output(stdout, provider):
    if provider == "codex":
        lines, errors = [], []
        for event in json_events(stdout):
            kind, item = event.get("type"), event.get("item", {})
            if kind == "turn.failed":
                raise classify(dumps(event))
            if kind == "error":
                errors.append(event)
            if kind == "item.completed" and item.get("type") == "agent_message":
                lines.append(item["text"])
        if lines:
            return lines[-1]
        if errors:
            raise classify(dumps(errors[-1]))
        return ""
    if provider in {"opencode", *LOCAL_RUNTIMES}:
        parts = []
        for event in json_events(stdout):
            if event.get("type") == "error":
                raise classify(dumps(event))
            if event.get("type") == "text":
                parts.append(event.get("part", {}).get("text", ""))
        return "".join(parts)
    result = json_object(stdout)
    if provider == "antigravity" and not result:
        result = next((e.get("result", {}) for e in json_events(stdout) if e.get("event") == "result"), {})
    if not result:
        return ""
    if (
        result.get("is_error")
        or result.get("success") is False
        or str(result.get("status", "")).casefold() in {"error", "max_turns", "cancelled", "timeout"}
    ):
        raise classify(dumps(result))
    for key in ("structured_output", "result", "response", "output", "text"):
        value = result.get(key)
        if isinstance(value, str):
            return value
        if isinstance(value, dict):
            return value["text"] if isinstance(value.get("text"), str) else dumps(value)
    return dumps(result)


def run_agent(
    route, prompt, *, cwd=None, local=None, timeout=None, literature_url=None, ready=None, checks=None
):
    provider, model = route["provider"], route["model"]
    agent = executable(provider)
    if not agent:
        raise ProviderError("Install the selected CLI and refresh its connection", "not_installed")
    with TemporaryDirectory(prefix="revision-run-", ignore_cleanup_errors=True) as fallback:
        session = CliSession(
            provider,
            agent,
            fallback if literature_url else cwd or fallback,
            configured=route.get("auth") == "configured",
            timeout=timeout or 180,
        )
        output = session.submit(
            provider,
            model,
            prompt,
            local=local,
            literature_url=literature_url,
            ready=ready,
            effort=route.get("reasoningEffort", ""),
            checks=checks,
        )
        answer = normalized_output(output, provider)
    if not answer.strip():
        raise ProviderError("The agent returned no structured response", "empty_response")
    return answer
