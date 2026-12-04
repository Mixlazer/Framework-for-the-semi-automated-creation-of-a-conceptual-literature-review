#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
version=${1:-}
app_version=$(python -c 'from review import __version__; print(__version__)')
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || "$version" != "$app_version" ]]; then
    echo "Expected the current Revision version ($app_version)." >&2
    exit 1
fi
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    echo "Build this archive on Linux x86_64." >&2
    exit 1
fi

build=$(mktemp -d)
trap 'rm -rf -- "$build"' EXIT
destination="$root/dist/linux/release"
mkdir -p "$destination"
python -m PyInstaller \
    --noconfirm --clean --onedir --name Revision \
    --distpath "$build/bundle" --workpath "$build/work" --specpath "$build" --paths "$root" \
    --add-data "$root/web:web" --add-data "$root/examples:examples" \
    --collect-all webview --hidden-import webview.platforms.qt \
    --collect-binaries onnxruntime --copy-metadata huggingface-hub --collect-all hf_xet \
    "$root/desktop/launcher.py"

cp LICENSE THIRD_PARTY_NOTICES "$build/bundle/Revision/"
archive="Revision-$version-linux-x64.tar.gz"
tar -C "$build/bundle" -czf "$build/$archive" Revision
mv "$build/$archive" "$destination/"
(cd "$destination" && sha256sum "$archive" > SHA256SUMS.txt)
