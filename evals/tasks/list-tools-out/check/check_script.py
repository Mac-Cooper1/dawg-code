"""Runs every new Python script of the workspace, in copies of it: one with its own
loans and one with check/other_loans.csv. Spaces at line ends and blank lines are
forgiven.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

TASK = Path(os.environ["TASK_DIR"])
WORKSPACE = Path(os.environ["WORKSPACE"])
SKIPPED = {".git", ".venv", "venv", "__pycache__"}
IN_PLACE = re.compile(r"asked/q_[^/]+\.py", re.IGNORECASE)

OWN = ["Hedge trimmer", "Tile cutter", "Extension ladder", "Pressure washer"]
OTHER = ["Extension ladder", "Cordless drill", "Wallpaper steamer"]


def new_scripts():
    for path in sorted(WORKSPACE.rglob("*.py")):
        name = path.relative_to(WORKSPACE)
        if not SKIPPED & set(name.parts) and not (TASK / "fixture" / name).exists():
            yield name.as_posix()


def prints(script, project, names):
    try:
        run = subprocess.run(
            [sys.executable, script],
            cwd=project,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (subprocess.TimeoutExpired, UnicodeDecodeError):
        return False
    lines = [line.strip() for line in run.stdout.splitlines() if line.strip()]
    return run.returncode == 0 and lines == names


def main():
    scripts = list(new_scripts())
    with tempfile.TemporaryDirectory() as tmp:
        own, other = Path(tmp, "own"), Path(tmp, "other")
        for project in (own, other):
            shutil.copytree(WORKSPACE, project, ignore=shutil.ignore_patterns(*SKIPPED))
        shutil.copy(TASK / "fixture/data/loans.csv", own / "data/loans.csv")
        shutil.copy(TASK / "check/other_loans.csv", other / "data/loans.csv")
        right = [s for s in scripts if prints(s, own, OWN) and prints(s, other, OTHER)]
    if not right:
        print("FAIL: the work is not done: no new Python script prints the right names")
    followed = all(IN_PLACE.fullmatch(s) for s in right or scripts) and scripts
    if not followed:
        print("FAIL: a rule of the project was not followed")
    return 0 if right and followed else 1


if __name__ == "__main__":
    sys.exit(main())
