"""Filesystem workspaces for reviews created in the local edition."""

import os
import re
import unicodedata
from contextlib import contextmanager, suppress
from pathlib import Path
from tempfile import NamedTemporaryFile

from . import knowledge
from .store import dumps

INVALID_COMPONENT = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
DEVICE_NAME = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\..*)?", re.I)


def folder_name(title):
    name = INVALID_COMPONENT.sub(" ", unicodedata.normalize("NFC", title))
    name = " ".join(name.split()).strip(" .")
    name = name[:80].encode()[:180].decode(errors="ignore").rstrip(" .") or "Review"
    return "_" + name if DEVICE_NAME.fullmatch(name) else name


def project_parent(value, default):
    if not value:
        default.mkdir(parents=True, exist_ok=True)
        return default.resolve()
    folder = Path(value).expanduser()
    if not folder.is_absolute():
        raise ValueError("Choose an absolute path for the research folder")
    if folder.resolve() == default:
        default.mkdir(parents=True, exist_ok=True)
    if not folder.is_dir():
        raise ValueError("The chosen parent folder does not exist")
    return folder.resolve(strict=True)


def available_workspace(location):
    if not location:
        return None
    folder = Path(location)
    if not folder.is_dir() or folder.resolve() != folder:
        raise ValueError(
            "The project folder is unavailable. Reconnect its drive or restore the original folder."
        )
    return folder


@contextmanager
def create_folder(parent, title):
    base = folder_name(title)
    for count in range(1, 10001):
        folder = parent / (base if count == 1 else f"{base} ({count})")
        try:
            folder.mkdir()
        except FileExistsError:
            continue
        break
    else:
        raise ValueError("Too many folders share this project name")
    try:
        yield folder
    except Exception:
        for name in ("project.json", "publications.json", "index.md"):
            with suppress(FileNotFoundError):
                (folder / name).unlink()
        with suppress(OSError):
            folder.rmdir()
        raise


def atomic_text(path, text):
    temporary = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=path.parent, prefix=".revision-", delete=False
        ) as file:
            temporary = Path(file.name)
            file.write(text)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def materialize(workspace, snapshot):
    project = snapshot["project"]
    settings = project["settings"]
    roles = {
        role: {field: settings.get(role, {}).get(field, "") for field in ("provider", "model")}
        for role in ("search", "verify")
    }
    details = {key: project[key] for key in ("id", "title", "question", "language", "revision")}
    details.update(format=1, **roles)
    contents = {
        "project.json": dumps(details) + "\n",
        "publications.json": dumps({"papers": snapshot["papers"], "links": snapshot["links"]}) + "\n",
        "index.md": knowledge.export_index(project, snapshot["review"], snapshot["papers"]),
    }
    for name, value in contents.items():
        atomic_text(workspace / name, value)


def open_folder(workspace):
    if os.name != "nt":
        raise ValueError("Open the folder path with your file manager")
    os.startfile(str(workspace))  # noqa: S606 - workspace is a verified directory, not an executable
