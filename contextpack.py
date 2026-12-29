#!/usr/bin/env python3
"""ContextPack: densest context pack for a coding agent, within a token budget.

Clean-room implementation of the ideas in SaraCoder (Chen et al.,
arXiv:2508.10068): hierarchical pruning of an over-complete candidate pool,
then spend the freed tokens on cross-file dependency definitions.

Simplification vs the paper: SaraCoder trains a distillation model for
semantic alignment. Here relevance uses lexical signals only (BM25-style term
scoring, identifier overlap, path hints). No model, no API keys.

Usage:
    python3 contextpack.py ./my-repo --task "fix the login timeout" --budget 8000
    python3 contextpack.py --github owner/repo --task "..." --format json
"""
import argparse
import hashlib
import json
import math
import os
import re
import sys
import urllib.request
from collections import Counter, defaultdict

SKIP_DIRS = {".git", "node_modules", "vendor", "dist", "build", "__pycache__",
             ".venv", "venv", "target", ".next", "coverage"}
SKIP_FILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock",
              "poetry.lock", "composer.lock", "go.sum"}
CODE_EXT = {".py", ".js", ".jsx", ".ts", ".tsx", ".go", ".rs", ".java", ".c",
            ".h", ".cpp", ".hpp", ".cs", ".rb", ".php", ".swift", ".kt",
            ".scala", ".sh", ".sql", ".vue", ".svelte"}
DOC_EXT = {".md", ".rst", ".txt"}
MAX_FILE_BYTES = 200_000
IDENT_RE = re.compile(r"\b[A-Za-z_][A-Za-z0-9_]{2,}\b")
DEF_PATTERNS = [
    re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*class\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*="),
    re.compile(r"^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_]\w*)"),
    re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)"),
    re.compile(r"^\s*(?:pub\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_]\w*)"),
    re.compile(r"^([A-Z][A-Z0-9_]{2,})\s*="),
]
KEYWORDS = set("""the and for with this that from return import class def function
const let var if else elif while try except finally raise new await async export
default public private static void int string bool true false null none self
print len range type list dict set str""".split())


def est_tokens(text):
    return max(1, math.ceil(len(text) / 4))


def identifiers(text):
    return {w for w in IDENT_RE.findall(text) if w.lower() not in KEYWORDS}


def defined_names(text):
    names = set()
    for line in text.splitlines():
        for pat in DEF_PATTERNS:
            m = pat.match(line)
            if m:
                names.add(m.group(1))
    return names


def split_camel(word):
    return [p.lower() for p in re.findall(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+", word)]


def terms(text):
    out = []
    for w in re.findall(r"[A-Za-z][A-Za-z0-9_]*", text):
        out.append(w.lower())
        out.extend(split_camel(w))
        out.extend(p for p in w.lower().split("_") if p)
    return [t for t in out if len(t) > 2 and t not in KEYWORDS]


class Chunk:
    _seq = 0

    def __init__(self, path, start, end, text):
        Chunk._seq += 1
        self.id = Chunk._seq
        self.path, self.start, self.end, self.text = path, start, end, text
        self.tokens = est_tokens(text)
        self.idents = identifiers(text)
        self.defines = defined_names(text)
        self.score = 0.0
        self.reasons = []

    def ref(self):
        return f"{self.path}:{self.start}-{self.end}"


def chunk_file(path, text, max_lines=60):
    """Split a file at definition boundaries; fall back to line windows."""
    lines = text.splitlines()
    starts = [i for i, ln in enumerate(lines)
              if any(p.match(ln) for p in DEF_PATTERNS) and not ln[:1].isspace()]
    if not starts or starts[0] > 5:
        starts = [0] + [s for s in starts if s > 0]
    bounds = starts + [len(lines)]
    chunks = []
    for a, b in zip(bounds, bounds[1:]):
        for s in range(a, b, max_lines):
            e = min(b, s + max_lines)
            body = "\n".join(lines[s:e]).strip("\n")
            if body.strip():
                chunks.append(Chunk(path, s + 1, e, body))
    return chunks


def is_test_path(path):
    p = path.lower()
    return ("test" in p or "spec" in p or "__tests__" in p)


def collect_local(root, include_tests=True, include_docs=True, max_files=400):
    files = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in sorted(filenames):
            if name in SKIP_FILES:
                continue
            ext = os.path.splitext(name)[1].lower()
            if ext not in CODE_EXT and ext not in DOC_EXT:
                continue
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root)
            if not include_tests and is_test_path(rel):
                continue
            if not include_docs and ext in DOC_EXT:
                continue
            try:
                if os.path.getsize(full) > MAX_FILE_BYTES:
                    continue
                with open(full, encoding="utf-8", errors="strict") as fh:
                    files[rel] = fh.read()
            except (OSError, UnicodeDecodeError):
                continue
            if len(files) >= max_files:
                return files
    return files


def collect_github(repo, include_tests=True, include_docs=True, max_files=120):
    """Unauthenticated GitHub REST. Raises RuntimeError with a plain message."""
    def get(url):
        req = urllib.request.Request(url, headers={"User-Agent": "contextpack",
                                                    "Accept": "application/vnd.github+json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                raise RuntimeError("GitHub rate limit hit (unauthenticated: 60 req/hour). "
                                   "Wait a bit, or run the CLI on a local clone.")
            if e.code == 404:
                raise RuntimeError(f"Repo not found or private: {repo}")
            raise RuntimeError(f"GitHub API error {e.code} for {url}")

    meta = get(f"https://api.github.com/repos/{repo}")
    branch = meta.get("default_branch", "main")
    tree = get(f"https://api.github.com/repos/{repo}/git/trees/{branch}?recursive=1")
    entries = []
    for e in tree.get("tree", []):
        if e.get("type") != "blob":
            continue
        path = e["path"]
        parts = path.split("/")
        if any(p in SKIP_DIRS for p in parts) or parts[-1] in SKIP_FILES:
            continue
        ext = os.path.splitext(path)[1].lower()
        if ext not in CODE_EXT and ext not in DOC_EXT:
            continue
        if e.get("size", 0) > MAX_FILE_BYTES:
            continue
        if not include_tests and is_test_path(path):
            continue
        if not include_docs and ext in DOC_EXT:
            continue
        entries.append(path)
    files = {}
    for path in entries[:max_files]:
        url = f"https://raw.githubusercontent.com/{repo}/{branch}/{path}"
        req = urllib.request.Request(url, headers={"User-Agent": "contextpack"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                files[path] = r.read().decode("utf-8", errors="strict")
        except Exception:
            continue
    return files


def score_chunks(chunks, task, target_file=""):
    """Stage 1 of the paper, lexical version: semantic alignment to the task."""
    task_terms = Counter(terms(task))
    task_idents = identifiers(task)
    df = Counter()
    chunk_terms = []
    for c in chunks:
        ct = Counter(terms(c.text))
        chunk_terms.append(ct)
        for t in ct:
            df[t] += 1
    n = max(1, len(chunks))
    avg_len = sum(sum(ct.values()) for ct in chunk_terms) / n or 1
    for c, ct in zip(chunks, chunk_terms):
        score, hits = 0.0, []
        dl = sum(ct.values()) or 1
        for t, qf in task_terms.items():
            if t in ct:
                idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
                tf = ct[t] * 2.2 / (ct[t] + 1.2 * (0.25 + 0.75 * dl / avg_len))
                score += idf * tf * min(qf, 2)
                hits.append(t)
        overlap = c.idents & task_idents
        if overlap:
            score += 2.0 * len(overlap)
            hits.extend(sorted(overlap))
        path_terms = set(terms(c.path))
        path_hits = path_terms & set(task_terms)
        if path_hits:
            score += 1.5 * len(path_hits)
            hits.extend(sorted(path_hits))
        if target_file and c.path == target_file:
            score += 5.0
            hits.append("target file")
        if c.defines & task_idents:
            score += 3.0
            hits.append("defines " + ", ".join(sorted(c.defines & task_idents)))
        c.score = round(score, 3)
        c.reasons = sorted(set(hits))[:6]
    return chunks


def shingles(text, k=5):
    words = re.findall(r"\w+", text.lower())
    if len(words) < k:
        return {" ".join(words)} if words else set()
    return {" ".join(words[i:i + k]) for i in range(len(words) - k + 1)}


def jaccard(a, b):
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def prune_duplicates(chunks, threshold=0.8):
    """Stage 2: exact then near-duplicate pruning, keep the higher score."""
    ordered = sorted(chunks, key=lambda c: -c.score)
    seen_hash, kept, kept_shingles = set(), [], []
    for c in ordered:
        h = hashlib.sha1(re.sub(r"\s+", " ", c.text).strip().encode()).hexdigest()
        if h in seen_hash:
            continue
        sh = shingles(c.text)
        if any(jaccard(sh, ks) >= threshold for ks in kept_shingles):
            continue
        seen_hash.add(h)
        kept.append(c)
        kept_shingles.append(sh)
    return kept


def prune_structural(chunks, threshold=0.85):
    """Stage 3: drop chunks whose identifier set is almost contained in a
    higher-scored chunk from another file (structural similarity)."""
    ordered = sorted(chunks, key=lambda c: -c.score)
    kept = []
    for c in ordered:
        redundant = False
        for k in kept:
            if k.path == c.path or not c.idents:
                continue
            containment = len(c.idents & k.idents) / len(c.idents)
            if containment >= threshold and c.score <= k.score:
                redundant = True
                break
        if not redundant:
            kept.append(c)
    return kept


def mmr_select(chunks, budget, lam=0.7):
    """Stage 4: diversity-aware reranking under budget (MMR)."""
    if not chunks or budget <= 0:
        return []
    max_score = max(c.score for c in chunks) or 1.0
    pool = list(chunks)
    selected, used = [], 0
    while pool:
        best, best_val = None, -1e9
        for c in pool:
            if used + c.tokens > budget:
                continue
            sim = max((jaccard(c.idents, s.idents) for s in selected), default=0.0)
            val = lam * (c.score / max_score) - (1 - lam) * sim
            if val > best_val:
                best, best_val = c, val
        if best is None:
            break
        selected.append(best)
        used += best.tokens
        pool.remove(best)
    return selected


def find_definitions(selected, all_chunks, task, budget):
    """External-Aware Identifier Disambiguator: inject only the cross-file
    definitions that selected chunks (or the task) actually reference."""
    if budget <= 0:
        return []
    wanted = Counter()
    selected_ids = {c.id for c in selected}
    for c in selected:
        for name in c.idents - c.defines:
            wanted[name] += 1
    for name in identifiers(task):
        wanted[name] += 2
    by_name = defaultdict(list)
    for c in all_chunks:
        for name in c.defines:
            by_name[name].append(c)
    selected_shingles = [shingles(s.text) for s in selected]
    candidates = []
    for name, freq in wanted.most_common():
        for c in by_name.get(name, []):
            if c.id in selected_ids:
                continue
            if any(c.path == s.path for s in selected):
                continue  # same file already in context; cross-file is the point
            if any(jaccard(shingles(c.text), sh) >= 0.5 for sh in selected_shingles):
                continue  # a copy of code already selected adds no knowledge
            candidates.append((freq / max(1, c.tokens), name, c))
    candidates.sort(key=lambda x: -x[0])
    chosen, used, seen, seen_names = [], 0, set(), set()
    for _, name, c in candidates:
        if c.id in seen or name in seen_names or used + c.tokens > budget:
            continue
        seen_names.add(name)
        c.reasons = [f"defines {name} (referenced {wanted[name]}x)"]
        chosen.append(c)
        seen.add(c.id)
        used += c.tokens
    return chosen


def build_pack(files, task, budget=8000, target_file="", def_share=0.25):
    """Full pipeline. Returns dict with stages, selected, definitions, stats."""
    Chunk._seq = 0
    all_chunks = []
    for path in sorted(files):
        all_chunks.extend(chunk_file(path, files[path]))
    stages = [{"stage": "candidate pool", "chunks": len(all_chunks),
               "tokens": sum(c.tokens for c in all_chunks)}]
    scored = score_chunks(all_chunks, task, target_file)
    relevant = [c for c in scored if c.score > 0] or sorted(
        scored, key=lambda c: -c.tokens)[:20]
    stages.append({"stage": "semantic alignment", "chunks": len(relevant),
                   "tokens": sum(c.tokens for c in relevant)})
    deduped = prune_duplicates(relevant)
    stages.append({"stage": "duplicate pruning", "chunks": len(deduped),
                   "tokens": sum(c.tokens for c in deduped)})
    structural = prune_structural(deduped)
    stages.append({"stage": "structural pruning", "chunks": len(structural),
                   "tokens": sum(c.tokens for c in structural)})
    def_budget = int(budget * def_share)
    selected = mmr_select(structural, budget - def_budget)
    stages.append({"stage": "diversity rerank (MMR)", "chunks": len(selected),
                   "tokens": sum(c.tokens for c in selected)})
    leftover = budget - sum(c.tokens for c in selected)
    definitions = find_definitions(selected, all_chunks, task, leftover)
    stages.append({"stage": "identifier definitions", "chunks": len(definitions),
                   "tokens": sum(c.tokens for c in definitions)})
    # If definitions did not use their share, backfill with more snippets.
    used = sum(c.tokens for c in selected) + sum(c.tokens for c in definitions)
    if used < budget:
        chosen_ids = {c.id for c in selected} | {c.id for c in definitions}
        rest = [c for c in deduped if c.id not in chosen_ids]
        extra = mmr_select(rest, budget - used)
        selected = selected + extra
        used += sum(c.tokens for c in extra)
    return {"task": task, "budget": budget, "stages": stages,
            "selected": selected, "definitions": definitions,
            "all_chunks": all_chunks, "used_tokens": used}


def naive_topk(files, task, budget=8000, target_file=""):
    """Baseline: score everything, take top-k until budget fills. No pruning,
    no definitions. This is what plain RAG retrieval does."""
    Chunk._seq = 0
    chunks = []
    for path in sorted(files):
        chunks.extend(chunk_file(path, files[path]))
    scored = score_chunks(chunks, task, target_file)
    selected, used = [], 0
    for c in sorted(scored, key=lambda c: -c.score):
        if used + c.tokens <= budget:
            selected.append(c)
            used += c.tokens
    return selected


def pack_metrics(selected, definitions, all_chunks, task):
    chosen = selected + definitions
    idents = set()
    for c in chosen:
        idents |= c.idents
    defined_here = set()
    for c in chosen:
        defined_here |= c.defines
    definable = set()
    for c in all_chunks:
        definable |= c.defines
    referenced = set()
    for c in selected:
        referenced |= (c.idents - c.defines)
    referenced &= definable  # locals/builtins can never be "covered"
    covered = referenced & defined_here
    shingle_sets = [shingles(c.text) for c in chosen]
    redundant = 0
    for i, sh in enumerate(shingle_sets):
        if any(jaccard(sh, shingle_sets[j]) >= 0.5 for j in range(i)):
            redundant += 1
    return {
        "chunks": len(chosen),
        "tokens": sum(c.tokens for c in chosen),
        "unique_identifiers": len(idents),
        "definition_coverage_pct": round(100 * len(covered) / len(referenced), 1) if referenced else 100.0,
        "redundant_chunks_pct": round(100 * redundant / len(chosen), 1) if chosen else 0.0,
    }


def render_markdown(pack, repo_label=""):
    lines = [f"# Context pack: {pack['task']}", ""]
    if repo_label:
        lines += [f"Repo: {repo_label}  ", f"Budget: {pack['budget']} tokens, "
                  f"used ~{pack['used_tokens']} (chars/4 estimate)", ""]
    if pack["definitions"]:
        lines += ["## Cross-file definitions", ""]
        for c in pack["definitions"]:
            lines += [f"### {c.ref()}", "```", c.text, "```", ""]
    lines += ["## Relevant code", ""]
    for c in pack["selected"]:
        why = f"  ({'; '.join(c.reasons)})" if c.reasons else ""
        lines += [f"### {c.ref()}{why}", "```", c.text, "```", ""]
    return "\n".join(lines)


def render_json(pack, repo_label=""):
    def dump(c, kind):
        return {"kind": kind, "path": c.path, "start_line": c.start,
                "end_line": c.end, "tokens_est": c.tokens,
                "score": c.score, "reasons": c.reasons,
                "defines": sorted(c.defines), "text": c.text}
    return json.dumps({
        "task": pack["task"], "repo": repo_label, "budget": pack["budget"],
        "used_tokens_est": pack["used_tokens"], "stages": pack["stages"],
        "definitions": [dump(c, "definition") for c in pack["definitions"]],
        "snippets": [dump(c, "snippet") for c in pack["selected"]],
    }, indent=2)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build the densest context pack for a coding agent.")
    ap.add_argument("path", nargs="?", help="local repo folder")
    ap.add_argument("--github", help="owner/repo to fetch via GitHub API")
    ap.add_argument("--task", required=True, help="what you are trying to do")
    ap.add_argument("--budget", type=int, default=8000)
    ap.add_argument("--target", default="", help="file you are editing")
    ap.add_argument("--format", choices=["md", "json"], default="md")
    ap.add_argument("--no-tests", action="store_true")
    ap.add_argument("--no-docs", action="store_true")
    ap.add_argument("--out", help="write to file instead of stdout")
    args = ap.parse_args(argv)
    if bool(args.path) == bool(args.github):
        ap.error("give exactly one of: local path, --github owner/repo")
    try:
        if args.github:
            files = collect_github(args.github, not args.no_tests, not args.no_docs)
            label = args.github
        else:
            files = collect_local(args.path, not args.no_tests, not args.no_docs)
            label = args.path
    except RuntimeError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    if not files:
        print("error: no readable code files found", file=sys.stderr)
        return 2
    pack = build_pack(files, args.task, args.budget, args.target)
    out = render_json(pack, label) if args.format == "json" else render_markdown(pack, label)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(out)
        print(f"wrote {args.out}: {len(pack['selected'])} snippets + "
              f"{len(pack['definitions'])} definitions, ~{pack['used_tokens']}/{args.budget} tokens",
              file=sys.stderr)
    else:
        print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
