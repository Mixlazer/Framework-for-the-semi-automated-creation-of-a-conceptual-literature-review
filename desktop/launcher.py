import os
import sys
from pathlib import Path

from review.desktop import main

if __name__ == "__main__":
    # PyInstaller's Windows GUI bootloader may leave the standard handles unset.
    with Path(os.devnull).open("w", encoding="utf-8") as sink:
        sys.stdout = sys.stdout if sys.stdout is not None else sink
        sys.stderr = sys.stderr if sys.stderr is not None else sink
        raise SystemExit(main())
