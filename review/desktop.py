"""Desktop window around the loopback server and Windows installer smoke test."""

import argparse
import logging
import os
import sys
from contextlib import contextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, Thread

from . import __version__, providers
from .server import App, Server
from .store import dumps

APP_NAME = "Ревизия · Revision"
APP_MUTEX = r"Local\RevisionDesktop"
APP_PORT = 48765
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

    def pick_folder(start):
        if not dialog_lock.acquire(blocking=False):
            return None
        try:
            paths = window.create_file_dialog(webview.FileDialog.FOLDER, directory=str(start))
            return paths[0] if paths else None
        finally:
            dialog_lock.release()

    app = App(
        data / "review.sqlite", workspace_root=Path.home() / "Revision Projects", folder_picker=pick_folder
    )
    with serving(app, APP_PORT) as address:
        window = webview.create_window(APP_NAME, address, width=1280, height=850, min_size=(420, 540))
        webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
        webview.start(
            gui="edgechromium" if os.name == "nt" else None,
            private_mode=False,
            storage_path=str(data / "webview"),
        )


def smoke_test(report):
    if getattr(sys, "frozen", False):
        # Verify the packaged imports can be loaded on the target.
        import webview

        if not callable(webview.start):
            raise RuntimeError("The packaged WebView is unavailable")
    with TemporaryDirectory(prefix="revision-setup-test-") as root:
        base = Path(root)
        parent = base / "Папка для обзоров"
        parent.mkdir()
        with serving(App(base / "review.sqlite", workspace_root=base / "projects")) as address:
            headers = {"X-Review-Request": "1", "Origin": address}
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
        message(
            "Не удалось запустить «Ревизию»."  # noqa: RUF001 - Russian interface string.
            " Проверьте Microsoft Edge WebView2 Runtime. "
            f"Журнал запуска: {data_home() / 'desktop.log'}"
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
