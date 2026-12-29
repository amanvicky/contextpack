#!/usr/bin/env python3
"""Synthetic benchmark on the bundled fixture repo.

Compares naive top-k retrieval (score everything, fill the budget) against
ContextPack's pruning + definition injection at the same budget. The fixture
is small and hand-made, with one exact duplicate file and cross-file
definitions on purpose. These numbers say nothing about SaraCoder's results
on CrossCodeEval / RepoEval-Updated; they only check the mechanics work.
"""
import os
import contextpack as cp

FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "sample_repo")
TASKS = [
    "fix login session timeout and account lock after failed attempts",
    "apply discount code and tax in cart total at checkout",
]
BUDGETS = [300, 600, 900]


def main():
    files = cp.collect_local(FIXTURE)
    print(f"fixture: {len(files)} files (synthetic, hand-made)")
    for task in TASKS:
        print(f"\ntask: {task}")
        print(f"{'budget':>7} {'method':<14} {'tokens':>7} {'chunks':>7} "
              f"{'unique ids':>11} {'def cover':>10} {'redundant':>10}")
        for budget in BUDGETS:
            pack = cp.build_pack(files, task, budget=budget)
            naive = cp.naive_topk(files, task, budget=budget)
            ours = cp.pack_metrics(pack["selected"], pack["definitions"],
                                   pack["all_chunks"], task)
            base = cp.pack_metrics(naive, [], pack["all_chunks"], task)
            for name, m in (("naive top-k", base), ("contextpack", ours)):
                print(f"{budget:>7} {name:<14} {m['tokens']:>7} {m['chunks']:>7} "
                      f"{m['unique_identifiers']:>11} "
                      f"{m['definition_coverage_pct']:>9}% {m['redundant_chunks_pct']:>9}%")


if __name__ == "__main__":
    main()
