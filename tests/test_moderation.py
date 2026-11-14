"""tools/moderation.py: the shared parity cases, the word-list parser and the real lists."""

import json
import os
import re
import unittest

from helpers import ROOT

import moderation
from files import WORKER_PATH
from moderation import WordFilter, WordListError, read_word_lists, tokens

CASES_PATH = os.path.join(ROOT, "tests", "moderation-cases.json")
with open(CASES_PATH, "r", encoding="utf-8") as _f:
    CASES = json.load(_f)
NOTES = CASES["notes"]


def worker_text() -> str:
    with open(WORKER_PATH, "r", encoding="utf-8") as f:
        return f.read()


class ParityCaseTests(unittest.TestCase):
    """tests/moderation-cases.json, which tests/worker/moderation.test.js runs against the worker."""

    def setUp(self):
        self.words = WordFilter(**CASES["lists"])

    def test_tokens(self):
        for c in CASES["tokens"]:
            self.assertEqual(tokens(c["text"]), c["tokens"], repr(c["text"]))

    def test_matching(self):
        for c in CASES["match"]:
            toks = tokens(c["text"], self.words.allowed)
            got = {k: getattr(self.words, k).find(toks) for k in ("blocked", "flagged", "commercial")}
            self.assertEqual(got, {k: c[k] for k in got}, c["text"])

    def test_hidden_characters(self):
        for c in CASES["hidden"]:
            self.assertEqual(moderation.has_hidden_chars(c["text"]), c["hidden"], repr(c["text"]))

    def test_contact_and_link_notes(self):
        for c in CASES["contact"]:
            self.assertEqual(moderation.contact_note(c["text"]), c["note"] and NOTES[c["note"]], c["text"])
        for c in CASES["links"]:
            self.assertEqual(moderation.link_note(c["url"]), c["note"] and NOTES[c["note"]], c["url"])

    def test_note_texts_match_the_module(self):
        self.assertEqual(NOTES, {"email": moderation.NOTE_EMAIL, "phone": moderation.NOTE_PHONE,
                                 "ip": moderation.NOTE_IP_HOST, "punycode": moderation.NOTE_PUNYCODE,
                                 "shortener": moderation.NOTE_SHORTENER})


class MatcherTests(unittest.TestCase):
    def test_collapse_and_edges(self):
        self.assertEqual(moderation.collapse("aabbbcda"), "abcda")
        self.assertEqual(moderation.collapse(""), "")
        m = moderation.Matcher(["", "  ", "kiwi bird"])
        self.assertIsNone(m.find(["kiwi"]))
        self.assertIsNone(m.find([]))
        self.assertEqual(m.find(["kiwi", "bird"]), "kiwi bird")
        self.assertIsNone(moderation.Matcher(["A Pple"]).find(["apple"]))

    def test_suffixes_are_compared_after_collapsing(self):
        m = moderation.Matcher(["kis"])  # "kiss" in normal form
        for word in ("kiss", "kisses", "kissed", "kisser", "kissers", "kissing", "KISSSS"):
            self.assertEqual(m.find(tokens(word)), "kis", word)
        for word in ("kismet", "skis", "kissable"):
            self.assertIsNone(m.find(tokens(word)), word)


class WordListParserTests(unittest.TestCase):
    BLOCK = ('/* MODERATION:BEGIN */\nexport const BLOCKED_TERMS = ["a b", "c"];\n'
             'export const FLAGGED_TERMS = [\n  "d"\n];\nconst COMMERCIAL_TERMS = ["e"];\n'
             'export const ALLOWED_SPELLINGS = ["f"];\n/* MODERATION:END */\n')

    def test_parses_the_four_arrays(self):
        self.assertEqual(read_word_lists("x\n" + self.BLOCK + "y"),
                         {"blocked": ["a b", "c"], "flagged": ["d"], "commercial": ["e"], "allowed": ["f"]})

    def test_fails_loudly(self):
        bad = {
            "no markers": self.BLOCK.replace("/* MODERATION:BEGIN */", ""),
            "two blocks": self.BLOCK + self.BLOCK,
            "end before begin": "/* MODERATION:END */\n/* MODERATION:BEGIN */\n",
            "a list missing": self.BLOCK.replace('const COMMERCIAL_TERMS = ["e"];', ""),
            "not JSON": self.BLOCK.replace('["e"]', "['e']"),
            "trailing comma": self.BLOCK.replace('["e"]', '["e",]'),
            "empty list": self.BLOCK.replace('["e"]', "[]"),
            "not strings": self.BLOCK.replace('["e"]', "[1]"),
            "empty string": self.BLOCK.replace('["e"]', '[""]'),
            "list outside the block": self.BLOCK.replace('export const ALLOWED_SPELLINGS = ["f"];\n/* MODERATION:END */',
                                                         '/* MODERATION:END */\nexport const ALLOWED_SPELLINGS = ["f"];'),
        }
        for name, text in bad.items():
            with self.assertRaises(WordListError, msg=name):
                read_word_lists(text)

    def test_from_worker_reads_the_real_file(self):
        words = WordFilter.from_worker(WORKER_PATH)
        self.assertIsNotNone(words.blocked.single)


class RealListTests(unittest.TestCase):
    """The lists as production uses them, parsed out of site/_worker.js."""

    @classmethod
    def setUpClass(cls):
        cls.text = worker_text()
        cls.lists = read_word_lists(cls.text)
        cls.words = WordFilter(**cls.lists)

    def test_round_trip_nothing_else_in_the_block(self):
        # Re-serialising the parsed lists gives back the whole block (whitespace aside), so the
        # Python copy reads exactly the literals the worker evaluates and nothing is skipped.
        block = self.text.split("/* MODERATION:BEGIN */", 1)[1].split("/* MODERATION:END */", 1)[0]
        rebuilt = "".join(f"export const {name} = {json.dumps(self.lists[key])};"
                          for key, name in moderation.LIST_NAMES)
        squash = lambda s: re.sub(r"\s+", "", s)  # noqa: E731
        self.assertEqual(squash(block), squash(rebuilt))
        self.assertEqual(sum(len(v) for v in self.lists.values()), len(re.findall(r'"[^"]*"', block)))

    def test_shape(self):
        for key, terms in self.lists.items():
            self.assertTrue(terms, key)
            self.assertEqual(len(set(terms)), len(terms), f"{key} has duplicates")
            for t in terms:
                self.assertEqual(t, t.lower(), t)
                if key != "allowed":  # allowed spellings are compared before collapsing
                    self.assertEqual(" ".join(tokens(t)), t, f"{key}: {t!r} is not in normal form")
        self.assertTrue(40 <= len(self.lists["commercial"]) <= 60)
        self.assertFalse(set(self.lists["blocked"]) & set(self.lists["flagged"]), "a term is in one tier only")

    def test_allowed_spellings_are_plain_words_that_would_otherwise_match(self):
        for word in self.lists["allowed"]:
            self.assertEqual(tokens(word, self.words.allowed), [""], word)
            toks = tokens(word)
            self.assertTrue(self.words.blocked.find(toks) or self.words.flagged.find(toks), f"{word} needs no exception")

    def test_ordinary_titles_and_descriptions_raise_nothing(self):
        self.assertGreaterEqual(len(CASES["innocent"]), 30)
        for text in CASES["innocent"]:
            toks = tokens(text, self.words.allowed)
            for tier in ("blocked", "flagged", "commercial"):
                self.assertIsNone(getattr(self.words, tier).find(toks), f"{tier}: {text}")


if __name__ == "__main__":
    unittest.main()
