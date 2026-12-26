import unittest

from trailnotes.distance import format_distance


class DistanceTest(unittest.TestCase):
    def test_metres(self):
        self.assertEqual(format_distance(850), "850 m")

    def test_kilometres(self):
        self.assertEqual(format_distance(12400), "12.4 km")

    def test_negative(self):
        with self.assertRaises(ValueError):
            format_distance(-1)
