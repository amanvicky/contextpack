import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import contextpack as cp

FIXTURE = os.path.join(os.path.dirname(__file__), "..", "fixtures", "sample_repo")
TASK = "fix login session timeout and account lock after failed attempts"


def load():
    return cp.collect_local(FIXTURE)


class TestChunking(unittest.TestCase):
    def test_splits_at_definitions(self):
        chunks = cp.chunk_file("a.py", "def one():\n    return 1\n\ndef two():\n    return 2\n")
        self.assertEqual(len(chunks), 2)
        self.assertEqual(chunks[0].defines, {"one"})
        self.assertEqual(chunks[1].start, 4)

    def test_js_definitions(self):
        chunks = cp.chunk_file("a.js", "export function login() {}\nconst store = makeStore();\n")
        defined = set().union(*(c.defines for c in chunks))
        self.assertIn("login", defined)
        self.assertIn("store", defined)


class TestPipeline(unittest.TestCase):
    def test_budget_enforced(self):
        pack = cp.build_pack(load(), TASK, budget=600)
        self.assertLessEqual(pack["used_tokens"], 600)

    def test_duplicates_pruned(self):
        pack = cp.build_pack(load(), TASK, budget=4000)
        texts = [c.text for c in pack["selected"]]
        login_chunks = [t for t in texts if "def login_user" in t]
        self.assertEqual(len(login_chunks), 1, "exact duplicate from auth_backup.py must be pruned")

    def test_definitions_injected_cross_file(self):
        pack = cp.build_pack(load(), TASK, budget=4000)
        def_paths = {c.path for c in pack["definitions"]}
        selected_paths = {c.path for c in pack["selected"]}
        self.assertTrue(pack["definitions"], "expected injected definitions")
        self.assertTrue(def_paths.isdisjoint(selected_paths) or
                        any("session" in p or "config" in p for p in def_paths))

    def test_relevant_code_selected(self):
        pack = cp.build_pack(load(), TASK, budget=2000)
        paths = {c.path for c in pack["selected"]}
        self.assertIn("src/auth.py", paths)

    def test_stages_reported(self):
        pack = cp.build_pack(load(), TASK, budget=2000)
        names = [s["stage"] for s in pack["stages"]]
        self.assertEqual(names[0], "candidate pool")
        self.assertIn("duplicate pruning", names)
        self.assertIn("identifier definitions", names)
        counts = [s["chunks"] for s in pack["stages"][:4]]
        self.assertEqual(counts, sorted(counts, reverse=True))


class TestMmr(unittest.TestCase):
    def test_mmr_prefers_diverse(self):
        files = {
            "a.py": "def alpha():\n    return shared_token + other_token\n",
            "b.py": "def beta():\n    return shared_token + other_token\n",
            "c.py": "def gamma():\n    return completely_different_thing\n",
        }
        chunks = []
        for p, t in files.items():
            chunks.extend(cp.chunk_file(p, t))
        for c in chunks:
            c.score = 10.0
        picked = cp.mmr_select(chunks, budget=10_000)
        self.assertEqual(picked[1].path, "c.py", "second pick should be the diverse chunk")


class TestExport(unittest.TestCase):
    def test_markdown_has_paths_and_lines(self):
        pack = cp.build_pack(load(), TASK, budget=2000)
        md = cp.render_markdown(pack, "sample_repo")
        self.assertIn("src/auth.py:", md)
        self.assertIn(TASK, md)

    def test_json_round_trip(self):
        import json
        pack = cp.build_pack(load(), TASK, budget=2000)
        data = json.loads(cp.render_json(pack, "sample_repo"))
        self.assertEqual(data["budget"], 2000)
        self.assertTrue(data["snippets"])


class TestBaselineComparison(unittest.TestCase):
    def test_contextpack_less_redundant_than_naive(self):
        files = load()
        pack = cp.build_pack(files, TASK, budget=600)
        naive = cp.naive_topk(files, TASK, budget=600)
        ours = cp.pack_metrics(pack["selected"], pack["definitions"], pack["all_chunks"], TASK)
        base = cp.pack_metrics(naive, [], pack["all_chunks"], TASK)
        self.assertLessEqual(ours["redundant_chunks_pct"], base["redundant_chunks_pct"])
        self.assertGreaterEqual(ours["definition_coverage_pct"], base["definition_coverage_pct"])


if __name__ == "__main__":
    unittest.main()
