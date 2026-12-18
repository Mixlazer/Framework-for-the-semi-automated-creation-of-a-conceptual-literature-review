#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

for version in 1.19.6 2.4.4; do
    mkdir -p "$work/$version"
    url="https://github.com/anomalyco/opencode/releases/download/v$version"
    if [[ "${RUNNER_OS:-}" == Windows ]]; then
        archive="$work/opencode.zip"
        binary="$work/$version/opencode.exe"
        curl -fsSL --retry 2 --max-time 120 "$url/opencode-windows-x64.zip" -o "$archive"
        python -m zipfile -e "$archive" "$work/$version"
    else
        archive="$work/opencode.tar.gz"
        binary="$work/$version/opencode"
        curl -fsSL --retry 2 --max-time 120 "$url/opencode-linux-x64.tar.gz" -o "$archive"
        tar -xzf "$archive" -C "$work/$version" opencode
    fi

    OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1 python - "$binary" "$version" <<'PY'
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from review import providers
from review.desktop import serving
from review.server import App
from review.store import dumps

binary, version = sys.argv[1:]
os.environ["REVISION_OPENCODE_CLI"] = str(Path(binary).resolve(strict=True))
with TemporaryDirectory(prefix="revision-opencode-") as temp:
    root = Path(temp)
    os.environ["HOME"] = os.environ["USERPROFILE"] = temp
    for name in ("XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"):
        child = root / name
        child.mkdir()
        os.environ[name] = str(child)
    config = root / "XDG_CONFIG_HOME" / "opencode" / "opencode.json"
    config.parent.mkdir()
    entry = {"name": "Fixture", "models": {"fixture": {"name": "Fixture"}}}
    settings = {"baseURL": "http://127.0.0.1:8123/v1", "apiKey": "loopback-fixture"}
    if version.startswith("1."):
        entry.update(npm="@ai-sdk/openai-compatible", options=settings)
        profile = {"provider": {"fixture": entry}}
    else:
        entry.update(package="@opencode/ai/providers/openai-compatible", settings=settings)
        profile = {"providers": {"fixture": entry}}
    config.write_text(dumps(profile), encoding="utf-8")
    try:
        with serving(App(root / "review.sqlite")) as address:
            catalog = providers.request_json(address + "/api/catalog?provider=opencode&auth=configured")
            if catalog["auth"] != "configured" or catalog["version"] != version or "fixture/fixture" not in catalog["models"]:
                raise SystemExit(f"OpenCode {version} catalog failed: {catalog['auth']} / {catalog['version']}")
    finally:
        # OpenCode 2 keeps the isolated catalog database open until its service stops.
        if version.startswith("2."):
            subprocess.run([os.environ["REVISION_OPENCODE_CLI"], "service", "stop"], check=True, timeout=30)
    print(f"OpenCode {version}: native CLI and configured model catalog passed")
PY
done
