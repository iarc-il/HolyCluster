import os
import unittest
from unittest.mock import patch

from pydantic import ValidationError

from shared.settings import FeedSettings


class FeedSettingsTests(unittest.TestCase):
    def load(self, value):
        with patch.dict(os.environ, {"DISABLED_FEEDS": value}):
            return FeedSettings(_env_file=None).disabled_feeds

    def test_names_are_split_and_normalized(self):
        self.assertEqual(self.load(""), frozenset())
        self.assertEqual(self.load(" DXHeat, pota ,"), {"dxheat", "pota"})

    def test_unknown_name_stops_startup(self):
        # A typo must not leave a feed running that the operator believes is stopped.
        with self.assertRaises(ValidationError):
            self.load("dxheat,dxwach")
