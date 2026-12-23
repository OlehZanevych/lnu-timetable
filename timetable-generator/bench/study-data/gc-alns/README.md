# GC-ALNS: the raw rows

One JSON object per run, scored by `timetable-bench/validate.mjs`; `STUDY.md` §10 and `TIMETABLE-GENERATION.md` §8
are written from them. `time` is the budget in milliseconds, `f` and `V` the validator's figures, `moves` the
candidates tried. December 2026, two-core Linux sandbox.

| file | what |
|---|---|
| `head-to-head-lnu.jsonl` | 11 LNU-shaped instances × 3 seeds × 4 arms, 30 s, two workers |
| `head-to-head-archive.jsonl` | 15 archived instances × 3 arms, 30 s, two workers |
| `ablation.jsonl` | 6 instances × 3 seeds × 7 arms, 30 s, one worker |
| `tuning.jsonl` | starting and final temperature on the five development instances, 20 s, one worker |
| `budget.jsonl` | 60 / 300 / 900 s on two instances, two workers |
| `capped.jsonl` | three instances with every daily cap tightened to its hidden schedule's peak |
| `early-stop.jsonl` | the incumbent at six moments of a 60 s budget, `[hard, f, soft]`; the one file not re-scored by the validator |
| `browser.jsonl` | the TypeScript solver against the one it replaced, 10 and 30 s, one worker |
