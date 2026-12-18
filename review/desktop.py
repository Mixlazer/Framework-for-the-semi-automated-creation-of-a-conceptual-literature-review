"""Desktop window around the loopback server and packaged application smoke tests."""

import argparse
import json
import logging
import os
import sys
from contextlib import contextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, Thread

from . import __version__, agents, embeddings, providers, workspaces
from .server import App, Server
from .store import dumps

APP_NAME = "Ревизия · Revision"
APP_MUTEX = r"Local\RevisionDesktop"
LOG = logging.getLogger(__name__)


def data_home():
    if os.name == "nt":
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "Revision"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Revision"
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "revision"


def message(text):
    if os.name == "nt":
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, text, APP_NAME, 0x40)
    else:
        print(text, file=sys.stderr)


@contextmanager
def singleton():
    if os.name != "nt":
        yield True
        return
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateMutexW
    create.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    create.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    handle = create(None, False, APP_MUTEX)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    already_open = ctypes.get_last_error() == 183
    try:
        yield not already_open
    finally:
        close(handle)


@contextmanager
def serving(app, port=0):
    try:
        server = Server(("127.0.0.1", port), app)
    except OSError:
        if not port:
            raise
        server = Server(("127.0.0.1", 0), app)
    with server:
        thread = Thread(target=server.serve_forever, name="revision-loopback", daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()
            app.pool.shutdown(wait=True, cancel_futures=False)
            app.cards.pool.shutdown(wait=True, cancel_futures=True)


def desktop():
    import webview

    data = data_home()
    data.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        filename=data / "desktop.log",
        level=logging.INFO,
        encoding="utf-8",
        format="%(asctime)s %(levelname)s %(message)s",
    )
    if os.name == "nt":
        import ctypes

        with suppress(OSError):
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Mixlazer.Revision")
    dialog_lock = Lock()

    preferences = data / "cli-paths.json"
    try:
        stored = json.loads(preferences.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        stored = {}
    paths = {
        name: stored[name]
        for name in agents.COMMANDS
        if isinstance(stored, dict) and isinstance(stored.get(name), str)
    }
    for provider, file in paths.items():
        os.environ.setdefault(agents.cli_override_key(provider), file)

    def choose(kind, start, **options):
        with dialog_lock:
            result = window.create_file_dialog(kind, directory=str(start), **options)
            return result[0] if result else None

    def pick_folder(start):
        return choose(webview.FileDialog.FOLDER, start)

    def pick_export():
        return choose(
            webview.FileDialog.SAVE,
            Path.home(),
            save_filename="index.md",
            file_types=("Markdown (*.md)",),
        )

    def pick_cli(provider):
        filters = {"file_types": ("CLI (*.exe;*.cmd)",)} if os.name == "nt" else {}
        filename = choose(webview.FileDialog.OPEN, Path.home(), **filters)
        if filename is None:
            return False
        path = Path(filename)
        if not agents.resolve_agent(path, provider, agents.user_paths()):
            raise ValueError("Choose the CLI executable or its supported npm shim")
        updated = {**paths, provider: str(path)}
        workspaces.atomic_text(preferences, dumps(updated))
        paths.update(updated)
        os.environ[agents.cli_override_key(provider)] = str(path)
        return True

    app = App(
        data / "review.sqlite",
        workspace_root=Path.home() / "Revision Projects",
        folder_picker=pick_folder,
        cli_picker=pick_cli,
        export_picker=pick_export,
    )
    # Keep browser storage stable across launches without sharing a fixed WSL/Windows port.
    port_file = data / "desktop-port"
    port = 0
    with suppress(OSError, ValueError):
        saved = int(port_file.read_text(encoding="ascii"))
        if 1024 <= saved <= 65535:
            port = saved
    with serving(app, port) as address:
        with suppress(OSError):
            workspaces.atomic_text(port_file, address.rsplit(":", 1)[1])
        window = webview.create_window(
            APP_NAME, address, width=1280, height=850, min_size=(420, 540), text_select=True
        )
        webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
        webview.start(
            gui=desktop_renderer(),
            private_mode=False,
            storage_path=str(data / "webview"),
        )


def desktop_renderer():
    if os.name == "nt":
        return "edgechromium"
    return "qt" if sys.platform.startswith("linux") else None


def smoke_test(report):
    if getattr(sys, "frozen", False):
        # Verify the packaged imports can be loaded on the target.
        import webview

        if not callable(webview.start):
            raise RuntimeError("The packaged WebView is unavailable")
        available = embeddings.available()
        for name, dimensions in (("e5", 384), ("minilm", 384), ("frida", 1536)):
            if name not in available:
                raise RuntimeError(f"The packaged {name} runtime is unavailable")
            query = embeddings.embed(name, ("Сколько программистов вкрутят лампочку?",), "query")[0]
            relevant, unrelated = embeddings.embed(
                name,
                ("Чтобы вкрутить лампочку, нужны три программиста.", "Лёд тает при комнатной температуре."),
                "document",
            )
            if not (len(query) == dimensions and abs(float(query @ query) - 1) < 0.01):
                raise RuntimeError(f"The packaged {name} runtime returned an invalid embedding")
            if not float(query @ relevant) > float(query @ unrelated):
                raise RuntimeError(f"The packaged {name} runtime broke semantic ranking")
    with TemporaryDirectory(prefix="revision-setup-test-") as root:
        base = Path(root)
        parent = base / "Папка для обзоров"
        parent.mkdir()
        with serving(App(base / "review.sqlite", workspace_root=base / "projects")) as address:
            headers = {"X-Review-Request": "1", "Origin": address}
            if providers.request_json(address + "/api/state")["projects"]:
                raise RuntimeError("The application created a project before first use")
            default = providers.request_json(
                address + "/api/projects",
                {"title": "First review", "language": "en", "parentFolder": ""},
                headers=headers,
            )
            if Path(default["workspace"]) != (base / "projects" / "First review").resolve():
                raise RuntimeError("The initial default project folder was not created")
            created = providers.request_json(
                address + "/api/projects",
                {"title": "Устойчивость агентов", "language": "ru", "parentFolder": str(parent)},
                headers=headers,
            )
            state = providers.request_json(address + f"/api/state?project={created['id']}")
            workspace = parent.resolve() / "Устойчивость агентов"
            files = sorted(p.name for p in workspace.iterdir())
            if Path(state["project"]["workspace"]) != workspace or files != [
                "index.md",
                "project.json",
                "publications.json",
            ]:
                raise RuntimeError("The installed application did not create its review directory")
            if not (workspace / "index.md").read_text(encoding="utf-8").startswith("# "):
                raise RuntimeError("The installed application did not export the review index")
            if getattr(sys, "frozen", False) and sys.platform.startswith("linux"):
                import webview

                window = webview.create_window(APP_NAME, address, width=900, height=650, text_select=True)
                loaded = []

                def check_window():
                    try:
                        if window.events.loaded.wait(15):
                            loaded.append(window.get_current_url())
                    finally:
                        window.destroy()

                webview.start(check_window, gui=desktop_renderer(), private_mode=True)
                if loaded not in ([address], [address + "/"]):
                    raise RuntimeError("The packaged desktop window did not load the review workspace")
    report.write_text(dumps({"version": __version__, "files": files, "ok": True}), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=APP_NAME)
    parser.add_argument("--smoke-test", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.smoke_test:
        try:
            smoke_test(args.smoke_test)
        except Exception as exc:
            args.smoke_test.write_text(
                dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}), encoding="utf-8"
            )
            return 1
        return 0
    try:
        with singleton() as first:
            if first:
                desktop()
            else:
                message(
                    "Ревизия уже запущена. Если окно закрыто, дождитесь завершения активного исследования."
                )
    except Exception:
        LOG.exception("Desktop startup failed")
        runtime = " Проверьте Microsoft Edge WebView2 Runtime." if os.name == "nt" else ""
        message(
            "Не удалось запустить «Ревизию»."  # noqa: RUF001 - Russian interface string.
            f"{runtime} Журнал запуска: {data_home() / 'desktop.log'}"
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
