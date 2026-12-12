#!/usr/bin/env python3
"""Build build/lambda.zip for the scan Lambda (Python 3.13, arm64).

Contents: backend/scan.py and backend/lambda_handler.py, plus backend/requirements-lambda.txt.

Dependencies come from PyPI as prebuilt manylinux wheels, so this works from any machine without
Docker. The zip is reproducible (fixed timestamps, sorted entries): Terraform only updates the
function when its contents actually change.
"""

import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
DEPS = BUILD / "lambda-deps"
OUT = BUILD / "lambda.zip"
SOURCES = ["scan.py", "lambda_handler.py"]


def main() -> None:
    reqs = ROOT / "backend" / "requirements-lambda.txt"
    pins = reqs.read_text() + (ROOT / "backend" / "requirements.txt").read_text()  # it includes this one
    stamp = DEPS / ".requirements"
    if not stamp.exists() or stamp.read_text() != pins:
        shutil.rmtree(DEPS, ignore_errors=True)
        subprocess.run([
            sys.executable, "-m", "pip", "install", "--quiet", "--disable-pip-version-check",
            "--target", str(DEPS), "--requirement", str(reqs),
            "--platform", "manylinux2014_aarch64", "--implementation", "cp", "--python-version", "3.13",
            "--only-binary=:all:",
        ], check=True)
        stamp.write_text(pins)

    files = [(p, p.relative_to(DEPS)) for p in DEPS.rglob("*")
             if p.is_file() and p != stamp and "__pycache__" not in p.parts]
    files += [(ROOT / "backend" / name, Path(name)) for name in SOURCES]

    tmp = OUT.with_suffix(".zip.tmp")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for src, arc in sorted(files, key=lambda f: f[1].as_posix()):
            info = zipfile.ZipInfo(arc.as_posix(), date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, src.read_bytes())
    tmp.replace(OUT)
    print(f"{OUT.relative_to(ROOT)}: {OUT.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
