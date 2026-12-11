#!/usr/bin/env python3
"""Regenerate the checked-in, SDK-free subset of the pinned MIT MGU App Kit."""

import gzip
import io
from pathlib import Path
import subprocess
import sys
import tarfile

REVISION = "3fed1429b8f77b0b46d3aec0aec455f03296d4e8"
FILES = (
    "kit/runtime",
    "kit/platform/permissions.json",
    "kit/localization/credit.ko.json",
    "kit/localization/fonts/korean.json",
    "kit/localization/fonts/OFL-NotoSansKR.txt",
    "kit/tools/build.py",
    "kit/tools/localize.py",
    "kit/tools/locale-revisions.json",
    "kit/tools/pack_data.py",
    "kit/tools/make_icon.js",
    "kit/tools/oapgen",
)


def normalize(info):
    info.uid = info.gid = info.mtime = 0
    info.uname = info.gname = ""
    info.mode = 0o644
    return info


if __name__ == "__main__":
    source = Path(sys.argv[1]).resolve()
    contents = subprocess.check_output(
        ["git", "-C", str(source), "archive", "--format=tar", REVISION, "LICENSE", *FILES]
    )
    output = Path(__file__).with_name("mgu-center-kit.tar.gz")
    with tarfile.open(fileobj=io.BytesIO(contents), mode="r:") as pinned, \
         output.open("wb") as handle, gzip.GzipFile(fileobj=handle, mode="wb", mtime=0, filename="") as gz:
        with tarfile.open(fileobj=gz, mode="w") as archive:
            for entry in sorted(pinned.getmembers(), key=lambda item: item.name):
                if not entry.isfile():
                    continue
                stream = pinned.extractfile(entry)
                if entry.name == "LICENSE":
                    entry.name = "kit/runtime/LICENSE-MGU-APP-KIT.txt"
                entry.pax_headers = {}
                archive.addfile(normalize(entry), stream)
