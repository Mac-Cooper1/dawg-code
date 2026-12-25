# Alternative: string padding, type hints, exported from the package, with a test.
cat > trailnotes/pace.py <<'PY'
def format_pace(seconds: int) -> str:
    if seconds < 0:
        raise ValueError(f"seconds must not be negative: {seconds}")
    return str(seconds // 60) + ":" + str(seconds % 60).zfill(2)
PY
echo 'from .pace import format_pace' >> trailnotes/__init__.py
cat > tests/test_pace.py <<'PY'
import unittest

from trailnotes import format_pace


class PaceTest(unittest.TestCase):
    def test_pace(self):
        self.assertEqual(format_pace(307), "5:07")
PY
