"""Hidden tests for trailnotes/pace.py."""
import unittest

from trailnotes.pace import format_pace


class PaceTest(unittest.TestCase):
    def test_the_examples(self):
        self.assertEqual(format_pace(307), "5:07")
        self.assertEqual(format_pace(3725), "62:05")

    def test_other_paces(self):
        for seconds, text in [
            (0, "0:00"),
            (9, "0:09"),
            (59, "0:59"),
            (60, "1:00"),
            (61, "1:01"),
            (330, "5:30"),
            (600, "10:00"),
            (3599, "59:59"),
            (3600, "60:00"),
            (7384, "123:04"),
        ]:
            with self.subTest(seconds=seconds):
                self.assertEqual(format_pace(seconds), text)

    def test_negative(self):
        for seconds in (-1, -60, -307):
            with self.subTest(seconds=seconds), self.assertRaises(ValueError):
                format_pace(seconds)


if __name__ == "__main__":
    unittest.main()
