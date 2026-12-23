#!/usr/bin/env bash
# The two measurements that have to be taken on the final algorithm — of STUDY.md §§5–6, that is: the
# portfolio against the late-acceptance browser solver. Both searches are pinned, because neither is the
# default any more.
set -u
cd "$(dirname "$0")/.."
R=bench/results
mkdir -p "$R" bench/logs

echo "### head to head, one host, one clock"
for size in 400 800 1600 3200 6400 12800; do
  for seed in 1 2 3; do
    f="bench/instances/$(printf "n%05d-s%s" "$size" "$seed").json.gz"
    [ -f "$f" ] || continue
    node bench/run-ts.mjs --instance "$f" --time 30000 --workers 2 --out "$R/headtohead.jsonl" --label ts-2w \
      --solver ../timetable-ui/scripts/timetable-bench/results/solver-late-acceptance.ts
  done
done
bench/run.sh --instances bench/instances --out "$R/headtohead.jsonl" --time 30000 --threads 2 \
  --sizes "400 800 1600 3200 6400 12800" --seeds "1 2 3" --label cpp-2t --extra "--engine lahc"

echo "### budget ladder"
ENGINE=lahc bench/budget-ladder.sh bench/instances/n12800-s1.json.gz ladder-12800 60000 300000 900000 3600000
ENGINE=lahc bench/budget-ladder.sh bench/instances-tight/n06400-s1.json.gz ladder-tight6400 60000 300000 900000 3600000
echo "### done"
