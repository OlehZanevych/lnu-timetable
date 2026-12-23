# timetable-generator — the C++ solver and its desktop application

A third project in this repository, next to [`timetable/`](../timetable/README.md) (the service) and
[`timetable-ui/`](../timetable-ui/README.md) (the web client): a **Qt 6 desktop application** that
signs in to the service, reads the whole timetabling problem in one request, searches for a schedule
in C++ for as long as it is given, and writes the answer back.

It exists for two things the browser tab cannot do. It schedules the **whole university at once** instead of
one faculty around the others, and it searches for **as long as it is given**, on every core, instead of two
minutes in a tab. Since December 2026 both run the same method, GC-ALNS; before that the browser's search
stopped improving after five minutes, which is how this project started.

| | |
|---|---|
| **`src/core/`** | the solver — portable C++20, no Qt, no third-party dependency |
| **`src/cli/`** | `timetable-solve`, the headless runner every measurement is taken with |
| **`src/gui/`** | the Qt 6 application: sign in, choose, watch, save |
| **`bench/`** | the study: instance generation, runs, and independent scoring |

---

## What it does that the tab does not

The tab schedules **one faculty around the others**. This schedules the **whole university at
once** — every class in the half-year movable together — which is a different problem and a better
one, because a room contested by two faculties can be resolved rather than merely avoided by
whichever of them ran second.

Four options, which are two independent questions:

| | **перепланувати все заново** | **зберегти вже заплановані** |
|---|---|---|
| **усі факультети** | every class in the half-year is placed from nothing | every placed class is frozen; only the unplaced are scheduled |
| **один факультет** | that faculty's classes are replaced, everybody else's are obstacles | that faculty's unplaced classes are scheduled around everything, including its own placed ones |

"Keep" is not a hint. A class that already has a placement becomes **immovable** — indistinguishable,
to the search, from another faculty's class — which is what «зберегти» has to mean if it is to be
worth anything to somebody who has spent a week arranging a кафедра by hand.

---

## Results

Every figure below is produced by `bench/score.mjs`, which hands the schedule to
[`timetable-bench/validate.mjs`](../timetable-ui/scripts/timetable-bench/validate.mjs) — the
**independent** validator that re-reads a schedule from scratch and is the same one the TypeScript
solver is measured with. The solver's own counters are recorded but never quoted. The `n` is class
sessions; `soft` is Π₇ + Π₈ + Π₉ (lecturer windows, group windows, mixed online days), which is what
remains once a schedule is feasible.

**The search.** Since December 2026 the default is **GC-ALNS**, a large-neighbourhood search from the
dissertation; what it replaced, a portfolio of seven neighbourhoods under late acceptance, is still there as
`--engine lahc` and in the application's «Алгоритм» list. [`STUDY.md`](STUDY.md) §10 is the experiment behind the
change.

**Faculties shaped like this university's**, thirty seconds, two cores, two workers, three seeds — median
soft, and mean `f(σ)`:

| instance | classes | portfolio | GC-ALNS | `f`: portfolio | GC-ALNS |
|---|---|---|---|---|---|
| ХФ | 335 | 6 | 6 | 260 | 340 |
| БФ | 549 | 13 | **11** | 727 | **560** |
| ЕКФ | 731 | 27 | **26** | 4 462 | **3 088** |
| ФЕКТ | 869 | 34 | **21** | 10 300 | **4 040** |
| ФлФ | 1 089 | 50 | **31** | 23 918 | **6 960** |
| ФПМІ | 1 168 | 54 | **29** | 18 608 | **7 055** |
| four faculties at once | 3 317 | 147 | **101** | 172 230 | **76 142** |
| **the whole university** | 10 325 | 578 | **251** | 2 142 507 | **453 938** |

Over all eleven instances of the set it wins 28 of 33 paired runs and loses 3, and `f` is 57 % lower in the
geometric mean. The advantage grows with the problem: none at three hundred classes, a factor of 4.7 for the
university. Every run of both is feasible, with every class placed.

**The synthetic archive**, same conditions, one run on each of three instances per size, soft:

| n | portfolio | GC-ALNS | reference schedule |
|---|---|---|---|
| 400, 1 600 | 0 / 0 / 0 | 0 / 0 / 0 | 377, 1 580 |
| 3 200 | 1 / 0 / 0 | **0 / 0 / 0** | 3 164 |
| 6 400 | 11 / 11 / 5 | **0 / 3 / 0** | 6 168 |
| 12 800 | 40 / 26 / 26 | **4 / 4 / 2** | 12 439 |

These instances are built **backwards**, around a hidden feasible schedule, so a perfect answer provably
exists, and since f ≥ 0 a run that reaches zero has found the optimum and stops at once. They are also easy in
a way real faculties are not (`STUDY.md` §10.1), which is why the first table comes first.

**What a longer budget buys**, one run per cell, two cores:

| instance | search | 60 s | 300 s | 900 s |
|---|---|---|---|---|
| `n12800-s1`, archive | portfolio | 29 | 7 | 3 |
| | GC-ALNS | **3** | **0**, in 272 s | **0**, in 860 s |
| the university, 10 325 classes | portfolio | 436 | 363 | 344 |
| | GC-ALNS | **216** | **181** | **173** |

GC-ALNS finds the **optimum** of the largest archived instance, a week without a single window for 12 800
classes, inside five minutes. For the university one minute of it is better than fifteen of the portfolio,
and time keeps paying, though less and less.

**Throughput** is about 33 000 candidates a second over two workers for the whole university, against the
portfolio's 70 000; each lifts up to several dozen classes. The number is worth knowing only for not reading
anything into it.

---

## How it works

This section is the design in prose. Two companions carry the parts a paper needs:
[`ALGORITHM.md`](ALGORITHM.md) states the model, the objective and every neighbourhood formally, with
pseudocode and complexity; [`WRITING.md`](WRITING.md) says which claim rests on which experiment, what
may not be claimed, and how to regenerate every number.

### The objective is the same objective

Nine Π terms, weights `β = (150, 100, 50, 90, 120, 50, 5, 20, 30)`, exponent 2, exactly as
[`TIMETABLE-GENERATION.md`](../timetable-ui/TIMETABLE-GENERATION.md) §1.2 states them. That is not a
convenience: it is what makes the comparison above mean anything. `src/core/state.cpp` was written
from the validator's semantics rather than from the TypeScript solver, and the two agree to the digit
on every archived instance — check it yourself with `timetable-solve --mode score-hidden`.

Hard rules — room eligibility, bell-set membership, `NOT_BEFORE` / `NOT_AFTER` / `UNAVAILABLE` /
`MAX_CLASSES_PER_DAY` — are filters on the domain, never terms in the objective. A schedule this
produces cannot violate one.

### Time is a bitmask

Every time in the problem — a bell start, the end of a class — is one of a few dozen distinct minute
values, so the day is compressed onto an axis of **ticks**: the sorted distinct endpoints. A class
occupies a contiguous run of them, and the two questions the search asks a billion times become bit
operations:

```
do these two classes overlap?         (a & b) != 0
how many пари did this entity skip?   popcount(span(u) & ~u & bellStarts)
```

The second is the whole soft objective. `span(u) & ~u` is the holes between the first and last class
of an entity's day; intersecting with the bell starts counts the пари nobody used, which is exactly
the definition §1.2 argues for and exactly what the validator computes with a sort and a walk.

### The cost of a move does not depend on the size of the university

Every counter is the sum of a per-bucket statistic, where a bucket is one **(entity, day)** — one
lecturer's Monday, one group's Thursday. A candidate dirties the handful of buckets it touches, their
cached statistics are subtracted, the placement changes, and only those are recomputed. Nothing scans
the timetable.

Each bucket also caches the **union of its occupancy masks** per calendar week, which is what makes
the window term cheap to *probe*: "what would this class cost that entity's day?" is
`popcount(span(occ | m) & ~(occ | m) & bells)` against a stored count — a handful of instructions,
with no scan of the bucket at all. That probe is what the construction and every large neighbourhood
steer by.

### The search: lift a few dozen classes, put them back, cool down on time

A candidate of GC-ALNS lifts between three classes and 0.55·√n of them — 17 at a thousand classes, 55 for the
university — re-inserts each at the best place it now has, and keeps the result by simulated annealing. Three
decisions carry it, and [`ALGORITHM.md`](ALGORITHM.md) §8 states them formally.

- **The temperature is a function of the budget already spent**, not of how many candidates have been tried.
  Ten seconds and an hour both end cold and neither goes cold early, so there is no stagnation to escape from:
  no kicks, no restarts, no deep phase. This frame accounts for about three quarters of the improvement
  over the portfolio.
- **What is lifted together.** A window in one lecturer's Tuesday is held open by the groups in front of them,
  whose own Tuesdays are packed against other lecturers. Half of all ruins, the operator that does most of
  the work, therefore lift a **two-day closure**: that person's classes on the bad day and on another, and the classes of everyone they meet on
  both. Without it `f` is 29 % higher.
- **What a gap costs.** `f` squares its counters, so the forty-first window is dearer than the first. The
  insertion scan charges the current slope instead of the constant weights β.

Around those: a block shift that slides a whole run of classes into the gap beside it, a permutation operator
(below), a re-pack of one person's day, a rescue move for a class that has no place at all, and weights that
choose between them by credit per draw. Workers run **independently** and the best one wins; the first to reach
f = 0 stops the rest.

### The portfolio: `--engine lahc | sa | dlas | mixed`

The search before that, kept because every result in `STUDY.md` §§2–9 is about it and because it fails
differently. Seven neighbourhoods, chosen by reward per unit of work:

| | |
|---|---|
| **move** | one class to a random admissible placement |
| **swap** | targeted: the partner is whoever is actually in the way |
| **chain** | an ejection chain — whoever is displaced goes where *it* would choose, to depth 3 |
| **kempe** | a local Kempe chain between two timeslots over one class's own entities |
| **ruin** | ruin-and-recreate, over a set chosen by one of five selectors |
| **kopt** | an exact-relaxation **permutation** of up to `koptK` classes at once |
| **repack** | one (entity, day) lifted out and re-packed, then refined pairwise |

Selection is a bandit over these seven, in segments of 4 000 candidates, with the reward divided by
the **work** the operator cost — measured in recomputed buckets, which the state counts for free. A
large neighbourhood therefore has to earn its price rather than merely be occasionally spectacular.

#### The permutation operator

Shared by both searches. Take `k` classes; lift all of them
out of the schedule; the cost of putting class *r* at placement *q* is then readable on its own, so
the best assignment is a **linear assignment problem**, solved exactly by the Hungarian method in
O(k³). The relaxation ignores the residual coupling *between* the k, so what follows it is an exact
pairwise refinement under the true objective, which routinely finds the two or three exchanges the
relaxation got wrong.

Two details decide whether it is worth anything:

- **The members must share something.** The objective is separable over (entity, day), so exchanging
  two classes with no entity and no day in common cannot change a single Π term. Members are drawn
  from a few *gappy* (entity, day) buckets — where the permutation has something to close — and only
  otherwise from a cluster.
- **The identity permutation is detected and dropped.** Before that check, 99.96 % of this operator's
  candidates were accepted (they cost exactly nothing) and 0.8 % improved anything. Detecting it
  turns that whole share of the budget back into search.

#### Clusters

`buildClusters` partitions the movable classes into communities of the class ↔ entity graph by label
propagation: classes that share a lecturer or a group, grouped so that a large neighbourhood can be
aimed at a part of the timetable that actually interacts. A class is of course reachable from several
groups; what is wanted is a partition to *aim* at, not a decomposition to solve independently.

The clusters are one of the ruin selectors in both searches, and what the portfolio's deep phase escalates on.

### Escalation, not just a kick (portfolio)

When the incumbent stops moving, the search does not immediately perturb. It runs a **deep phase**:
twenty-four large-neighbourhood attempts on the worst cluster and the gappiest buckets, under strict
descent, with the permutation width **widened by four** each time it is entered. Only when that comes
back empty does it perturb — or, if another worker is meaningfully ahead, adopt that worker's
schedule and continue from there.

### What the portfolio does with an hour

The paragraph above was the design's answer to "what does a long budget buy", and measuring it said
**nothing**: at n = 12 800 the incumbent stopped at 37 s and sixteen million further moves over the
next four minutes changed it by zero. §6a of [`STUDY.md`](STUDY.md) is the whole investigation; the
two things that came out of it are in the code:

- **Every kick starts from the incumbent.** The perturbation used to displace a tenth to a fifth of
  the timetable starting from the *working* state, which after a failed cycle is worse than the best
  one found — so each escape began further from the answer than the last. Restoring the incumbent
  first, and breaking a small *related* set instead of a large random one, is worth 22 % of the soft
  cost and 34 % of `f` over six seeds (`--no-restart` to compare).
- **A worker that has stopped improving builds a new timetable instead of polishing this one.** The
  same binary on the same instance with six different seeds returns soft 11 to 29 — a factor of 2.6
  from luck alone. Which basin the construction lands in matters more than anything the local search
  does afterwards, so after `restartAfter` moves without a new incumbent a worker hands its schedule
  to the shared pool, forgets it, and reconstructs with a freshly shuffled order. It fires only when
  the budget is long enough for it to (`--no-restart-fresh` to compare).

Three further mechanisms were built for the same purpose and **measured to be worse**, and are off by
default with their numbers in the comments: a dedicated iterated-local-search loop (`--ils`),
cluster-wise recombination between pool members (`--recombine`), and a longer late-acceptance history
(`--lahc 5000`, which does not converge at all). The study says why in each case.

### Acceptance (portfolio)

Late acceptance hill climbing under `--engine lahc` (`lahcLength: 100` — the dominant parameter, and its optimum
is small and does not grow with the instance, which
[`SOLVER-OPTIMISATION.md`](../timetable-ui/SOLVER-OPTIMISATION.md) §3.4 measured in TypeScript and this
implementation confirms). Simulated annealing with reheating and diversified late acceptance are both
implemented and selectable with `--engine`; `--engine mixed` gives half the workers SA and half LAHC,
which fails differently on different instances and costs nothing when the cores would otherwise idle.
Every measurement in [`STUDY.md`](STUDY.md) §§2–9 is on `lahc`.

One hard violation is priced at `max(1e6, surrogate · 0.02)` — finite on purpose, so the search can
walk through a worse state to repair a stuck one, and scale-free on purpose, because `f` grows with
the square of the instance. The **incumbent** is chosen lexicographically by
`(unplaced, hard, f)`: a class left out of the timetable beats every other consideration, then hard
violations, then comfort. The first key matters more than it looks — see the next section.

The one thing late acceptance cannot do is recover once its history has collapsed onto the incumbent,
and lengthening the history does not help (`--lahc 5000` measures at soft 3 381 against 32, because a
bar filled at construction scale and five thousand slots deep never converges). What recovers
*this* search is not tolerance but attempts, which is what the restart mechanisms above are. GC-ALNS does
without both, because its tolerance is scheduled on the budget.

### A tenth term the objective does not have

Nothing in `f(σ)` counts a class that is not scheduled at all — a hole in
the article's objective that both searches here, and the browser's, close the same way. A ruin-and-recreate that could not put a class back
would look like an improvement, so the acceptance cost here carries `unplaced × hardWeight × 8`, and
the recreate restores a class to where it was rather than leaving it out.

The acceptance test was not enough. Everything *above* it — the worker's incumbent, the shared best,
the pool, and the schedule the run finally returns — was comparing `(hard, f)` only, and an unplaced
class lowers both. A construction that could not place everything, or a repair that gave up, would
therefore win the incumbent outright and be returned as the answer. Every one of those comparisons
now leads with the unplaced count.

---

## Building

### The core and the headless runner — anywhere with a C++20 compiler

```bash
cmake -S . -B build -DTG_BUILD_GUI=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build build
```

### The desktop application — macOS, with Qt 6 from Homebrew

```bash
brew install qt cmake ninja
cmake -S . -B build -G Ninja -DCMAKE_PREFIX_PATH="$(brew --prefix qt)" -DCMAKE_BUILD_TYPE=Release
cmake --build build
open build/timetable-generator.app
```

If `cmake` reports `Qt6 not found`, the core and `timetable-solve` still build; only the application
is skipped. `CMAKE_PREFIX_PATH` is the one thing Homebrew's Qt needs stating, because it is
keg-only.

Linux is the same without the `CMAKE_PREFIX_PATH` (`apt install qt6-base-dev`), and Windows needs the
Qt online installer's prefix instead.

---

## Running it

The application asks for the service's address, an e-mail and a password, and signs in with the
ordinary `login` mutation — the same account, the same permissions. What it may move is decided by
the service: a class this account cannot edit arrives **locked**, stays in the problem as an
obstacle, and is never written back.

Then: choose a scope, choose a policy, choose a budget in minutes, and press **Згенерувати розклад**.
The nine Π terms fall in a table while it runs. **Зупинити й показати результат** ends the search at
its next check and keeps the best schedule found — it is a stop, not a cancel. GC-ALNS spreads its cooling
over the whole budget, so asking for twenty minutes gives a better timetable than asking for an hour and
stopping at twenty; it is still, almost always, ahead of what the portfolio has at that moment (`STUDY.md` §10.5). **Зберегти в базу**
writes it.

Every run leaves `<stamp>-<scope>-<policy>.csv`, `.jsonl` and `-summary.json` in the journal
directory: the whole trajectory, every Π term at every sample, the operator statistics per worker,
and the parameters. That is not a debugging aid — it is the point. An hour-long search whose numbers
were only ever on screen is a measurement nobody can quote.

### Headless

```bash
build/timetable-solve --instance bench/instances/n12800-s1.json.gz --time 3600000 \
    --threads 8 --out schedule.json --log run.csv
```

`--problem FILE` takes a bare `SolverProblem` — including one saved straight out of the service's
`timetableGenerationInput` — so anything the application can do is reproducible without a desktop.
`--mode score-hidden` scores an archive's hidden reference schedule with this evaluator, which is how
the agreement with `validate.mjs` is checked.

---

## The service side

One new hand-written area in the service, `org.lnu.timetable.generation`:

- **`Query.timetableGenerationInput(facultyId, semesterParity)`** — the whole problem in one request:
  the class sessions to place, the timetable around them, the bells, the places, the directed walks
  between корпуси, and every scheduling rule that applies. Omit `facultyId` for the whole university.
- **`Mutation.saveGeneratedTimetable(input)`** — writes it back, checking each placement against the
  workload's own grid of bells and this caller's `EDIT` access, and reporting per class what it
  refused rather than failing the batch.

It is a `HandWrittenApi` bean and nothing else — no edit to the framework. See its own class notes for
why none of this is generable: a *class session* has no table, and the payload is a view across
eleven tables with three different faculty paths through them, which the client currently assembles
from nine round trips plus a browser-side merge.

Two things it enforces that nothing in the service ever has: that a placement's bell belongs to its
workload's `class_start_time_set_id`, and that a placement is one this caller may make.
`schema.sql` states both in comments and leaves them to "the scheduler"; this is the scheduler.

---

## The study

```bash
bench/run.sh --instances bench/instances --out bench/results/run.jsonl \
             --time 30000 --threads 2 --sizes "400 800 1600 3200 6400 12800" --seeds "1 2 3 4 5"
```

Every run is scored by the shipped harness's own validator, imported rather than copied: a scorer
that drifted from the one the TypeScript solver is measured with would make every comparison here
meaningless.

`bench/generate.mjs` makes more instances with the same backwards generator, at sizes the archive
does not carry and at densities it does not exercise:

```bash
node bench/generate.mjs --out bench/instances-xl --sizes "25600 51200" --seeds "1 2 3"
node bench/generate.mjs --out bench/instances-tight --sizes "3200 6400" --seeds "1 2 3" \
     --opts '{"roomSlack":1.0,"lecturerConstraintShare":0.6,"groupConstraintShare":0.45}'
```

`bench/from-tt.mjs` converts the dissertation's LNU-shaped faculties, which discriminate where the archive no
longer does (`STUDY.md` §10.1).

The tight set matters more than the large one. The archived instances are generated at
`roomSlack: 1.15`, a comfortable faculty, and this solver reaches zero on most of them inside thirty
seconds — a benchmark every entrant passes measures nothing. At `roomSlack: 1.0` the room dimension
actually binds.

`bench/budget-ladder.sh` runs one instance at 60 s, 300 s, 900 s and 3 600 s with the trajectory
logged (`ENGINE=lahc` for the portfolio), which is the experiment this project exists to run.

The engine is `--engine gc-alns` (the default) or one of the portfolio's four. A flag that belongs to the other
search is refused, because accepted and ignored it would measure as "this mechanism is worth nothing".
GC-ALNS is ablated with `--no-gc-pricing`, `--no-gc-shift`, `--no-gc-closure`, `--gc-two-day 0`; the portfolio with
`--no-chain`, `--no-lns`, `--no-kopt`, `--no-repack`, `--no-cluster`, one at a time,
against the same instances and seeds — `bench/ablate.sh`.

Two further scripts exist because of what §6a of `STUDY.md` found. `bench/variance.sh` runs one
configuration on one instance under six PRNG seeds, which is how the factor-of-2.6 spread was
measured and is the reason no comparison of two mechanisms here is drawn from a single run. (The table of
budgets above is one run per cell, and says so.) `bench/arms.sh` runs the
escape mechanisms against one another, paired on the seed.

Four documents, and they do not overlap:

| | |
|---|---|
| [`README.md`](README.md) | this file — the design, in prose |
| [`ALGORITHM.md`](ALGORITHM.md) | the model, the objective and every neighbourhood stated formally, with pseudocode, complexity, and parameter tables saying how each default was chosen — for both searches |
| [`STUDY.md`](STUDY.md) | what was measured, how, and what came out — including the six mechanisms that were built and rejected, and why GC-ALNS is the default |
| [`WRITING.md`](WRITING.md) | for turning the above into an article: which claim rests on which experiment, what may not be claimed, and how to regenerate every number and figure |

---

## Known limitations

- **The permutation is exact only over its relaxation.** The Hungarian assignment ignores the
  coupling between the k classes it is permuting; the pairwise refinement that follows recovers most
  of it but not all. A true exact k-opt is a DP over subsets and is affordable at k ≤ 16; it is not
  implemented.
- **A long budget has to be asked for in advance.** The cooling is laid out over the budget, so a run cannot be
  extended, and one that is stopped early has spent its time at temperatures it never came down from.
- **Rooms are a first-class search dimension.** The literature (Lach & Lübbecke; Cambazard et al.)
  says they need not be — given fixed times, room assignment is a bipartite matching and can be
  solved exactly — and that treating them as a search dimension triples the neighbourhood. Doing it
  properly would mean a matching layer under every time move.
- **The whole-university mode is untested against real data at scale.** It is correct by
  construction — the service simply reports every faculty's classes as movable — but the largest real
  instance available here is one faculty's.
- **Nothing validates that a saved schedule is the one that was searched.** The application sends the
  placements the run produced; a person who edited the timetable in the browser meanwhile will have
  their edit overwritten. A revision check on `timetable_entries` would close that.
- **The travel term is skipped entirely when no journey of any kind is known**, exactly as the
  TypeScript solver does. That is correct — inventing a walk out of missing data would reject
  schedules the data does not object to — but it means a database with no `building_travel_times` is
  scored against a strictly easier objective, and its numbers are not comparable with one that has
  them.
- **The desktop application has no tests.** Neither does `timetable-ui`.

---

## Code map

| file | what is in it |
|---|---|
| `src/core/mask.hpp` | the 128-bit time mask and the three operations the objective is built from |
| `src/core/model.hpp` | the interned problem: genes, domains, rules, the compressed time axis |
| `src/core/instance_io.cpp` | reading a `SolverProblem` (from the archive or from the service), writing placements |
| `src/core/json.cpp` | a dependency-free JSON reader and writer; gunzips a `.gz` archive through `popen` |
| `src/core/state.cpp` | the occupancy index, the nine Π terms, and the dirty-bucket delta evaluation |
| `src/core/gc_alns.cpp` | **GC-ALNS**, the default search: one class, one worker's whole run |
| `src/core/search.cpp` | `solve()` — the workers and the choice of the best — and the portfolio: construction, acceptance, the seven neighbourhoods, the escape, the cooperation |
| `src/core/hungarian.hpp` | the linear assignment behind the permutation operator |
| `src/core/rng.hpp` | xoshiro256++, one per worker, seeded by stride |
| `src/cli/main.cpp` | `timetable-solve` |
| `src/gui/main.cpp` | the sign-in dialog, then the window |
| `src/gui/login_dialog.cpp` | endpoint, e-mail, password |
| `src/gui/graphql_client.cpp` | four GraphQL calls, every value a variable |
| `src/gui/run_controller.cpp` | the worker thread, the progress signal, the run journal |
| `src/gui/main_window.cpp` | the window |
| `bench/` | the study |
