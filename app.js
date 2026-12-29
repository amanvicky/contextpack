"use strict";
/* ContextPack web app. Same pipeline as contextpack.py:
   semantic alignment -> duplicate pruning -> structural pruning ->
   MMR diversity rerank -> identifier definition injection.
   Clean-room implementation of SaraCoder ideas (arXiv:2508.10068);
   lexical relevance instead of the paper's trained distillation model. */

const $ = (id) => document.getElementById(id);
const CODE_EXT = [".py",".js",".jsx",".ts",".tsx",".go",".rs",".java",".c",".h",".cpp",".hpp",".cs",".rb",".php",".swift",".kt",".scala",".sh",".sql",".vue",".svelte"];
const DOC_EXT = [".md",".rst",".txt"];
const SKIP_DIRS = new Set([".git","node_modules","vendor","dist","build","__pycache__",".venv","venv","target",".next","coverage"]);
const SKIP_FILES = new Set(["package-lock.json","yarn.lock","pnpm-lock.yaml","Cargo.lock","poetry.lock","composer.lock","go.sum"]);
const KEYWORDS = new Set("the and for with this that from return import class def function const let var if else elif while try except finally raise new await async export default public private static void int string bool true false null none self print len range type list dict set str".split(" "));
const DEF_RES = [
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*=/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_]\w*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^\s*(?:pub\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_]\w*)/,
  /^([A-Z][A-Z0-9_]{2,})\s*=/,
];

const estTokens = (t) => Math.max(1, Math.ceil(t.length / 4));
function identifiers(text) {
  const out = new Set();
  for (const m of text.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g))
    if (!KEYWORDS.has(m[0].toLowerCase())) out.add(m[0]);
  return out;
}
function definedNames(text) {
  const out = new Set();
  for (const line of text.split("\n"))
    for (const re of DEF_RES) { const m = line.match(re); if (m) out.add(m[1]); }
  return out;
}
function terms(text) {
  const out = [];
  for (const w of text.match(/[A-Za-z][A-Za-z0-9_]*/g) || []) {
    out.push(w.toLowerCase());
    for (const p of w.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/g) || []) out.push(p.toLowerCase());
    for (const p of w.toLowerCase().split("_")) if (p) out.push(p);
  }
  return out.filter((t) => t.length > 2 && !KEYWORDS.has(t));
}
const counter = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) || 0) + 1); return m; };
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0; for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
function shingles(text, k = 5) {
  const words = text.toLowerCase().match(/\w+/g) || [];
  if (words.length < k) return new Set(words.length ? [words.join(" ")] : []);
  const out = new Set();
  for (let i = 0; i + k <= words.length; i++) out.add(words.slice(i, i + k).join(" "));
  return out;
}

let chunkSeq = 0;
function chunkFile(path, text, maxLines = 60) {
  const lines = text.split("\n");
  let starts = [];
  lines.forEach((ln, i) => {
    if (!/^\s/.test(ln) && DEF_RES.some((re) => re.test(ln))) starts.push(i);
  });
  if (!starts.length || starts[0] > 5) starts = [0, ...starts.filter((s) => s > 0)];
  const bounds = [...starts, lines.length];
  const chunks = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    for (let s = bounds[i]; s < bounds[i + 1]; s += maxLines) {
      const e = Math.min(bounds[i + 1], s + maxLines);
      const body = lines.slice(s, e).join("\n").replace(/^\n+|\n+$/g, "");
      if (!body.trim()) continue;
      chunks.push({
        id: ++chunkSeq, path, start: s + 1, end: e, text: body,
        tokens: estTokens(body), idents: identifiers(body),
        defines: definedNames(body), score: 0, reasons: [],
      });
    }
  }
  return chunks;
}

function scoreChunks(chunks, task, targetFile) {
  const taskTerms = counter(terms(task));
  const taskIdents = identifiers(task);
  const df = new Map(); const chunkTerms = [];
  for (const c of chunks) {
    const ct = counter(terms(c.text)); chunkTerms.push(ct);
    for (const t of ct.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  const n = Math.max(1, chunks.length);
  const avgLen = chunkTerms.reduce((a, ct) => a + [...ct.values()].reduce((x, y) => x + y, 0), 0) / n || 1;
  chunks.forEach((c, i) => {
    const ct = chunkTerms[i];
    const dl = [...ct.values()].reduce((a, b) => a + b, 0) || 1;
    let score = 0; const hits = new Set();
    for (const [t, qf] of taskTerms) {
      if (!ct.has(t)) continue;
      const idf = Math.log(1 + (n - df.get(t) + 0.5) / (df.get(t) + 0.5));
      const tf = (ct.get(t) * 2.2) / (ct.get(t) + 1.2 * (0.25 + 0.75 * dl / avgLen));
      score += idf * tf * Math.min(qf, 2); hits.add(t);
    }
    const overlap = [...c.idents].filter((x) => taskIdents.has(x));
    if (overlap.length) { score += 2 * overlap.length; overlap.forEach((x) => hits.add(x)); }
    const pathHits = terms(c.path).filter((t) => taskTerms.has(t));
    if (pathHits.length) { score += 1.5 * new Set(pathHits).size; pathHits.forEach((x) => hits.add(x)); }
    if (targetFile && c.path === targetFile) { score += 5; hits.add("target file"); }
    const defHits = [...c.defines].filter((x) => taskIdents.has(x));
    if (defHits.length) { score += 3; hits.add("defines " + defHits.join(", ")); }
    c.score = Math.round(score * 1000) / 1000;
    c.reasons = [...hits].slice(0, 6);
  });
  return chunks;
}

function pruneDuplicates(chunks, threshold = 0.8) {
  const ordered = [...chunks].sort((a, b) => b.score - a.score);
  const seen = new Set(), kept = [], keptShingles = [];
  for (const c of ordered) {
    const norm = c.text.replace(/\s+/g, " ").trim();
    if (seen.has(norm)) continue;
    const sh = shingles(c.text);
    if (keptShingles.some((ks) => jaccard(sh, ks) >= threshold)) continue;
    seen.add(norm); kept.push(c); keptShingles.push(sh);
  }
  return kept;
}

function pruneStructural(chunks, threshold = 0.85) {
  const ordered = [...chunks].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const c of ordered) {
    const redundant = kept.some((k) => {
      if (k.path === c.path || !c.idents.size) return false;
      let inter = 0; for (const x of c.idents) if (k.idents.has(x)) inter++;
      return inter / c.idents.size >= threshold && c.score <= k.score;
    });
    if (!redundant) kept.push(c);
  }
  return kept;
}

function mmrSelect(chunks, budget, lam = 0.7) {
  if (!chunks.length || budget <= 0) return [];
  const maxScore = Math.max(...chunks.map((c) => c.score)) || 1;
  const pool = [...chunks], selected = [];
  let used = 0;
  while (pool.length) {
    let best = null, bestVal = -Infinity;
    for (const c of pool) {
      if (used + c.tokens > budget) continue;
      const sim = selected.length ? Math.max(...selected.map((s) => jaccard(c.idents, s.idents))) : 0;
      const val = lam * (c.score / maxScore) - (1 - lam) * sim;
      if (val > bestVal) { best = c; bestVal = val; }
    }
    if (!best) break;
    selected.push(best); used += best.tokens;
    pool.splice(pool.indexOf(best), 1);
  }
  return selected;
}

function findDefinitions(selected, allChunks, task, budget) {
  if (budget <= 0) return [];
  const wanted = new Map();
  const selectedIds = new Set(selected.map((c) => c.id));
  for (const c of selected)
    for (const name of c.idents) if (!c.defines.has(name)) wanted.set(name, (wanted.get(name) || 0) + 1);
  for (const name of identifiers(task)) wanted.set(name, (wanted.get(name) || 0) + 2);
  const byName = new Map();
  for (const c of allChunks)
    for (const name of c.defines) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(c);
    }
  const selectedShingles = selected.map((s) => shingles(s.text));
  const candidates = [];
  for (const [name, freq] of wanted) {
    for (const c of byName.get(name) || []) {
      if (selectedIds.has(c.id)) continue;
      if (selected.some((s) => s.path === c.path)) continue;
      if (selectedShingles.some((sh) => jaccard(shingles(c.text), sh) >= 0.5)) continue;
      candidates.push({ ratio: freq / Math.max(1, c.tokens), name, freq, chunk: c });
    }
  }
  candidates.sort((a, b) => b.ratio - a.ratio);
  const chosen = [], seen = new Set(), seenNames = new Set();
  let used = 0;
  for (const { name, freq, chunk: c } of candidates) {
    if (seen.has(c.id) || seenNames.has(name) || used + c.tokens > budget) continue;
    c.reasons = [`defines ${name} (referenced ${freq}x)`];
    chosen.push(c); seen.add(c.id); seenNames.add(name); used += c.tokens;
  }
  return chosen;
}

function buildPack(files, task, budget, targetFile, defShare) {
  chunkSeq = 0;
  const allChunks = [];
  for (const path of Object.keys(files).sort()) allChunks.push(...chunkFile(path, files[path]));
  const stages = [];
  const stage = (name, list) => stages.push({ stage: name, chunks: list.length, tokens: list.reduce((a, c) => a + c.tokens, 0) });
  stage("candidate pool", allChunks);
  const scored = scoreChunks(allChunks, task, targetFile);
  let relevant = scored.filter((c) => c.score > 0);
  if (!relevant.length) relevant = [...scored].sort((a, b) => b.tokens - a.tokens).slice(0, 20);
  stage("semantic alignment", relevant);
  const deduped = pruneDuplicates(relevant);
  stage("duplicate pruning", deduped);
  const structural = pruneStructural(deduped);
  stage("structural pruning", structural);
  let selected = mmrSelect(structural, budget - Math.floor(budget * defShare));
  stage("diversity rerank (MMR)", selected);
  const leftover = budget - selected.reduce((a, c) => a + c.tokens, 0);
  const definitions = findDefinitions(selected, allChunks, task, leftover);
  stage("identifier definitions", definitions);
  let used = [...selected, ...definitions].reduce((a, c) => a + c.tokens, 0);
  if (used < budget) {
    const chosenIds = new Set([...selected, ...definitions].map((c) => c.id));
    const extra = mmrSelect(deduped.filter((c) => !chosenIds.has(c.id)), budget - used);
    selected = [...selected, ...extra];
    used += extra.reduce((a, c) => a + c.tokens, 0);
  }
  return { task, budget, stages, selected, definitions, allChunks, usedTokens: used };
}

function naiveTopk(files, task, budget, targetFile) {
  chunkSeq = 100000;
  const chunks = [];
  for (const path of Object.keys(files).sort()) chunks.push(...chunkFile(path, files[path]));
  const scored = scoreChunks(chunks, task, targetFile);
  const selected = []; let used = 0;
  for (const c of [...scored].sort((a, b) => b.score - a.score)) {
    if (used + c.tokens <= budget) { selected.push(c); used += c.tokens; }
  }
  return selected;
}

function metrics(selected, definitions, allChunks) {
  const chosen = [...selected, ...definitions];
  const idents = new Set(), definedHere = new Set(), definable = new Set();
  for (const c of chosen) { c.idents.forEach((x) => idents.add(x)); c.defines.forEach((x) => definedHere.add(x)); }
  for (const c of allChunks) c.defines.forEach((x) => definable.add(x));
  const referenced = new Set();
  for (const c of selected) for (const x of c.idents) if (!c.defines.has(x) && definable.has(x)) referenced.add(x);
  const covered = [...referenced].filter((x) => definedHere.has(x)).length;
  const shingleSets = chosen.map((c) => shingles(c.text));
  let redundant = 0;
  shingleSets.forEach((sh, i) => {
    if (shingleSets.slice(0, i).some((other) => jaccard(sh, other) >= 0.5)) redundant++;
  });
  return {
    chunks: chosen.length,
    tokens: chosen.reduce((a, c) => a + c.tokens, 0),
    uniqueIdentifiers: idents.size,
    definitionCoverage: referenced.size ? Math.round(1000 * covered / referenced.size) / 10 : 100,
    redundantPct: chosen.length ? Math.round(1000 * redundant / chosen.length) / 10 : 0,
  };
}

/* ---------- fetching ---------- */
function parseRepo(input) {
  const m = input.trim().replace(/^https?:\/\/(www\.)?github\.com\//, "").replace(/\.git$/, "")
    .match(/^([\w.-]+)\/([\w.-]+)/);
  return m ? `${m[1]}/${m[2]}` : null;
}
const isTestPath = (p) => /test|spec|__tests__/i.test(p);
function wantedPath(path, size, includeTests, includeDocs) {
  const parts = path.split("/");
  if (parts.some((p) => SKIP_DIRS.has(p)) || SKIP_FILES.has(parts[parts.length - 1])) return false;
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  if (!CODE_EXT.includes(ext) && !DOC_EXT.includes(ext)) return false;
  if (size > 200000) return false;
  if (!includeTests && isTestPath(path)) return false;
  if (!includeDocs && DOC_EXT.includes(ext)) return false;
  return true;
}
async function fetchRepo(repo, includeTests, includeDocs, log) {
  const get = async (url) => {
    const r = await fetch(url, { headers: { Accept: "application/vnd.github+json" } });
    if (r.status === 403 || r.status === 429)
      throw new Error("GitHub rate limit hit (unauthenticated: 60 requests/hour). Wait a bit, use the offline sample, or run the CLI on a local clone.");
    if (r.status === 404) throw new Error(`Repo not found or private: ${repo}`);
    if (!r.ok) throw new Error(`GitHub API error ${r.status}`);
    return r.json();
  };
  log(`fetching ${repo} …`);
  const meta = await get(`https://api.github.com/repos/${repo}`);
  const branch = meta.default_branch || "main";
  const tree = await get(`https://api.github.com/repos/${repo}/git/trees/${branch}?recursive=1`);
  const paths = (tree.tree || []).filter((e) => e.type === "blob" && wantedPath(e.path, e.size || 0, includeTests, includeDocs))
    .map((e) => e.path).slice(0, 120);
  log(`${paths.length} candidate files on ${branch}, downloading …`);
  const files = {};
  await Promise.all(paths.map(async (path) => {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/${path}`);
      if (r.ok) files[path] = await r.text();
    } catch (e) { /* skip unreadable file */ }
  }));
  log(`downloaded ${Object.keys(files).length} files`);
  return files;
}

/* Offline sample: same shape as fixtures/sample_repo in the repo. */
const SAMPLE_FILES = {
  "src/auth.py": "import hashlib\nfrom src.session import SessionStore, create_session_token\nfrom src.config import AUTH_TIMEOUT_SECONDS, MAX_LOGIN_ATTEMPTS\n\nstore = SessionStore()\n\ndef login_user(username, password, db):\n    user = db.find_user(username)\n    if user is None or user.failed_attempts >= MAX_LOGIN_ATTEMPTS:\n        raise ValueError('locked or unknown')\n    if hashlib.sha256(password.encode()).hexdigest() != user.password_hash:\n        user.failed_attempts += 1\n        db.save(user)\n        raise ValueError('wrong password')\n    token = create_session_token(username)\n    store.put(token, username, ttl=AUTH_TIMEOUT_SECONDS)\n    return token\n\ndef current_user(token, db):\n    username = store.get(token)\n    return db.find_user(username) if username else None\n",
  "src/auth_backup.py": "import hashlib\nfrom src.session import SessionStore, create_session_token\nfrom src.config import AUTH_TIMEOUT_SECONDS, MAX_LOGIN_ATTEMPTS\n\nstore = SessionStore()\n\ndef login_user(username, password, db):\n    user = db.find_user(username)\n    if user is None or user.failed_attempts >= MAX_LOGIN_ATTEMPTS:\n        raise ValueError('locked or unknown')\n    if hashlib.sha256(password.encode()).hexdigest() != user.password_hash:\n        user.failed_attempts += 1\n        db.save(user)\n        raise ValueError('wrong password')\n    token = create_session_token(username)\n    store.put(token, username, ttl=AUTH_TIMEOUT_SECONDS)\n    return token\n",
  "src/session.py": "import secrets\nimport time\n\ndef create_session_token(username):\n    return secrets.token_urlsafe(32)\n\nclass SessionStore:\n    def __init__(self):\n        self.entries = {}\n    def put(self, token, username, ttl):\n        self.entries[token] = (username, time.time() + ttl)\n    def get(self, token):\n        entry = self.entries.get(token)\n        if not entry or time.time() > entry[1]:\n            return None\n        return entry[0]\n",
  "src/config.py": "AUTH_TIMEOUT_SECONDS = 3600\nMAX_LOGIN_ATTEMPTS = 5\nCACHE_TTL_SECONDS = 300\n",
  "src/cart.py": "from src.pricing import apply_discount, calculate_tax\n\nclass Cart:\n    def __init__(self):\n        self.items = []\n    def total(self, discount_code=None):\n        subtotal = sum(p.price * q for p, q in self.items)\n        subtotal = apply_discount(subtotal, discount_code)\n        return subtotal + calculate_tax(subtotal)\n",
  "src/pricing.py": "TAX_RATE = 0.18\nDISCOUNTS = {'SAVE10': 0.10}\n\ndef apply_discount(subtotal, discount_code):\n    return subtotal * (1 - DISCOUNTS.get(discount_code, 0))\n\ndef calculate_tax(amount):\n    return amount * TAX_RATE\n",
  "tests/test_auth.py": "from src.auth import login_user, current_user\n\ndef test_login_round_trip(fake_db):\n    token = login_user('aman', 'correct horse', fake_db)\n    assert current_user(token, fake_db).username == 'aman'\n",
  "docs/auth.md": "# Authentication\n\nLogin creates a session token that expires after AUTH_TIMEOUT_SECONDS.\nAccounts lock after MAX_LOGIN_ATTEMPTS failed attempts.\n",
};

/* ---------- rendering ---------- */
let lastPack = null, lastLabel = "";
const fmt = (n) => n.toLocaleString("en-US");
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function render(pack, naive, label) {
  lastPack = pack; lastLabel = label;
  $("empty").hidden = true; $("output").hidden = false;
  const snipTok = pack.selected.reduce((a, c) => a + c.tokens, 0);
  const defTok = pack.definitions.reduce((a, c) => a + c.tokens, 0);
  $("budgetSummary").textContent = `~${fmt(pack.usedTokens)} / ${fmt(pack.budget)} tokens`;
  $("barSnippets").style.width = (100 * snipTok / pack.budget) + "%";
  $("barDefs").style.width = (100 * defTok / pack.budget) + "%";

  const funnel = $("funnel"); funnel.replaceChildren();
  const maxTok = Math.max(...pack.stages.map((s) => s.tokens), 1);
  for (const s of pack.stages) {
    const row = el("div", "funnel-row");
    row.append(el("div", "", s.stage));
    const bar = el("div", "funnel-bar");
    const fill = el("div", "funnel-fill");
    fill.style.width = Math.max(2, 100 * s.tokens / maxTok) + "%";
    bar.append(fill); row.append(bar);
    row.append(el("div", "funnel-num", `${s.chunks} chunks · ~${fmt(s.tokens)} tok`));
    funnel.append(row);
  }

  const ours = metrics(pack.selected, pack.definitions, pack.allChunks);
  const base = metrics(naive, [], pack.allChunks);
  const rows = [
    ["Tokens used", fmt(base.tokens), fmt(ours.tokens), null],
    ["Chunks", base.chunks, ours.chunks, null],
    ["Unique identifiers", base.uniqueIdentifiers, ours.uniqueIdentifiers, "high"],
    ["Definition coverage", base.definitionCoverage + "%", ours.definitionCoverage + "%", "high"],
    ["Redundant chunks", base.redundantPct + "%", ours.redundantPct + "%", "low"],
  ];
  const table = el("table");
  const head = el("tr");
  ["Metric", "Naive top-k", "ContextPack"].forEach((h) => head.append(el("th", "", h)));
  table.append(head);
  for (const [name, b, o, better] of rows) {
    const tr = el("tr");
    tr.append(el("td", "", name), el("td", "", String(b)));
    const td = el("td", "", String(o));
    if (better) {
      const bv = parseFloat(b), ov = parseFloat(o);
      if ((better === "high" && ov > bv) || (better === "low" && ov < bv)) td.className = "win";
    }
    tr.append(td); table.append(tr);
  }
  $("compare").replaceChildren(table);

  renderGraph(pack);
  const chunksBox = $("chunks"); chunksBox.replaceChildren();
  const addChunk = (c, kind) => {
    const box = el("div", "chunk");
    const head = el("div", "chunk-head");
    head.append(el("span", "", `${c.path}:${c.start}-${c.end}`));
    if (kind) head.append(el("span", "kind", kind));
    head.append(el("span", "why", c.reasons.join(" · ")));
    head.append(el("span", "", `~${fmt(c.tokens)} tok`));
    box.append(head, el("pre", "", c.text));
    chunksBox.append(box);
  };
  pack.definitions.forEach((c) => addChunk(c, "definition"));
  pack.selected.forEach((c) => addChunk(c, ""));
  $("packPreview").textContent = renderMarkdown(pack, label);
}

function renderGraph(pack) {
  const files = [...new Set([...pack.selected, ...pack.definitions].map((c) => c.path))];
  const box = $("graph"); box.replaceChildren();
  if (!files.length) { box.append(el("p", "hint", "No files selected.")); return; }
  const W = 900, H = Math.max(220, files.length * 44);
  const pos = new Map(files.map((f, i) => [f, { x: 140 + (i % 2) * (W - 280), y: 40 + i * ((H - 70) / Math.max(1, files.length - 1 || 1)) }]));
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const defFiles = new Set(pack.definitions.map((c) => c.path));
  const edges = new Set();
  for (const d of pack.definitions)
    for (const s of pack.selected)
      if (d.path !== s.path && [...d.defines].some((n) => s.idents.has(n)))
        edges.add(s.path + "→" + d.path);
  for (const e of edges) {
    const [a, b] = e.split("→");
    const line = document.createElementNS(NS, "line");
    line.setAttribute("x1", pos.get(a).x); line.setAttribute("y1", pos.get(a).y);
    line.setAttribute("x2", pos.get(b).x); line.setAttribute("y2", pos.get(b).y);
    line.setAttribute("stroke", "#3fb68b"); line.setAttribute("stroke-width", "1.5");
    line.setAttribute("stroke-dasharray", "4 3");
    svg.append(line);
  }
  for (const f of files) {
    const { x, y } = pos.get(f);
    const circle = document.createElementNS(NS, "circle");
    circle.setAttribute("cx", x); circle.setAttribute("cy", y); circle.setAttribute("r", "7");
    circle.setAttribute("fill", defFiles.has(f) ? "#3fb68b" : "#58a6ff");
    svg.append(circle);
    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", x + (x < W / 2 ? -14 : 14)); label.setAttribute("y", y + 4);
    label.setAttribute("text-anchor", x < W / 2 ? "end" : "start");
    label.setAttribute("fill", "#e6edf3"); label.setAttribute("font-size", "13");
    label.setAttribute("font-family", "ui-monospace, monospace");
    label.textContent = f;
    svg.append(label);
  }
  box.append(svg);
}

/* ---------- export ---------- */
function renderMarkdown(pack, label) {
  const lines = [`# Context pack: ${pack.task}`, ""];
  if (label) lines.push(`Repo: ${label}  `, `Budget: ${pack.budget} tokens, used ~${pack.usedTokens} (chars/4 estimate)`, "");
  if (pack.definitions.length) {
    lines.push("## Cross-file definitions", "");
    for (const c of pack.definitions) lines.push(`### ${c.path}:${c.start}-${c.end}`, "```", c.text, "```", "");
  }
  lines.push("## Relevant code", "");
  for (const c of pack.selected) {
    const why = c.reasons.length ? `  (${c.reasons.join("; ")})` : "";
    lines.push(`### ${c.path}:${c.start}-${c.end}${why}`, "```", c.text, "```", "");
  }
  return lines.join("\n");
}
function renderPlain(pack, label) {
  const lines = [`Task: ${pack.task}`, `Repo: ${label}`, ""];
  for (const c of [...pack.definitions, ...pack.selected])
    lines.push(`--- ${c.path}:${c.start}-${c.end} ---`, c.text, "");
  return lines.join("\n");
}
function renderJson(pack, label) {
  const dump = (c, kind) => ({ kind, path: c.path, start_line: c.start, end_line: c.end,
    tokens_est: c.tokens, score: c.score, reasons: c.reasons, defines: [...c.defines], text: c.text });
  return JSON.stringify({ task: pack.task, repo: label, budget: pack.budget,
    used_tokens_est: pack.usedTokens, stages: pack.stages,
    definitions: pack.definitions.map((c) => dump(c, "definition")),
    snippets: pack.selected.map((c) => dump(c, "snippet")) }, null, 2);
}
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.append(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
  const old = btn.textContent; btn.textContent = "Copied ✓";
  setTimeout(() => { btn.textContent = old; }, 1600);
}

/* ---------- wiring ---------- */
function logLine(msg, isErr) {
  const log = $("log");
  const line = el("div", isErr ? "err" : "", msg);
  log.append(line);
}
function settings() {
  return {
    repo: parseRepo($("repo").value),
    task: $("task").value.trim(),
    target: $("target").value.trim(),
    budget: Number($("budget").value),
    defShare: Number($("defShare").value) / 100,
    includeTests: $("includeTests").checked,
    includeDocs: $("includeDocs").checked,
  };
}
async function run(useSample) {
  const s = settings();
  $("log").replaceChildren();
  if (!s.task) { logLine("Describe your task first — relevance scoring needs it.", true); return; }
  if (!useSample && !s.repo) { logLine("Enter a repo as owner/repo.", true); return; }
  const btn = $("run"); btn.disabled = true; btn.textContent = "Building …";
  try {
    const files = useSample ? SAMPLE_FILES
      : await fetchRepo(s.repo, s.includeTests, s.includeDocs, (m) => logLine(m));
    if (!Object.keys(files).length) throw new Error("No readable code files found in that repo.");
    const label = useSample ? "offline sample repo" : s.repo;
    const pack = buildPack(files, s.task, s.budget, s.target, s.defShare);
    const naive = naiveTopk(files, s.task, s.budget, s.target);
    render(pack, naive, label);
    logLine(`pack ready: ${pack.selected.length} snippets + ${pack.definitions.length} definitions, ~${fmt(pack.usedTokens)}/${fmt(s.budget)} tokens`);
    const params = new URLSearchParams({ repo: s.repo || "", task: s.task, budget: s.budget });
    history.replaceState(null, "", "?" + params.toString());
  } catch (e) {
    logLine(e.message, true);
  } finally {
    btn.disabled = false; btn.textContent = "Build context pack";
  }
}
$("run").addEventListener("click", () => run(false));
$("sample").addEventListener("click", () => {
  $("task").value = "fix login session timeout and account lock after failed attempts";
  run(true);
});
$("preset").addEventListener("change", () => {
  if ($("preset").value !== "custom") {
    $("budget").value = $("preset").value;
    $("budgetLabel").textContent = fmt(Number($("budget").value));
  }
});
$("budget").addEventListener("input", () => {
  $("budgetLabel").textContent = fmt(Number($("budget").value));
  $("preset").value = "custom";
});
$("defShare").addEventListener("input", () => {
  $("defShareLabel").textContent = $("defShare").value + "%";
});
document.querySelectorAll("[data-export]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!lastPack) return;
    const kind = btn.dataset.export;
    copyText(kind === "md" ? renderMarkdown(lastPack, lastLabel)
      : kind === "json" ? renderJson(lastPack, lastLabel)
      : renderPlain(lastPack, lastLabel), btn);
  });
});
$("download").addEventListener("click", () => {
  if (!lastPack) return;
  const blob = new Blob([renderMarkdown(lastPack, lastLabel)], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = "context-pack.md"; a.click();
  URL.revokeObjectURL(a.href);
});
$("share").addEventListener("click", (e) => copyText(location.href, e.currentTarget));

/* Restore shareable link state. */
(function init() {
  const q = new URLSearchParams(location.search);
  if (q.get("repo")) $("repo").value = q.get("repo");
  if (q.get("task")) $("task").value = q.get("task");
  if (q.get("budget")) {
    $("budget").value = q.get("budget");
    $("budgetLabel").textContent = fmt(Number(q.get("budget")));
  }
})();
