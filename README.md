# ContextPack

Paste a GitHub repo and your task, get the densest context pack for your coding
agent inside your token budget.

**Live demo:** https://amanvicky.github.io/contextpack/

![ContextPack](docs/screenshot.png)

## Why

The usual way to feed a repo to Claude/Codex/Cursor is retrieval: score chunks,
take top-k until the budget fills. That fills the window with near-duplicate
code — the backup file, the legacy copy, three tests saying the same thing —
and the cross-file definition your code actually calls never makes the cut.

SaraCoder ([Chen et al., arXiv:2508.10068](https://arxiv.org/abs/2508.10068),
"Enhancing Knowledge Density via Hierarchical Context Pruning for
Retrieval-Augmented Repository-Level Code Completion", submitted 13 Aug 2025)
treats context construction as a budget problem: prune the candidate pool in
stages, then spend the freed tokens on only the necessary cross-file
dependency definitions. On CrossCodeEval and RepoEval-Updated the paper
reports beating strong RAG baselines without using more tokens.

ContextPack is a clean-room implementation of those ideas as a tool you can
run on any public repo in the browser, or on a local folder from the terminal.

## What it does

- Fetches a public GitHub repo (tree + files, caps on count/size, skips
  lockfiles, vendor, binaries) or uses the built-in offline sample.
- Chunks files at function/class boundaries, extracts identifiers and
  definitions per chunk.
- Runs the pruning funnel, visibly: candidate pool → semantic alignment →
  duplicate pruning → structural pruning → diversity rerank (MMR) →
  identifier definitions.
- Shows naive top-k vs ContextPack at the same budget: tokens, unique
  identifiers, definition coverage, redundant chunks.
- Dependency map of the files in the pack and which definitions they use.
- Exports Markdown, JSON, or plain text with `path:start-end` headers, ready
  to paste into Claude, Codex or Cursor. Shareable link encodes repo, task
  and budget.

## Paper stage → implementation

| SaraCoder stage | Here |
|---|---|
| Semantic alignment (trained distillation) | BM25-style term scoring + identifier overlap + path hints. Lexical only — no trained model. This is the main simplification. |
| Exact-duplicate pruning | Content hash, then near-duplicates via 5-word shingle Jaccard ≥ 0.8 |
| Structural-similarity graph pruning | Drop a chunk whose identifier set is ≥85% contained in a higher-scored chunk from another file |
| Diversity-aware reranking | MMR (λ = 0.7) under the snippet budget |
| External-Aware Identifier Disambiguator | Cross-file definitions referenced by selected chunks, ranked by references per token, inside a reserved budget share (default 25%, adjustable) |

## CLI

Zero dependencies, Python 3.9+:

```bash
python3 contextpack.py ./my-repo --task "fix the login session timeout" --budget 8000
python3 contextpack.py --github owner/repo --task "add rate limiting" --format json --out pack.json
python3 contextpack.py ./my-repo --task "..." --target src/auth.py --no-tests
```

## Benchmark (synthetic, read the label)

`bench.py` runs both methods on the bundled fixture repo
(`fixtures/sample_repo`, 12 hand-made files with one exact duplicate file and
cross-file definitions on purpose). It checks the mechanics, nothing more —
these are not the paper's benchmark numbers.

Task: "fix login session timeout and account lock after failed attempts"

| budget | method | tokens | chunks | unique ids | def coverage | redundant |
|---|---|---|---|---|---|---|
| 300 | naive top-k | 297 | 6 | 62 | 33.3% | 0.0% |
| 300 | contextpack | 298 | 6 | 58 | 66.7% | 0.0% |
| 600 | naive top-k | 600 | 8 | 63 | 33.3% | 25.0% |
| 600 | contextpack | 522 | 10 | 75 | 55.6% | 0.0% |
| 900 | naive top-k | 900 | 15 | 99 | 77.8% | 13.3% |
| 900 | contextpack | 665 | 11 | 87 | 77.8% | 0.0% |

Same story on the second fixture task (discount/tax/checkout): at 600 tokens,
definition coverage 83.3% vs 53.8% naive, redundancy 0% vs 6.7%. Run
`python3 bench.py` for the full table.

## Limitations

- Relevance is lexical. If your task wording shares no words or identifiers
  with the code, scoring will miss things a trained model would catch.
- Token counts are a chars/4 estimate, not a real tokenizer.
- Web app uses the unauthenticated GitHub API: 60 requests/hour, public
  repos only, first 120 candidate files. The CLI on a local clone has none
  of those limits.
- Chunking is definition-boundary heuristics, not a real parser. It handles
  common Python/JS/TS/Go/Rust/Java shapes; exotic code falls back to line
  windows.
- Definition injection is name-based. Same-named definitions in different
  modules can be picked wrong; the pack shows reasons so you can spot it.

## Tests

```bash
python3 -m unittest discover -s tests -v   # 11 tests
node --check app.js
```

## Licence

MIT. Paper ideas belong to their authors; no paper code was used.

## Source paper

[SaraCoder: Enhancing Knowledge Density via Hierarchical Context Pruning for Retrieval-Augmented Repository-Level Code Completion](https://arxiv.org/abs/2508.10068) — Xiaohan Chen, Xiang Chen, Yu Tian, Piji Li, Sheng-Jun Huang, Songcan Chen, arXiv:2508.10068. See [PAPER.md](PAPER.md). Clean-room build; simplifications stated above.
