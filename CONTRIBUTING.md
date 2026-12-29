# Contributing

Small, focused changes are easiest to review.

- Python pipeline changes: add or update a test in `tests/`, run
  `python3 -m unittest discover -s tests -v`.
- Web app changes: keep it vanilla JS, no build step. Run `node --check app.js`
  and try the offline sample repo before opening a PR.
- If you change pipeline behaviour, change it in both `contextpack.py` and
  `app.js` — they are meant to stay in sync.
- Benchmark claims need a runnable script. Synthetic fixtures must be labelled
  synthetic.
