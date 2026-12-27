# Automatic generation of the timetable

The faculty page's **«Формування розкладу»** tab (`/faculty/:id`, section *Розклад*) can fill in the
whole weekly schedule by itself. This document describes what it solves, what it is allowed to
touch, the algorithm in full detail, and where it stops short.

The solver is `src/app/timetable-solver.ts` and the search it runs, `src/app/timetable-gc-alns.ts`
(with `timetable-rules.ts` for what a constraint row means) — pure TypeScript, no Angular, no GraphQL,
no I/O, so it can be unit-tested against plain objects and run under Node as easily as in the browser.
It runs in a **Web Worker** (`src/app/timetable-solver.worker.ts`), because the search is a tight synchronous
loop with no natural yield point and would otherwise freeze the page for exactly as long as the
progress modal is supposed to be animating. `faculty-timetable-list.ts` maps the loaded data into
the solver's input shape, shows progress, and applies the returned plan itself.

Everything happens **in the browser**. The server is only read from and, once the user presses
«Застосувати», written to — it contains no scheduler.

**Contents**

1. [What the problem actually is](#1-what-the-problem-actually-is)
2. [Inputs](#2-inputs)
3. [Constraints](#3-constraints)
4. [Data structures](#4-data-structures)
5. [The algorithm](#5-the-algorithm)
6. [Parameters](#6-parameters)
7. [A worked example](#7-a-worked-example)
8. [Complexity and measured behaviour](#8-complexity-and-measured-behaviour)
9. [Applying the plan](#9-applying-the-plan)
10. [What is and isn't guaranteed](#10-what-is-and-isnt-guaranteed)
11. [Code map](#11-code-map)
12. [Testing](#12-testing)
13. [Where to take it next](#13-where-to-take-it-next)

---

## 1. What the problem actually is

This is the University Course Timetabling Problem (UCTP): assign each class session a day, a start
time, a room, and — for classes held every second week — a week parity, so that no lecturer, group
or room is in two places at once, and so that the resulting days have as few idle gaps as possible.
It is NP-hard by reduction from graph colouring, and even the feasibility subproblem is NP-complete,
so what follows is a heuristic that finds good schedules quickly rather than an exact method.

The formulation follows **«Adaptive Memetic Algorithm for University Course Timetabling»**
(`~/Education/Articles/memetic-algorithms`), whose model is the same one this database was built
around: a *class requirement* is a lecturer + groups + periodicity, and the schedule assigns it a
day, slot, room and week parity.

### 1.1 Vocabulary: the article, the database, the code

The three speak slightly different languages, and most confusion when reading the solver comes from
not having the mapping to hand:

| Article | Database | Solver | Note |
|---|---|---|---|
| class requirement `r ∈ R` | one class session required by a `LecturerWorkload` | `SolverRequirement`, then a **gene** | not a row of its own: derived from the workload's hours |
| — | `LecturerWorkload` | `workloadId` on the requirement | one workload usually yields several requirements |
| gene `g_i = (r, d, s, a, π)` | `timetable_entries` row | `Gene` + `SolverPlacement` | |
| lecturer `ℓ(r)` | `lecturer_workload_lecturers` | `gene.lecturers: number[]` | **plural** here: a lab split between two lecturers needs both free |
| groups `G(r)` | `lecturer_workload_academic_groups` ∪ combined groups' members | `gene.groups: number[]` | |
| room `a_r` | `timetable_entries.room_id` | `gene.room: number` | nullable — and a null is a real placement, not an absent one |
| — | `abstract_rooms` / `lecturer_workload_online_classes` | `gene.placeKind`, `gene.abstractRoom` | the two ways a class is held somewhere that is not a room |
| timeslot `s_r` | `class_start_times.id` | `gene.timeIdx` → `(start, end)` in minutes | not a uniform grid, see §1.3 |
| day `d_r` | `timetable_entries.day_of_week` | `gene.day`, 1 = Monday | |
| parity `π_r` | `timetable_entries.week_parity` | `gene.parity`: 0 `WEEKLY` / 1 `NUMERATOR` / 2 `DENOMINATOR` | |
| — | — | **block** | the UI's name for a requirement; `Block.key = workloadId::wk\|bi::index` |

In the code, everything is interned to a dense integer index: lecturers, groups, rooms, buildings
and abstract rooms each get their own `Map<string, number>`, and class start times become positions
in one array sorted by start time. Strings never appear in the inner loops.

### 1.2 The objective function

The article's Eq. (1), with four terms of our own:

```
f(σ) = Σ_{i=1..9} β_i · Π_i(σ)^{α_i},   β = (150, 100, 50, 90, 120, 50, 5, 20, 30),   α_i = 2
```

| i | Π_i | β_i | Meaning |
|---|---|---|---|
| 1 | lecturer conflicts | 150 | **H1** — two classes of one lecturer at overlapping times |
| 2 | group conflicts | 100 | **H2** — two classes one academic group attends, overlapping |
| 3 | room conflicts | 50 | **H3** — two classes in one room, overlapping |
| 4 | group travel | 90 | **H4** — a group given less time between two classes than the journey between them takes |
| 5 | lecturer travel | 120 | **H5** — the same for a lecturer |
| 6 | abstract room overflow | 50 | **H6** — a place several classes share holding, at one instant, more students than it seats |
| 7 | lecturer windows | 5 | **S7** — idle academic hours between a lecturer's first and last class of a day |
| 8 | group windows | 20 | **S8** — the same for an academic group |
| 9 | mixed online days | 30 | **S9** — a (group, day, week) on which the group is sent both online and into a room |

The first six are **hard** — `hardOf` sums Π₁..Π₆ — which is why they are numbered together: each of
them describes a schedule somebody cannot physically keep. The last three are comfort.

The quadratic exponent penalises large accumulated violations of one kind more heavily than
isolated ones, which pushes the search to eliminate a whole class of violations rather than shave a
few off each. `f(σ) = 0` is an optimal schedule. The weights and the exponent are exported as
`OBJECTIVE_WEIGHTS` / `OBJECTIVE_EXPONENT` and are shown, decomposed per Π_i, in the progress modal
while the search runs.

**Π₁, Π₂, Π₃ — conflicts.** An unordered pair of classes counted once *per shared entity*: two
classes sharing a lecturer and a room, at overlapping times, contribute 1 to Π₁ and 1 to Π₃. Two
classes overlap when

```
sameDay ∧ (a.start < b.end ∧ b.start < a.end) ∧ weeksOverlap(a.parity, b.parity)
weeksOverlap(p, q) ≡ p = WEEKLY ∨ q = WEEKLY ∨ p = q
```

A pair in which **both** classes are immovable is not counted — see §3.

**Π₄, Π₅ — travel.** Not in the article, and the reason they are here is that ЛНУ is not one
building: it is nineteen, spread across Lviv, and a group sent from вул. Університетська 1 to вул.
Черемшини 31 in the ten minutes between two bells does not arrive. A pair counts when one entity has
both classes on the same day, in overlapping weeks, **not** overlapping in time, and

```
second.start − first.end  <  journeyMinutes(first, second)
```

`journeyMinutes` has one rule per way a class can be held, because a class is not always in a room:

- **two rooms** — `building_travel_times`, which is *directed*: the journey made is the one checked,
  and the return leg may cost something else. Two rooms of one building are free.
- **an abstract room that has a building** — behaves exactly like that building. An address is an
  address whoever owns it.
- **an abstract room with no address at all** — one flat `abstract_room_travel_time_minutes`, to or
  from anywhere, because there is nothing to measure between. Except from itself: two classes in the
  *same* abstract room are in the same place, and the same place is free.
- **online on one side** — `university_commute_time_minutes`: the student goes home, or comes in.
  Symmetric, and charged to a lecturer as readily as to a group — they make the same trip. Online on
  *both* sides is no journey at all; nobody leaves the desk.

Every absence is read as "no journey" rather than as a constraint: a room with no `building_id`, a
building pair with no stored time, a blank global property, and — the one that matters most in
practice — a database with no travel figures of any kind, which skips the whole pass (`travelKnown`).
Inventing a walk out of missing data would reject schedules the data does not object to. A stored
time of zero counts as no journey too: the matrix accepts `0` as a legitimate value (two rooms in one
building, entered explicitly), and the solver reads any non-positive figure as "nothing to cross". A
pair in which **both** classes are immovable is skipped exactly as it is for the conflict terms — no
run could fix it, so counting it would only put a floor under `f`.

Overlapping pairs are excluded deliberately: such a pair is already a clash counted by Π₁/Π₂/Π₃, and
charging it again here would make one mistake cost two penalties and pull the search toward fixing
it twice. Both terms are hard, because a class nobody can reach is a class nobody attends. They sit
just below their conflict counterparts (90 against 100, 120 against 150) on the reading that a clash
makes a timetable impossible while an unreachable pair makes it late; when the search must choose, it
should resolve the double booking first.

**Π₆ — a shared place over its capacity.** An `abstract_rooms` row is a place several classes
legitimately occupy at the same hour («Спортивні зали»), so nothing that reasons about room
exclusivity may see it — that is the whole point of the entity, and it is why abstract rooms have
buckets of their own rather than living in `roomBuckets`. What such a place does have is a
`capacity`, and unlike a room's it is a ceiling on the **total** students of everything sharing it at
once. So Π₃ asks "is more than one class here?" and Π₆ asks "are more students here than fit?", which
is why they carry the same β.

The sum of a set of intervals reaches its maximum at one of their starts, so testing every distinct
start instant of a (place, day) bucket finds every breach; charging one breach per instant rather
than per class keeps a crowded hour from costing as much as the number of classes in it. External
classes count — «Спортивні зали» does not care whose groups are in it — and a group whose
`students_count` is unset contributes 0, an unentered figure being no evidence of a crowd. The two
calendar weeks are walked separately and, unlike the window terms, **not** averaged: a weekly class
over capacity is over it every week, and counting it twice is the honest reading.

**Π₇, Π₈ — windows.** A window is **a whole пара the entity was free for**, between two of its
classes on the same day. For one entity, one day and one calendar week: sort that day's classes by
start, walk them keeping `reach = max(end so far)`, and wherever the next class starts after `reach`,
count the **distinct bell start times `t` with `reach ≤ t < start_k`** — one per пара nobody used.
Overlapping classes contribute nothing. This is computed for the numerator week and the denominator
week separately, summed over every entity and day, and the two weeks are **averaged** so that a
purely weekly schedule is not charged twice for the same gap.

The tick set is every `class_start_time_sets` start on *any* grid, deduplicated and sorted — not one
set's ordinals — because a lecturer with a пара on the main grid and one on the спорткомплекс grid
has to be measured against both.

Counting raw idle **minutes** instead, floored to academic hours, is the natural-looking definition
and it is wrong: the ordinary ~20-minute break between consecutive bells accumulates across a day,
so a perfectly packed six-class day scored about two window units and Π₇/Π₈ could never reach zero
on a full day. That is not what a деканат means by «без вікон», and it also meant the zero-cost exit
of §5.9 could only fire on a sparse instance. Under the definition above a back-to-back day scores
exactly 0, and a skipped пара costs exactly 1 whatever the bells' spacing.

**Π₉ — mixed online days.** Groups only. The deanery's stated preference is that online classes take
place on their own days and in-person classes on others, so what is counted is the *day*: one online
class dropped into a campus day costs the same as three, because the damage is the trip home and
back, and that happens once. Averaged over the two calendar weeks exactly as the windows are. It is
soft — a group with a single online class in the week may have nowhere else to put it — and its
weight sits above a group window (30 against 20) and below one doubled. Above, because a mixed day
costs the group a whole `university_commute_time_minutes` journey — two academic hours, where a
window unit is one. Below, because Π₉ is bounded by groups × days while Π₇/Π₈ grow with the class
count, so at a higher weight the squared mixed term would swamp the window reduction that is most of
what a run's budget goes on. And below every hard β, so the modal's table still reads
hard-above-soft.

### 1.3 Four deviations from the article, and why

1. **Intervals, not slot numbers.** The article assumes one uniform grid of `S` timeslots per day,
   so a conflict is "same (day, slot)". Here a class lasts 1–4 academic hours
   (`lecturer_workloads.duration_hours`) and different workloads run on different grids of bells
   (`class_start_time_sets` — physical education starts on its own). Two classes therefore conflict
   when their **time intervals overlap**, which is why `ScheduleIndex` holds lists of genes per
   (entity, day) rather than the paper's bucket counters: a counter cannot answer "do these two
   overlap partially". The lists are short (one entity's day), so the test stays cheap, and unlike
   counters it is exact.

2. **Windows are counted in unused пари, not in idle minutes.** The paper counts unoccupied
   timeslots on one uniform grid. With variable durations and two interleaved bell grids there is no
   single slot index to count, so what stands in for it is the set of distinct start times a gap
   spans — the same quantity the paper means, reconstructed from a non-uniform grid. A ten-minute
   break is not a window; a skipped пара is exactly one.

3. **The incumbent is compared lexicographically.** `f(σ)` is computed exactly as in Eq. (1), but
   the *best-so-far* is chosen by `(unplaced, hard, f)` — where `hard` is `Π₁..Π₆`, every term a schedule
   has to satisfy to be usable at all — rather than by one number alone. Because Π₇/Π₈ are
   aggregates over the whole faculty, they grow much larger than the conflict counts, and squaring
   them would eventually make `f` prefer a schedule with a lecturer clash and fewer windows — never
   the trade a deanery wants. (Concretely: on a 300-class faculty Π₈ ≈ 230, so `20·230² ≈ 1.06 M`,
   while one group conflict is `100·1² = 100`; a single window removed is worth ~9 200, ninety-two
   times a whole group clash.) Fewer hard violations therefore always wins the incumbent, whatever
   it costs in comfort.

   `unplaced` comes first because a class with no place appears in no Π term at all.

   The *acceptance* test is the one place this ordering is deliberately not absolute: there a hard
   violation is priced, finitely, at λ (§5.4). An absolute rank there would forbid the
   intermediate states through which a stuck violation is repaired, which was measured to matter —
   the two decisions are separate on purpose.

4. **The search is not the paper's.** The construction and the objective come from the article; the
   loop that drives them does not. The article's two-phase local search was implemented here first,
   then measured, and turned out to be inert after its first iteration; what replaced it, a
   late-acceptance walk over single moves, converged and stopped. What runs now is GC-ALNS, an adaptive
   large neighbourhood search (§5). §5.10 says what each of the others was, and on what evidence it
   went.

---

## 2. Inputs

### 2.1 Blocks (class requirements)

Exactly the blocks the tab already shows: one per class session a workload's hours require, derived
as `hours / (semester_duration_weeks × workload.durationHours)`, with a remainder of at least half a
weekly class becoming one biweekly class. Every block carries

- its lecturers (all of them — a lab split between two lecturers needs both free),
- the academic groups actually attending: the workload's own groups **plus** every combined group's
  member groups,
- **where it is held**, which is one of three alternatives and not a combination of them:
  - the rooms it may use — the **union** of `lecturer_workload_rooms` and the rooms of
    `lecturer_workload_room_groups`, an empty union meaning *any room of the faculty*;
  - or the one `abstract_rooms` row it is held in — a place several classes legitimately share at
    the same hour, which *replaces* the rooms rather than joining them;
  - or `lecturer_workload_online_classes`, whose presence is the whole fact: the class is online and
    has no place at all.

  An online class is online whatever else the workload names, and an abstract room beats a room
  list; the solver reads them in that order,
- how many students attend, summed over the groups (`academic_groups.students_count`) — what an
  abstract room's capacity caps. The column is nullable and an unknown count contributes 0,
- the `ClassStartTimeSet` its classes run on, which is the only grid of bells it may be put on,
- its duration in academic hours, and whether it is weekly or biweekly,
- its current `timetable_entries` row, if it has one, and whether this run may move it.

### 2.2 The timetable around this faculty

A faculty never schedules in isolation, so three further slices of the *current* timetable are read
and treated as **immovable**:

| Slice | Query | Why |
|---|---|---|
| classes in the rooms this faculty may use | `timetableEntryConnection(roomIds:)` | its rooms also host other faculties' classes |
| classes of this faculty's lecturers | `timetableEntryConnection(lecturerIds:)` | its lecturers also teach other faculties' degree programmes |
| classes of this faculty's academic groups | `timetableEntryConnection(academicGroupIds:)` | its groups are also taught by other faculties' departments |

An external class is held one of the same three ways, and carries the same figures: its room, or
its abstract room, or the fact that it is online, plus its students. Another faculty's cohort counts
against a shared place's capacity exactly as ours does — «Спортивні зали» does not care whose groups
are in it.

All three are additionally narrowed by `semesterParity`, because `timetable_entries` has no semester
column and both halves of the year are stored at once — an unfiltered read reports room clashes that
do not exist. The relation filters behind these were added to the backend for this consumer; the
service README's *Reading the current timetable* documents them, including the exact selection each
slice asks for.

They are asked for under three aliases in one request and merged client-side, because connection
filters compose with AND and what is wanted here is OR.

Entries belonging to **this** run's own workloads are dropped from that merge: they are represented
as requirements, and asking a class to avoid the slot it is being moved out of would be nonsense.
Everything else stays exactly where it is — the generator schedules around it and never rewrites a
row that belongs to another faculty.

### 2.3 Scheduling constraints

Every `lecturer_timetable_constraints`, `academic_group_timetable_constraints` and
`room_timetable_constraints` row that applies, resolved with the **"more specific wins"** rule from
`schema.sql` (a day-specific rule overrides the every-day rule of its type; `UNAVAILABLE` windows
accumulate). They are read for every lecturer, group and room of the faculty in one request, plus —
by id — for the handful a workload reaches outside it: a lecturer of another department teaching for
us, a room belonging to another faculty, a group studying on another faculty's degree programme.

### 2.4 Global properties

`academic_hour_duration_minutes` (to turn a start time and a duration into an interval, and to
measure windows), `semester_duration_weeks` (how many class sessions a workload's hours require),
`current_semester_parity` (which the tab already reads as the default for its own picker), and two
journeys that are properties rather than table rows because there is nothing to measure between:

- `abstract_room_travel_time_minutes` — the trip to or from an abstract room that has no address;
- `university_commute_time_minutes` — the trip between home and the university, which is the gap a
  day mixing an online class with an in-room one has to leave.

Both read as "no journey" when blank, exactly as an absent `building_travel_times` row does.

### 2.5 Buildings and the walks between them

Two maps, both read in the same request as the constraints above:

- **`roomBuilding`** — each room's `building_id`, from `rooms { … building { id } }` on the scoped
  room connection and on the by-id lookup for rooms belonging to other faculties. A room with no
  building simply has no entry.
- **`buildingTravel`** — every row of `building_travel_times`, keyed `"<from>><to>"`. Directed, so
  the two directions are separate entries and may differ.

Abstract rooms carry a `building` of their own and it is interned into the **same** table as the
rooms': a shared place that has an address is, for every purpose in the objective, that address.

Neither map is required. With no journey of any kind known — no travel rows, no abstract-room
figure, no commute figure — the Π₄/Π₅ pass is skipped outright and the solver behaves exactly as it
did before these terms existed, which is what makes the feature additive for an institution that has
not measured its walks.

---

## 3. Constraints

### 3.1 Hard — filtered out, never violated

A placement that breaks any of these is never even considered:

| Rule | Source | Enforced in |
|---|---|---|
| the room must be one the workload allows | `lecturer_workload_rooms` ∪ `lecturer_workload_room_groups` | `gene.rooms`, built once |
| a class held in an abstract room, or online, gets no room at all | `abstract_rooms` / `lecturer_workload_online_classes` | `gene.rooms = [-1]`, built once |
| the start time must belong to the workload's own grid of bells | `lecturer_workloads.class_start_time_set_id` | `gene.slots`, built once |
| the class must not start before `NOT_BEFORE` | the three `*_timetable_constraints` tables | `gene.slots` (people) / `roomTimeAllowed` (rooms) |
| the class must not end after `NOT_AFTER` | ” | ” |
| the class must not overlap an `UNAVAILABLE` window | ” | ” |
| the subject must not exceed `MAX_CLASSES_PER_DAY` | ” | `personCap` / `roomCap`, per candidate and again per finished set |
| an immovable class stays exactly where it is | locked entries, external entries | never in `movable` |

Two of these need care.

**The end of a class is stored nowhere.** It is `class_start_times.start_time + duration_hours ×
academic_hour_duration_minutes`. Only `NOT_BEFORE` can be answered from the start alone.

**`MAX_CLASSES_PER_DAY` counts per calendar week, not per row.** A `WEEKLY` entry falls in both
weeks and `NUMERATOR`/`DENOMINATOR` in one each, so the cap has to hold for (`WEEKLY` +
`NUMERATOR`) and for (`WEEKLY` + `DENOMINATOR`) *separately* — counting all three together would
reject a legal timetable that merely alternates two classes in one slot. This is also why the cap
cannot live in the static domain: it depends on where everything else currently sits, so it is
re-checked on every candidate placement (`capExceeded`) — and once more for the whole set when an
operator has put several classes back, because it is a property of the set: classes that each passed on
their own can break it together.

Note what is *not* in that table: an abstract room's capacity. It is Π₆, not a filter, because a
shared place is over capacity as a function of everything else in it at that instant, and refusing
placements on that basis would leave a class unplaced where the right answer is to move the class it
is crowding. The same reasoning the article gives for treating conflicts as an objective rather than
as a filter.

A block with **no** admissible placement at all is left unplaced and reported by name, with the
reason. It is never squeezed in by breaking a rule. Two things follow, both of which matter more
than they look:

- If such a block is *already* scheduled, it is frozen where it is rather than dropped, so the rest
  of the run does not schedule into a slot the timetable still occupies.
- A block the solver could not place **never causes a delete**. Its `timetable_entries` row is left
  exactly as it is. A heuristic running out of options is not evidence that the deanery wanted the
  class removed, and the alternative would make "перевизначити весь розклад" strictly destructive
  against some inputs.

The two cases surface differently in the modal, which is worth knowing when reading a result. Every
block the solver could not place is named in the **«Не вдалося розмістити»** list, with its reason.
The **«Не переплановано»** tile counts only the subset that has an existing entry *and* took part in
the search — a block frozen before the search began (empty domain, §4.1) simply never produced an
assignment, so it lands in **«Не змінювались»** alongside the locked ones.

A class that is in no room — held in an abstract room, or online — has the single-element room
domain `[-1]`. That `-1` is a real, admissible choice, not an absence: an *empty* array would make
the scan find nothing and report a perfectly placeable class as unplaceable, and the unrestricted
fallback below must never be handed to it, because its `roomIds` is empty for the opposite reason
(there is nothing to restrict, not "any room will do").

The fallback room domain of a workload with no room restriction is **this faculty's** rooms — not
every room the problem happens to mention. Rooms reach the solver from three directions (the
faculty's own, those named by a workload, and those of the external classes loaded as obstacles),
and only the first is a room the faculty may schedule into freely; the third in particular belongs
to another faculty and does not even have its own constraints loaded.

### 3.2 Optimised — the objective

H1/H2/H3 conflicts, H4/H5 travel, H6 shared-place overflow and the S7/S8/S9 comfort terms are what
`f(σ)` minimises. They are *not* filtered out, because
a heavily loaded faculty may have no conflict-free schedule at all and a schedule with two clashes
you can see is more useful than a refusal. What remains is listed in the result, by day and by the
two classes involved — up to a cap of 200 entries, since a genuinely over-subscribed instance can
produce thousands and the point of the list is to be read.

The report distinguishes six kinds, not three: `LECTURER`, `GROUP` and `ROOM` for the overlaps,
`GROUP_TRAVEL` / `LECTURER_TRAVEL` for a pair nobody can travel between in the gap they were given,
and `ABSTRACT_ROOM_CAPACITY` for a shared place holding more students than it seats. The tab labels
each line accordingly, so an unreachable pair is not read as a double booking.

The capacity lines are reported once per breaching instant, naming two of the classes sharing the
place and the numbers involved («… — Спортивні зали: 240 студентів, місткість 200»). Π₆ counts a
weekly breach twice, once per calendar week, deliberately; the *list* does not, because printing the
same two names twice would only read as a bug. So that list is shorter than the number beside it
whenever a weekly class is involved.

A clash between two classes that are **both** immovable is not counted: no run could resolve it, and
counting it would put a floor under `f` that the search would chase forever. (The seeded ФПМІ data
contains a few of these — they are printed that way on the faculty's own sheets.)

---

## 4. Data structures

Everything below lives inside one call to `solveTimetable`, as closures over the problem. Nothing is
global, so two runs cannot interfere.

### 4.1 Genes

```ts
interface Gene {
  reqIndex: number        // -1 for an external entry
  key: string             // the block key, or "external:<entryId>"
  label: string           // for the conflict report
  movable: boolean
  lecturers: number[]     // interned indices
  groups: number[]
  durationMinutes: number
  slots: Int32Array       // admissible (day, time, parity), packed — empty when immovable
  rooms: Int32Array       // admissible room indices, or the single -1 of a roomless class
  day, timeIdx, room, parity: number     // current placement; day = -1 means unplaced
  start, end: number                     // minutes since midnight, derived from timeIdx
  building: number                       // where it currently is, interned; -1 when nowhere or unknown
  placeKind: number                      // ROOM / ABSTRACT_HERE / ABSTRACT_NOWHERE / ONLINE
  abstractRoom: number                   // interned shared place, -1 when it is not in one
  homeBuilding: number                   // the building it is in regardless of any room, -1 if none
  students: number                       // what a shared place's capacity caps
  anyRoom: boolean                       // its room domain is the unrestricted faculty fallback
}
```

`placeKind` is the four-way split of the three ways a class is held — the two halves of "an abstract
room" behave differently in Π₄/Π₅, one being an address and the other a flat journey from anywhere.
It is a property of the *requirement*, decided once when the gene is built and never by `place`, and
it is kept explicitly rather than inferred from `building`, which is `-1` for three different reasons
(no room yet, a room whose `building_id` is unset, and no address at all) that must not be conflated.

`building` is maintained alongside `room` on every placement — via `buildingFor`, which follows the
room for a class in one and the abstract room otherwise — so Π₄/Π₅ can be evaluated without a map
lookup per pair, and so a roomless class does not lose the building it is genuinely in every time it
moves. `travelMatrix` is interned the same way — a flat `Int32Array` indexed `from · buildings + to`
— and `travelKnown` records whether *any* journey is known: the matrix, the flat abstract-room
figure, or the commute.

`anyRoom` exists for one measured reason. A class naming no room has the whole faculty as its domain
— 1,620 rooms on the largest instance measured — so a linear membership test makes every exchange
O(rooms), which once held the search to a sixth of its throughput at n = 31,000. Such a class
needs no scan at all: the only question is whether the room belongs to this faculty, which is one
array read into `isFacultyRoom`.

The array is laid out in one deliberate order:

```
[ 0 .. movableCount )        one gene per SolverRequirement that got one — movable and locked alike
[ movableCount .. V )        one gene per external SolverFixedEntry
```

"that got one" is the exception worth knowing: a requirement whose slot or room domain came out
empty **and** which is not currently scheduled gets no gene at all. There is nothing to place and
nothing to schedule around, so it is only reported (§3.1). One with an empty domain that *is*
scheduled does get a gene — an immovable one, pinned to its existing placement.

`movable: number[]` holds the indices this run may move. Assignments are only ever emitted for
those, which is what guarantees a locked requirement produces no write.

`slots` is packed as `day · 100000 + parity · 10000 + timeIdx` into an `Int32Array` — a typed array
because that keeps it contiguous and free of per-element boxing. The search unpacks it once, into five
parallel arrays (day, bell, parity and the two words of the class's mask there, §4.6), so its innermost
loop decodes nothing.

### 4.2 ScheduleIndex

One bucket per (entity, day), holding the indices of the genes placed there:

```
lecBuckets[ℓ · 8 + d]   grpBuckets[g · 8 + d]   roomBuckets[a · 8 + d]   absBuckets[x · 8 + d]
```

`absBuckets` — the shared places — is deliberately a family of its own rather than part of
`roomBuckets`: nothing that tests room exclusivity may see an abstract room, which is the entire
reason the entity exists. What is asked of those buckets is the opposite question (§1.2, Π₆).

The stride is 8 rather than 7 so that `d` (1…7) can be used directly with no arithmetic; index 0 is
never written. `place` is the only way a placement ever changes, which is why an index can never drift
out of step with the genes. Lists rather than the article's counters, because a conflict here is an
interval overlap rather than an equality of slot numbers (§1.3).

**There are two such indexes, on purpose.** The one in `timetable-solver.ts` exists to measure and to
report: `measure()` walks it and computes all nine Π from their definitions, with intervals and sorts.
The one in `timetable-gc-alns.ts` exists to be fast: lecturers and groups share one index space
(*people*), each bucket caches its statistics, and only the buckets a candidate touched are recomputed.
The two share no arithmetic, and the figures a user sees come from the first — so a mistake in the fast
one shows up as a disagreement instead of as a good result. The benchmark's validator (§12.1) is a third
implementation again.

### 4.3 Domains

Two per gene, both computed once while the genes are built:

- **`slots`** — every `(day, time, parity)` triple such that `day` is a working day, `time` belongs
  to the workload's own `ClassStartTimeSet`, and every one of the gene's lecturers and groups
  tolerates the resulting `[start, end)` interval on that day. A biweekly gene contributes two
  triples per (day, time), one per parity; a weekly gene one, with parity `WEEKLY`.
- **`rooms`** — the workload's allowed rooms, or the faculty's rooms if it names none, or the
  single `-1` of a class that is in no room at all (§3.1).

They are kept separate rather than crossed into one list of `(day, time, parity, room)` because the
product is large (6 days × 6 bells × 50 rooms ≈ 1 800 per gene, and 1 400 genes would be 2.5 M
entries) and because room admissibility depends on the room's own rules, which are cheap to test
lazily. The scan therefore iterates ≤ ~72 slots and, inside each, walks rooms only until a
conflict-free one is found — and, on a domain large enough for that to be expensive, only a bounded
sample of them (§5.3).

If either domain is empty the gene is never placed by search: it is reported, and — if it already
had an entry — frozen there (§3.1).

### 4.4 Resolved rules

`resolveRules(constraints)` turns one subject's constraint rows into one `DayRules` per day, applying
"more specific wins" once, up front:

```ts
interface DayRules {
  notBefore: number   // minutes, -1 when unset
  notAfter: number    // minutes, MAX_SAFE_INTEGER when unset
  windows: number[]   // flattened [from, to) pairs — UNAVAILABLE accumulates
  maxPerDay: number   // -1 when unset
}
```

so the hot path is `timeAllowed(rules, start, end)`: two comparisons plus one pass over a windows
array that is empty for almost every subject. Resolving once is what makes it affordable to check
the rules on every candidate placement rather than only on the final schedule.

### 4.5 Snapshots and RNG

- **`Snapshot`** — four typed arrays (`Int16Array day`, `Int32Array timeIdx`, `Int32Array room`,
  `Int8Array parity`) over the genes. Taking one is a flat copy of four numbers per
  requirement gene; restoring one is a `place` call per *movable* gene (a locked one is skipped —
  it never moved). The incumbent is one of these, overwritten in place, so "best so far" costs no
  bookkeeping during the search.
- **`rnd`** — a seeded mulberry32. The same inputs and the same seed give the same schedule; the
  wall-clock budget is the only source of run-to-run variation.

### 4.6 Time as a bitmask

Bit *k* of a mask is the *k*-th distinct minute at which anything in the problem starts, and a class
covers the bits that fall inside its interval. Then

- two classes overlap **exactly** when their masks intersect: whichever starts later, its own start bit
  lies inside the other;
- the windows of a day are the uncovered *bell* bits between the first covered bit and the last — the
  definition of §1.2 word for word, as `popcount(hull & ~covered & bells)`.

Durations and the two interleaved grids need no special case, and both questions the search asks
millions of times a second are a few integer instructions. A mask is two 32-bit words, because that is
what JavaScript's integers are: 64 distinct start times. The database has 11. More than 64 is refused
with an error rather than answered approximately.

---

## 5. The algorithm

The search is **GC-ALNS**: an adaptive large neighbourhood search whose operators are built to close
windows. It lives in `src/app/timetable-gc-alns.ts` and knows nothing about faculties — it sees flat
arrays of classes, slots, rooms and caps. `timetable-solver.ts` is the other half: it builds those
arrays (§2–§4), runs the search, re-measures the answer and turns it back into assignments.
`timetable-generator/src/core/gc_alns.cpp` is the same method in C++, operator for operator.

### 5.1 Top level

```
solveTimetable(problem, opts, onProgress, shouldStop):
    build genes, domains, index                                  # §4
    emit(PREPARE)
    found ← runGcAlns(classes, slots, rooms, caps, opts)
    restore(found.best);  V ← measure()                          # exact, and separately written
    emit(DONE);  return assignments, V, unplaced, conflicts, history

runGcAlns:
    construct()                                                  # §5.2
    λ  ← max(1e6, 0.02 · f̃);   T₀ ← startTemperature · f̃         # §5.4
    until the deadline:
        every 32nd draw:  T ← T₀ · cooling^(elapsed / budget)
        pick an operator by its weight                           # §5.8
        apply it: lift some classes, put them back               # §5.5–§5.7
        if a rule is broken: undo;  continue
        accept if Δ ≤ 0, else with probability exp(−Δ / T);  otherwise undo
        keep the incumbent, by (unplaced, hard, f)
        every 4 000 candidates: update the operator weights
        every 50 000 candidates: rebuild the lists of defective days
```

A **candidate** here is not a move. It lifts anything from three classes to 0.55·√n of them — 6 at a
hundred classes, 17 at a thousand, 62 at 12 800 — and re-inserts each at the best place it now has.
One costs what some hundreds of single moves cost, and thirty seconds buy a few hundred thousand of
them on a faculty.

There is no perturbation, no restart and no tabu list. Those exist to get a search moving again once
its acceptance rule has frozen; this one is told when the run ends and freezes then.

### 5.2 Construction — most-constrained-first greedy

Classes go down in ascending order of `|slots| · |rooms|`, ties broken by the number of people in
them and then at random, each at the best placement `scan` finds (§5.3). A requirement with one viable
placement has to claim it before a requirement with a hundred takes it for a marginal gain — the
saturation-degree idea behind DSATUR, on a domain size rather than a colour count.

A class nothing will take, because every admissible place is closed by a per-day cap or a room rule,
goes back to the placement it had before the run when it had one that is still legal, and otherwise
stays out. Unlike in the search this replaced, that is not final: a missing class is priced (§5.4) and
has an operator of its own (§5.5).

### 5.3 The scan, and what a gap is worth

```
scan(i):  for every (day, bell, parity) of i's domain, from a random offset:
              skip it if a per-day cap of i's people is full
              base ← 10⁹ · clashes with i's people  +  gap prices
              for every room of i's domain (or 96 random ones, above 256):
                  score ← base + 10⁹ · clashes in the room + 10⁷ · unreachable pairs
                  keep the cheapest
```

It does **not** stop at the first placement that costs nothing. A placement that *fills* a window costs
less than nothing, and stopping early is how such a one gets passed over.

**Gap pricing.** `f` squares its counters, so one more half window of a kind costs β·(Π + ¼): the more
there are, the dearer the next. The scan charges exactly that, re-read before every insertion:

```
price of a lecturer's idle bell = β₇ · (2Π₇ + ½)      of a group's = β₈ · (2Π₈ + ½)
price of a mixed day            = β₉ · (2Π₉ + ½)      (all in units of β₇ / 2)
```

The weights the old scan used — 1 : 4 : 6, that is β₇ : β₈ : β₉ — are these at Π = 0. With two hundred
lecturer windows and forty group windows they say a group's window is worth four of a lecturer's; the
objective says four fifths of one. A scan that ranks by the wrong one of those undoes with every
insertion what the acceptance test is trying to do.

**Why it is fast.** Time is a bitmask over the distinct start instants of the problem (§4.6), and each
bucket caches the union of its classes' masks. "Does anybody clash here?" is one AND; "what would this
do to the day's windows?" is a popcount. Only a bucket the mask already hits is ever walked, and not even
then once the scan holds a clash-free placement, because one clash has lost whatever the rest is.

### 5.4 The cost, and accepting a worse one

```
cost = f̃ + λ · (hard + 8 · unplaced)            λ = max(1e6, 0.02 · f̃ after construction)
```

`f̃` is Eq. (1) with the three averaged terms left unrounded: a rounded counter hides every change
smaller than a whole unit, which is most of them. Nothing reported is computed that way — the
incumbent is chosen on the rounded `f`, and the returned timetable is re-measured by `measure()`.

A hard violation has a **finite, scale-free** price. An absolute rank forbids the passage through a
worse state that repairing one usually needs: under it an n = 6 400 instance with a single stuck
violation returned byte-identical results at 30, 60 and 120 seconds. A fixed number is a wall at
n = 400 and a rounding error at 31 000. The incumbent is still lexicographic, so the price never buys
a prettier timetable with a clash in it.

A class with no place at all appears in **no** Π term, so without the last summand every operator here
would learn to empty the timetable.

**Simulated annealing on the budget.** A worse candidate passes with probability `exp(−Δ/T)`, and `T`
falls geometrically from 3·10⁻³ of the constructed `f̃` to 3·10⁻⁵ of *that* — as a function of the
share of the time budget that is gone. That is what makes one set of parameters serve ten seconds and
two minutes, a fast laptop and a slow one: every run ends cold, and none goes cold early. It is also
why the two earlier searches found temperature irrelevant and this one does not (§5.10).

The price is that the budget is a promise. A run stopped half-way is still warm, and is worth less than
a run given half the time (`timetable-generator/STUDY.md` §10.5 measures what is lost).

### 5.5 Ruin — what to lift

Which classes are lifted *together* decides what can change, because a greedy re-insertion puts a class
back where it was unless something that held it there has gone too. A seed class is drawn, seven times
out of ten, from a day that has a defect in it.

| Selector | Lifts | Share |
|---|---|---|
| **two-day closure** | one person's classes on the defective day and on another of their days, plus what everyone in those classes has on the same two days | ½ |
| one-day closure | the same over the one day | 1⁄12 |
| gap buckets | every day-with-a-gap of the seed's people | 1⁄12 |
| related | every class sharing a person with the seed | 1⁄12 |
| one bucket | one person's one day | 1⁄12 |
| community | part of one cluster of the class ↔ person graph (label propagation) | 1⁄12 |
| uniform | anything | 1⁄12 |
| rescue | an unplaced class, and what its people have on one day of its domain | 5 % while there is one |

Each is sampled down to the ruin size, drawn uniformly from 3 to 0.55·√n.

**Why the closures.** A gap in one lecturer's Tuesday is usually held open by the groups in
front of them, whose own Tuesdays are packed against other lecturers. Lift the lecturer alone and the
groups hold every class where it was; lift one group and the lecturer does. The closure lifts
all of them, and doing it over two days is what lets a class leave Tuesday altogether.

What this is worth was measured in the desktop engine (`timetable-generator/STUDY.md` §10.4): without the
two-day closure `f` is 29 % higher, without all four gap-directed parts — both closures, the pricing of §5.3
and the block shift of §5.7 — 39 % higher. That is real and it is about a quarter of the improvement. The
rest comes from the frame: neighbourhoods of a few dozen classes, accepted by a temperature that knows when
the run ends. The pricing and the shift on their own were not resolved in eighteen paired runs.

**Rescue** exists because a day held at `MAX_CLASSES_PER_DAY` admits nothing until something leaves it,
and no operator that lifts only *placed* classes would offer the missing one the room it made.

Classes go back most-people-first — the fewest bells everyone is free at — except that a class which
came in unplaced goes before all of them. A class nothing will take returns to where it was.

### 5.6 Repack and permute

**Repack** lifts one person's day (up to 16 classes), re-inserts it, and then tries up to 48 pairwise
exchanges under the true cost.

**Permute** takes up to 12 classes from the gap buckets or one community and asks which *permutation*
of the placements they already hold is best. With all of them lifted, each (class, placement) cost
reads independently, so that is an assignment problem, solved exactly by the Hungarian method; the
coupling the relaxation ignores is then repaired by the same pairwise exchanges. An assignment that
returns everybody to where they were is discarded: it costs exactly zero, would always be accepted, and
would be most of what the operator did.

### 5.7 Block shift

Moving the one class next to a gap moves the gap to its other side. Closing it means moving everything
between the gap and the edge of the day, so this operator does that: take a person with an idle bell,
take the contiguous block before or after it (breaks of up to 40 minutes keep a block together; the
first immovable class ends it), and slide each of its classes to the neighbouring bell **of its own
domain** — the main grid and the one for physical education do not line up. Whatever the block now sits on is
lifted and re-inserted. One candidate, one acceptance test.

### 5.8 Choosing between them

Every operator has a weight; one is drawn in proportion. Every 4 000 candidates each weight moves 5 % of
the way to `1 + 300 · (credit / draws)`, with 4 credits for a new incumbent, 1.5 for an improvement and
0.3 for an acceptance, clamped to 0.05…40. **Draws**, not successes, are the denominator, so an operator
that usually has nothing to propose pays for asking.

### 5.9 Termination

Whichever comes first:

- the wall-clock budget (`timeLimitMs`, chosen in the panel: 10 s / 30 s / 1 min / 2 min), read every
  32nd draw;
- **a complete timetable with f(σ) = 0** — nothing is left to find. On the synthetic archive this
  is the usual ending up to a few thousand classes: within three seconds at 400, in 9–17 at 1 600. A class whose domain was
  empty from the start does not hold it up: no search could place it;
- `maxIterations`, 2 × 10⁹ by default and never reached. A bound below 10⁹ also takes the temperature
  over from the clock, which makes the run a function of the inputs and the seed (§10);
- `shouldStop()`, which the worker cannot actually deliver mid-run — see §9.

### 5.10 What came before, and why it went

Two searches preceded this one, and neither is obviously wrong on paper.

**The article's two-phase local search.** Per outer iteration: forty repair passes under an annealing
acceptance and a tabu list, a full `measure()`, a window-reduction phase, another `measure()`, and a
perturbation after thirty barren iterations. Measured, it was inert: the repair phase is a
deterministic descent that reaches its local optimum in the **first** iteration and never moves again
— 1 improvement in 89 070 iterations with perturbation off. An acceptance rule needs a stream of
candidates to accept or reject, and there was none, which is why answers were identical for T₀ from
2.5 to 8 000. `scripts/timetable-bench/results/solver-before-optimisation.ts` is the whole of it.

**Late acceptance over single moves.** Tens of thousands of candidates a second — a reassignment, a
targeted swap, an ejection chain to depth 3 — each kept if no worse than the one accepted a hundred
moves ago. On the synthetic archive it was 10–60× better than the schedule each instance was built
around, and it converged: n = 12 800 returned the same answer at 540 seconds as at 300.

It has one structural fault, and the archive hides it. **A window is rarely one move wide.** Closing a
gap in a day that involves four people takes a coordinated change to several of their days, every
intermediate state of which is worse, and a history of a hundred moves does not carry a search across
that. The archive's instances are built by filling the week slot by slot, so their people have short,
loose days and most of their gaps *are* one move wide. On instances with the shape of a real faculty of
this university the same search stood at 38–377 windows after thirty seconds where GC-ALNS leaves 2–33
(§8).
`results/solver-late-acceptance.ts` is the whole of it, and `SOLVER-OPTIMISATION.md` is the study that
built it.

---

## 6. Parameters

Everything lives in `DEFAULT_OPTIONS`. The UI overrides exactly one.

| Option | Default | What it controls |
|---|---|---|
| `timeLimitMs` | 30 000 | wall-clock budget, and the cooling schedule. **The only value the UI sets** |
| `maxIterations` | 2 000 000 000 | candidates; a backstop — or, below 10⁹, the schedule itself (§5.9) |
| `startTemperature` | 3·10⁻³ | T₀ as a share of the constructed f̃ (§5.4) |
| `cooling` | 3·10⁻⁵ | final temperature over T₀, reached at the deadline |
| `ruinMin`, `ruinScale` | 3, 0.55 | ruin size: from the first to the second × √n classes (§5.5) |
| `twoDayShare` | 0.5 | share of ruins that take the two-day closure |
| `rescueShare` | 0.05 | share aimed at an unplaced class, while there is one |
| `hotShare` | 0.7 | share of seeds drawn from a defective day |
| `hotRefresh` | 50 000 | candidates between rebuilds of the lists they come from |
| `permutationSize` | 12 | classes the permutation operator exchanges at once (§5.6) |
| `roomSample`, `roomScanFullBelow` | 96, 256 | rooms examined per bell, and the domain size below which all are |
| `seed` | 20260802 | PRNG seed |

**Where they come from.** The method and its parameters were tuned in the dissertation's own C++ kernel,
on instances generated to the shape of this university's faculties, and carried over — with one
exception. T₀ is a share of the *constructed* objective, and this construction counts gaps while that
one does not, so it starts ten to forty times lower and the same share would start the search nearly
cold. Twelve combinations of T₀ (3·10⁻⁴ to 10⁻²) and final temperature were swept in the
desktop engine over five development instances and three seeds: every one of them landed between 0.28
and 0.34 of the f its previous search reached, so the choice is not delicate; 3·10⁻³ with the original
cooling ratio is the middle of the flat region.

`roomSample` and `roomScanFullBelow` are older and still measured: at n = 3 200 (167 rooms) sampling
made the answer about 30 % worse, while at n = 31 000 (1 620 rooms) a full scan spent 123 seconds in
construction alone.

---

## 7. A worked example

A deliberately tiny instance, to show the mechanics rather than the scale. Two days, three bells
(09:00 / 10:40 / 12:20), one academic hour = 40 min, classes of 2 academic hours (80 min), two rooms
`R1` `R2`, one lecturer `L`, two groups `G1` `G2`, and one external class.

| Gene | Lecturer | Groups | Rooms allowed | Weekly? |
|---|---|---|---|---|
| A | L | G1 | R1, R2 | yes |
| B | L | G1, G2 | R1 only | yes |
| C | L | G2 | R1, R2 | yes |
| X *(external, immovable)* | L | — | R2 | Mon 10:40 |

`L` also has `NOT_AFTER 13:00` every day, so the 12:20 bell (ending 13:40) is out for every gene.

**Domains.** Two days × two usable bells = 4 slots each; rooms as listed. `|slots| · |rooms|`:
A → 8, B → **4**, C → 8. Construction order: B first, then A and C, which tie on both keys and keep
their input order.

**Construction** (one possible trace — the scan starts at a random offset, so the particular slots
vary while the outcome does not):

1. **B** (`|domain| = 4`) — every slot but Mon 10:40 is free of everything; say the offset lands it
   on Mon 09:00, R1 (its only room). No clash, and no window either: X holds Mon 10:40, the very next
   bell, so nothing is skipped between them. Placed.
2. **A** — Mon 09:00 is out: `L` is busy with B, and so is `G1`. Mon 10:40 clashes with X on `L`
   (immovable, but very much present in `lec[L][Mon]`). Tuesday is free,
   with nothing to clash with and no gap to open; say it lands on Tue 09:00. Placed, in whichever room
   the room offset reached first.
3. **C** — Mon 09:00 held by B on `L`; Mon 10:40 by X on `L`; Tue 09:00 by A on `L`. Tue 10:40 is
   free of `L` and of `G2`, and **either** room will do: rooms are only contested for *overlapping*
   intervals, and A ends at 10:20 while C starts at 10:40. No bell starts inside that 20-minute gap, so
   it is not a window. Placed.

Result after construction: every Π is 0, so `f = 0` and the loop's exit condition fires before a
single candidate is drawn.

**Now change one thing** that looks harmless: give `G2` a `NOT_BEFORE 10:00`. The 09:00 bell leaves
the domain of every gene `G2` attends — which is **B and C**, not just C, because `slots` requires
*every* lecturer and *every* group of a gene to tolerate the interval. Domains become B → 2 × 1 = 2,
C → 2 × 2 = 4, A → 4 × 2 = 8, so the order is B, C, A.

B and C are now both confined to the 10:40 bell, on Monday or Tuesday. X already holds Monday 10:40
on `L`, and B and C share `L`, so the two of them have exactly one clash-free 10:40 slot between
them. **One lecturer conflict is unavoidable**, and no amount of searching removes it: the run ends
with Π₁ = 1, `f = 150`, and the modal names the clash — the day, and the two classes involved —
under «Залишились накладки». (Confirmed across seeds: B always ends up on a 10:40 bell, and Π₁ is
always exactly 1.)

That is the shape of every over-subscribed result. Not a refusal, and not a rule quietly broken to
make the numbers work: a schedule with the residue named, so that whoever entered `NOT_BEFORE 10:00`
can see what it cost.

---

## 8. Complexity and measured behaviour

Let `V` be the number of blocks, `S` the admissible slots per block (≤ days × bells of its set ×
parities — so ~36 for a weekly block and ~72 for a biweekly one on a 6 × 6 grid), `A` its admissible
rooms, `E = |lecturers| + |groups| + 1` the entities a block touches (~5), and `k` the average
number of classes an entity has in one day (~5).

| Step | Cost |
|---|---|
| interning + domain construction | `O(V · S · E)` |
| "does anybody clash?", "what does this do to the вікна?" for one bucket | `O(1)` — an AND, a popcount |
| one `scan` | `O(S · (E + A′))`, `A′ = min(A, 96)` above 256 rooms; travel adds `O(E · k)` for a room that would win |
| recomputing one bucket | `O(k²)` for conflicts and travel, `O(k)` for occupancy |
| **one candidate** of `m` lifted classes | `m` scans and `O(m · E)` bucket recomputations — **not** a function of `V`, except that `m` is drawn up to `0.55·√V` |
| the permutation operator | `O(m³)` for the assignment, `m ≤ 12` |
| construction | one scan per block, plus `O(V log V)` for the order |
| rebuilding the defect lists | one pass over every bucket, every 50 000 candidates |
| a new incumbent | `O(V)` — a flat copy |
| `measure()` (all nine Π, exactly) | `O(entities · days · k²)` — twice per run |

**Measured on faculties shaped like this university's.** The dissertation's generator builds a faculty
from LNU's own proportions — bells, buildings, streams, subgroups, elective groups, part-time loads — around
a feasible schedule; `timetable-generator/bench/from-tt.mjs` converts one for this harness. One worker,
three seeds, two-core sandbox under Node, both searches on the same host at the same time, scored by
`validate.mjs`. Median soft cost (Π₇ + Π₈ + Π₉), and mean `f(σ)` at thirty seconds:

| faculty | classes | late acceptance, 10 s → 30 s | GC-ALNS, 10 s → 30 s | f at 30 s: late acceptance | GC-ALNS |
|---|---|---|---|---|---|
| ХФ | 335 | 65 → 38 | 6 → **6** | 20 122 | **340** |
| ЮФ | 457 | 87 → 57 | 10 → **9** | 56 278 | **873** |
| БФ | 549 | 140 → 71 | 11 → **11** | 51 497 | **607** |
| ФКМ | 605 | 83 → 49 | 4 → **2** | 19 253 | **120** |
| ЕКФ | 731 | 141 → 80 | 24 → **24** | 56 442 | **2 553** |
| ФЕКТ | 869 | 430 → 237 | 24 → **20** | 344 408 | **4 780** |
| ФлФ | 1 089 | 458 → 228 | 37 → **33** | 497 602 | **13 988** |
| ФПМІ | 1 168 | 739 → 377 | 43 → **30** | 836 892 | **8 243** |
| four faculties at once | 3 317 | 3 918 → 1 814 | 130 → **101** | 16 717 165 | **84 823** |

The geometric mean of `f` over the eight faculties is **1.6 %** of the late-acceptance search's at thirty
seconds and 0.8 % at ten. Every GC-ALNS run was feasible with every class placed. Two of the 24
late-acceptance runs on single faculties were not at thirty seconds, and neither was any of its runs on
four faculties together: they left five or six classes out.

**Measured on the synthetic archive** of `scripts/timetable-bench` (§12), where a perfect answer provably
exists, at thirty seconds, one run on each of three instances per size:

| n (class sessions) | late acceptance, soft | GC-ALNS, soft | hidden reference |
|---|---|---|---|
| 400 | 2 / 8 / 1 | **0 / 0 / 0**, in under a second | ~360 |
| 1 600 | 64 / 35 / 47 | **0 / 0 / 0**, in 10–17 s | ~1 580 |
| 3 200 | 236 / 211 / 250 | **1 / 0 / 0** | ~3 150 |
| 6 400 | 1 696 / 2 159 / 1 575 | **1 / 5 / 1** | ~6 200 |
| 12 800 | 17 055 / 14 085 / 10 808 | **10 / 9 / 4** | ~12 450 |

A second sweep, `experiment.mjs` over all five archived instances per size with the present solver only, gives the
spread that three cannot: 0 on every instance of 400 and 800, 0–3 at 1 600, 0–1 at 3 200, 0–4 at 6 400 and 4–18
at 12 800 (`scripts/timetable-bench/results/gc-alns.jsonl`).

The late-acceptance figures are worse than the ones its own study published for the same sizes, because
this host is slower and thirty seconds is a stage of its descent, not its end; given five minutes at
n = 12 800 it reached 466 (`SOLVER-OPTIMISATION.md` §1).

**The two sets disagree about one thing worth knowing.** On the archive both searches look excellent; on
the university-shaped faculties only one does. The archive is filled slot by slot, so its people have
short days and loose ends, and a gap usually closes with one move. A solver tuned on it alone would never
have been told what it was missing.

**Throughput** is 10 000–22 000 candidates a second on a faculty and about 9 000 at n = 12 800, each lifting
several classes to several dozen. The production bundle in Chromium does about the same as Node.

Read all of this as indicative rather than as a fixture: a wall-clock budget buys a different number of
candidates on a different machine.

---

## 8a. The search portfolio — k workers, best answer wins

The search is stochastic and its trajectory decides which local optimum it lands in, so the same
instance at the same budget gives materially different answers from different seeds: 26 / 33 / 43 windows
on ФлФ at thirty seconds, 28 / 30 / 37 on ФПМІ. The best of several is free when the runs are concurrent,
because the cores would otherwise idle.

The concurrency is the whole of the gain, not an implementation detail: every worker gets the full
budget, because quality still climbs with it (§8), and splitting one budget over sequential runs would
give that up. (Under the previous search the split was measured at 4.3× worse.)

```
runSolver:
    k ← fleetSize(blocks)
    for i in 0..k-1:
        spawn worker, solve(problem, {...options, seed: BASE_SEED + i·7919})
    progress  → keep the best (unplaced, hard, f) seen from any worker, and separately the best one
                that carried a schedule
    f = 0 and nothing unplaced, from any worker → that is the answer; stop the rest
    all done  → keep the best (unplaced, hard, f) result
```

**Fleet size** is `min(4, cores − 1)`, reduced to 3 above 4 000 blocks and to 2 above 8 000. One core
is left for the page, which still has a modal animating on it. The size cap is memory, not CPU: each
worker holds its own copy of the schedule and its indexes, about 250 MB at 12 800 classes, so four
of them would ask a browser tab for a gigabyte. A faculty is a few thousand classes and
stays on the full fleet.

**Seeds are strided by 7919**, a prime well clear of the mulberry32 state size, so the k streams
start far apart. Two searches whose random sequences overlap are one search that costs twice as much.

**One worker failing is not the run failing.** Any of the others can answer, so a failure is counted
and the run continues; only a fleet that has *all* failed raises an error. Symmetrically, the run
finishes when every worker has either returned or failed.

**A perfect answer ends the run.** A complete timetable with f(σ) = 0 cannot be beaten by any other
seed, and on a small or loosely constrained faculty the first worker often reaches one early,
so the rest of the fleet is stopped there instead of being left to spend the budget.

**Progress** shows whichever worker is currently ahead, by `(unplaced, hardTotal, f)` — not the most
recent message. Four progress bars would tell a reader nothing they can act on.

---

## 9. Applying the plan

Nothing is written while the search runs. When it finishes, the modal shows what would change —
**додати / перенести / без змін / не змінювались / не переплановано** — plus the remaining
conflicts, the blocks that could not be placed, and a full table of the individual changes. Only
«Застосувати» writes.

The writes are `updateTimetableEntry` then `createTimetableEntry` — moves before additions, so a
class created into a slot never briefly shares it with the class being moved out of it — batched 25
per GraphQL document under aliases, so a full faculty is ~20 requests rather than ~500. **No entry
is ever deleted** by generation. A failing operation aborts the run and reports which kind of write
failed; the tab reloads either way, so what did land is visible immediately, and can be undone. There is no
transaction across batches: an abort halfway leaves the earlier batches committed, which is why the
result is reloaded rather than assumed.

### Three modes

- **лише невизначені заняття** — only blocks with no `timetable_entries` row are placed. Everything
  already scheduled is locked: it is loaded into the index so the new classes fit around it, but it
  is not in `movable`, so the search may not move it however much the objective would gain. "Only
  fill what's missing" is the whole promise of that mode.
- **перевизначити весь розклад** — every block of the faculty is free to move. External classes are
  still immovable.
- **the ticked classes** — «Покращити час автоматично» on the board. Only they are movable; the rest is
  locked where it is, and a class that is neither ticked nor placed is left out of the problem altogether,
  because `locked` holds a class in its place and would leave one without a place free to be given one. The
  budget follows from their number (3 s for fifteen, 45 s for several hundred). Two switches narrow the
  search: keep each class in the room it has, and stay off Saturday (on by default). `keepWhatHelps` then
  takes back, one at a time, every move the timetable is no worse without, and drops the plan if what is
  left improves nothing. On the first-semester timetable in `data.sql`, ticking the 247 classes that break
  something takes it from 620 clashes to none in 45 seconds, moving nothing else.

Whatever the mode, the preview compares the whole faculty before and after — by the board's count, which
includes broken constraint rows — and an applied plan can be undone from the page.

### Stopping early

«Зупинити й показати результат» **terminates the worker**. It has to: the solver is one synchronous
loop, so the worker cannot dequeue a `cancel` message until it has already finished, and posting one
would do nothing for up to two minutes. Terminating discards whatever the worker held, which is why
roughly one progress message a second carries the best schedule so far — and the page keeps the best
message *that carried one* apart from the best message, because seven out of eight do not. (It used to
keep only the latter, so the button usually found no schedule and closed the dialog.) That snapshot is
what the button plans against, and the classes it has no place for are listed under «Не вдалося
розмістити» like those of a finished run. (A class whose domain was empty from the start never reaches the
search, so only a finished run names it.) The cost is one array of placements per second, which is nothing
next to the search itself. (`shouldStop` is still honoured by the inline, no-worker path used in tests.)

### What the modal reports while it runs

Each `SolverProgress` carries the phase, the elapsed time, an objective figure, all nine Π_i
separately, how many blocks are placed out of how many this run may move, and how many are unplaced.
The Π decomposition is shown as a table with each term's β and its contribution — H1…H6 then S7, S8,
S9 — so it is visible at a glance whether the run is still fighting violations or has moved on to
comfort.

All of it describes one timetable, the incumbent of the worker that is ahead, and `objective` is `f(σ)`
of Eq. (1) — so the table and the number above it add up. The incumbent only improves, in the order
`(unplaced, hard, f)`: `f` alone, or one row of the table, can rise when a class is placed or a clash is
cleared. The meta line reads «Ітерація N · без покращення: M»; an iteration is one candidate, which here is
up to a few dozen classes lifted and re-inserted (§5.1), 10 000–20 000 of them a second on a faculty.

---

## 10. What is and isn't guaranteed

**Guaranteed.**

- No hard rule is ever broken: a written entry is always in an allowed room (or in no room at all,
  when that is what the workload says), on the workload's own bells, outside every `UNAVAILABLE`
  window, within `NOT_BEFORE`/`NOT_AFTER`, and within `MAX_CLASSES_PER_DAY` counted per calendar
  week.
- No class belonging to another faculty is created, moved or deleted.
- No `timetable_entries` row is ever **deleted** by generation, in any mode.
- In "лише невизначені" mode, no existing entry of this faculty is touched at all.
- The result is never worse than the best point the search passed through: the incumbent is only
  replaced by a lexicographically better one, and the run ends by restoring it.
- The run terminates: the loop is bounded by the wall-clock budget, read every 32nd draw, and by
  `maxIterations` behind it.
- **Reproducibility, when asked for.** The same inputs, the same seed and the same `maxIterations`
  below 10⁹ give byte-identical assignments, because the temperature then follows the candidates spent.
  Under a wall-clock budget it follows the clock, so two runs of one problem return different — usually
  equally good — schedules. A test that needs an exact answer should pin `maxIterations`.

**Not guaranteed.**

- **Optimality.** UCTP is NP-hard; this is a heuristic. `f(σ) = 0` is reached on the synthetic archive
  up to a few thousand classes, and it is the true optimum there by construction. On an instance shaped
  like a real faculty some windows remain, nobody knows how many of them are unavoidable, and a longer
  budget still finds a better answer (§8).
- **Feasibility.** The benchmark family of §8 comes out with zero hard violations at every size
  measured, but nothing in the algorithm guarantees it. If the constraints admit no conflict-free
  schedule — or the budget was too short to find one — the result carries the violations, listed by
  day and by the two classes involved (the first 200 of them). It is offered rather than refused,
  because a schedule with two visible clashes is more useful than none.
- **Stability across runs with different budgets.** A longer budget may produce a wholly different
  arrangement of equal quality. There is no term rewarding similarity to the previous timetable.
- **Atomicity of the write.** See §9.
- **Anything the model does not know.** A *room's* capacity versus the size of the cohort in it (a
  shared place's capacity is modelled, Π₆; an ordinary room's is not), a lecturer's preference for
  mornings that they never entered as a constraint.
- **That every class gets a place.** If the caps, the rules and the bells leave fewer admissible places
  than classes, some stay out, and the search will not break a rule to avoid it. It does look for a way:
  a missing class costs eight hard violations in the acceptance test (§5.4) and has an operator of its
  own (§5.5). What is still missing at the end is reported by name, keeps the entry it already had, and
  is never deleted (§3.1).

---

## 11. Code map

`timetable-solver.ts`, top to bottom:

| Symbol | Role |
|---|---|
| `SolverProblem`, `SolverRequirement`, `SolverFixedEntry`, `SolverAbstractRoom`, `SolverPlacement`, `SolverConstraint`, `SolverClassTime` | the input shapes (§2) |
| `SolverOptions`, `DEFAULT_OPTIONS` | the parameters (§6) |
| `OBJECTIVE_WEIGHTS`, `OBJECTIVE_EXPONENT` | β and α of Eq. (1) |
| `Violations`, `SolverPhase`, `SolverProgress`, `SolverConflict`, `SolverAssignment`, `SolverUnplaced`, `SolverResult` | the output shapes |
| `makeRandom` | the seeded generator |
| **`solveTimetable`** | everything below is a closure inside it |
| `lecturerIdx` / `groupIdx` / `roomIdx` / `buildingIdx` / `abstractIdx`, `times`, `timesBySet` | interning (§1.1) |
| `roomBuildingIdx`, `travelMatrix`, `travelBetween`, `abstractTravelMinutes`, `commuteMinutes`, `travelKnown` | the journeys (§1.2, §2.5) |
| `abstractCapacity`, `abstractBuilding`, `abstractNames` | the shared places (§1.2) |
| `PLACE_ROOM` / `PLACE_ABSTRACT_HERE` / `PLACE_ABSTRACT_NOWHERE` / `PLACE_ONLINE`, `buildingFor` | how a class is held (§4.1) |
| `Gene`, `genes`, `movable`, `movableCount`, `allRoomIndices`, `isFacultyRoom`, `packSlot` / `unpack*` | genes and domains (§4.1, §4.3) |
| `lecBuckets` / `grpBuckets` / `roomBuckets` / `absBuckets`, `indexInsert`, `indexRemove`, `place` | the occupancy index (§4.2) |
| `windowsIn`, `windowTotal`, `conflictTotal`, `journeyMinutes`, `unreachablePair`, `travelTotal`, `abstractOverflowTotal`, `mixedIn`, `mixedTotal` | the objective's aggregates (§1.2) |
| `measure`, `objectiveOf`, `hardOf` | the exact, reported objective (§1.2) |
| `Snapshot`, `restore`, `assignmentsFrom` | the timetable the search hands back (§4.5) |
| `emit`, `personCap` / `roomCap` / `roomHasTimeRule`, the `runGcAlns` call | the hand-over (§5.1) |
| `UNPLACED_REASON`, `collectConflicts` | the report |

`timetable-rules.ts` is what the solver shares with the page's own checks (`timetable-board.ts`):
`parseMinutes`, `weeksOverlap`, `timesOverlap`, `parityCode`, `PARITY_*`, `DAY_SLOTS`, and the constraint
resolution of §4.4 — `DayRules`, `NO_RULES`, `resolveRules`, `timeAllowed`.

`timetable-gc-alns.ts`, top to bottom — everything from the axis down is a closure inside
**`runGcAlns`**:

| Symbol | Role |
|---|---|
| `GcClass`, `GcProblem`, `GcCounters`, `GcOptions`, `GcSchedule`, `GcProgress`, `GcResult` | its input and output, free of anything about the LNU model |
| `axis`, `bellLo` / `bellHi`, `bitsOf`, `maskAt`, `windows` | time as a bitmask (§4.6) |
| `slotDay` … `slotHi`, `people` / `peopleFrom` / `met` | the domains and the people of a class, flattened. `met` counts the people who have another class at all: the others can neither clash nor have a gap |
| `members`, `occ1Lo` … `overflow`, `touch`, `recompute`, `flush`, `put` | the incremental index (§4.2) |
| `surrogate`, `objective`, `counters`, `cost`, `lambda` | what is descended and what is reported (§5.4) |
| `capExceeded`, `peopleCapOk`, `roomOk`, `legal` | the hard rules that are not clashes (§3.1) |
| `priceGaps`, `peopleScore`, `roomScore`, `travelScore`, `scan`, `insertBest` | the scan (§5.3) |
| `journal`, `lift`, `rollback`, `originAt` | undoing a candidate |
| `clusters`, `hot` / `warm` / `missing`, `refreshLists`, `pick` | where to aim (§5.5) |
| `selectClosure`, `selectRescue`, `selectVictims` | what to lift (§5.5) |
| `recreate`, `refinePairs` | how it goes back (§5.5, §5.6) |
| `opRuin`, `opRepack`, `opPermute`, `opShift` | the four operators |
| `noteIncumbent`, the `while` loop | acceptance, weights, cooling (§5.4, §5.8) |
| `assign` | the Hungarian method |

`timetable-solver.worker.ts` is the message boundary: `SerializedProblem` (the three constraint
`Map`s plus `roomBuilding` and `buildingTravel`, all five flattened to entry arrays — the abstract
rooms are already an array and pass through untouched), `SolverRequest` (`solve` / `cancel`) and
`SolverResponse` (`progress` / `done` / `error`).

`timetable-surroundings.ts` reads what surrounds the faculty: the faculty-scoped constraints and
buildings and the three aliased timetable slices, at once, then the by-id extras a workload reaches
outside the faculty for, ten to a document. The page runs it when it opens, for its own checks, and again
before every search.

`faculty-timetable-list.ts` holds everything else that talks to the outside: `buildProblem` (that, mapped
into `SolverProblem`), `present` and `keepWhatHelps` (what a run is worth, and trimming a «selected» one),
`solverOptions` (which sets `timeLimitMs` and nothing else),
`runSolver`, `buildPlan` (assignments → writes), `applyUpdates`/`applyCreates` (§9), and the modal's
state machine (`loading → solving → preview → applying → done`, with `error` reachable from any of
them). The blocks, bells and global properties it also feeds in are already in memory: the tab loads
them to render itself.

---

## 12. Testing

The solver is deliberately free of Angular, GraphQL and I/O, so it can be driven from plain objects:

```ts
const result = solveTimetable(problem, { maxIterations: 5000, seed: 1 });   // exact: see §10
expect(result.violations.lecturerConflicts).toBe(0);
```

### 12.1 The benchmark harness

The most valuable test is not a unit test, and it now exists: `scripts/timetable-bench/`.

- `build.mjs` generates an instance **around a hidden feasible schedule**. It walks the week slot by
  slot and places classes into free resources, so a conflict is impossible by construction and the
  pass cannot fail. `emit.mjs` then derives every scheduling constraint *from* that schedule — a
  `NOT_BEFORE` at or below the earliest class actually held, an abstract room's capacity at its
  busiest slot — and writes out a `SolverProblem` plus the hidden schedule as a reference solution.
  **A perfect answer therefore provably exists**, and any residual hard violation is the algorithm's
  fault rather than an impossible instance. The self-test that must stay true: the hidden schedule
  itself validates as `hard = 0` at every size.
- `validate.mjs` re-scores a returned schedule independently — all nine Π terms and every hard filter
  — written from the schema semantics and **never calling into the solver**. A validator that shares
  code with what it validates agrees with it even where both are wrong.
- `run.mjs` loads a solver variant, runs it and scores it. `results/` keeps both retired searches as
  runnable files — `solver-before-optimisation.ts` and `solver-late-acceptance.ts` — and
  `measurements.jsonl`, the 375 measurements the second one was built on, so any number about either is
  re-derivable rather than remembered.
- `experiment.mjs` is the full study in one command: every size, 25 repetitions each, writing a
  JSONL of per-run detail plus a CSV of medians and dispersion. It is resumable, and it records
  time-to-feasibility live because that moment cannot be recovered from a finished schedule.
- `instances/` holds 50 archived instances (10 sizes × 5 seeds, 4.1 MB gzipped) so a published
  result stays tied to the exact bytes it came from. `materialise.mjs` regenerates them; the
  generator is deterministic, so `(n, seed)` always reproduces the same instance.
- Sizing follows Ukrainian HEI norms: groups ≈ n/15, lecturers ≈ n/9, rooms ≈ n/22, six working days
  × six 80-minute bells plus a separate спорткомплекс grid, with 4% external fixed entries and 15%
  unrestricted-room classes.

`scripts/timetable-bench/README.md` explains the methodology and the flags; `SOLVER-OPTIMISATION.md`
records what the study concluded, including the negative results.

The independence of the validator has already paid for itself twice, and in both directions. The
first comparison had the solver reporting `f = 0` against the validator's `f = 3625`, and it was the
**validator** that was wrong: it converted each gap to academic hours separately and *rounded*, so
`round(20/40) = 1` turned the ordinary inter-bell break into a window every time. Later, the
validator read directed travel times in bucket order rather than in time order, and invented a
feasibility wall at n = 800 that cost a whole measurement cycle to disprove. Chasing the first
disagreement is what produced the exact statement of the window definition in §1.2.

### 12.2 Cases worth pinning individually

- the "more specific wins" resolution of day-specific versus every-day rules, including the
  `UNAVAILABLE` exception (windows accumulate rather than override);
- `MAX_CLASSES_PER_DAY` counted per calendar week: a `WEEKLY` plus a `NUMERATOR` class under a cap
  of 2 is legal; three `WEEKLY` classes are not;
- a biweekly pair on opposite parities is *not* a conflict, while a weekly class over either of them
  *is*;
- an immovable external entry blocking a room, a lecturer and a group;
- a locked requirement appearing in no assignment at all;
- a requirement whose domain is empty being reported and, if it has a current placement, kept there;
- determinism: two runs with the same seed and the same `maxIterations` produce identical assignments;
- more classes under a cap than it admits: exactly the surplus is left out, and named;
- another faculty's class that starts at a minute no bell of ours does: it must still block, and must
  still not count as a bell somebody left idle;
- travel: a directed pair whose two directions differ, so that the journey actually made is the one
  charged; a room with no `building_id` and a building pair with no row, both of which must cost
  nothing; no journey figures at all, which must skip the pass and reproduce the pre-travel result
  exactly; and a pair of immovable classes in different buildings, which must not be counted;
- the roomless kinds: a class in an abstract room and an online class must each write a `NULL` room
  and still be *placed*, must take part in no room conflict, and must never be handed the
  unrestricted room fallback;
- a shared place over its capacity, counted per breaching instant, twice for a weekly class and once
  in the conflict list; and a group whose `students_count` is unset contributing 0;
- `university_commute_time_minutes` charged between an online class and an in-room one on the same
  day, in either order, for a lecturer as well as for a group.

---

## 13. Where to take it next

- **Tune the fleet size against real hardware.** §8a caps the portfolio at four workers and reduces
  it above 4 000 blocks, both on a memory argument reasoned from Node's heap figures rather than
  measured in a browser. The right cap on a 16-core machine with a large faculty is an open question
  and needs a profiler, not an estimate.
- **Building-aware scanning.** The scan prices a pair of classes nobody can walk between (§5.3), but not a
  day spent in three buildings when each walk just fits. Such a day is legal and `f` does not mind it; a
  lecturer does, and it leaves less room to move anything later. Preferring a room in the building a person
  is already in that day would be cheap, and has not been measured.
- **Soft preferences with weights.** `lecturer_workload_candidates.desirability` already
  demonstrates the shape a weighted preference takes in this schema; the constraint tables carry no
  weight column, which is why every rule there is hard today.
- **Ordinary room capacity.** `rooms.capacity` and `academic_groups.students_count` are both stored,
  and the shared-place version of the constraint is already modelled as Π₆. For an ordinary room the
  rule is simpler — one class, so it is a filter on the room domain rather than an objective term —
  and it would also give the scan a better room ordering than "first free one".
- **Minimal-change rescheduling.** A term penalising distance from the current timetable would make
  "перевизначити весь розклад" usable mid-semester, where the cost of moving a class is real.
- **Compaction as an explicit objective.** Windows measure gaps but not spread: a group with two
  classes on five days scores as well as one with ten classes on two. A "days used" term would be a
  small addition to the counters and is what deaneries usually ask for next.
- **Server-side generation.** Everything here is pure and portable; running it in the backend would
  let a whole university be scheduled at once, across faculties, rather than one faculty at a time
  around the others.

**One thing not to do**, measured rather than argued: let the workers of a fleet exchange schedules. In
the C++ kernel this method was tuned in, two workers that adopted each other's best ended worse than two
that ignored each other — sharing makes them converge on one basin, and the spread between basins is
what best-of-k is paid from (§8a).
