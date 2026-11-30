"""Package gesture_review/ into gesture_review.ankiaddon (a zip of the folder contents)."""

import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "gesture_review")
OUT = os.path.join(HERE, "gesture_review.ankiaddon")
SKIP_DIRS = {"__pycache__", "user_files"}

with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(SRC):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if name == "meta.json" or name.endswith(".pyc"):
                continue
            path = os.path.join(root, name)
            z.write(path, os.path.relpath(path, SRC))

print(f"wrote {OUT} ({os.path.getsize(OUT) / 1e6:.1f} MB)")
