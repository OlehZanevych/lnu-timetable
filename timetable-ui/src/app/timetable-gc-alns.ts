/**
 * GC-ALNS — the search of the browser's timetable solver.
 *
 * An adaptive large neighbourhood search whose operators are built to close вікна: lift a few dozen
 * classes out, put them back greedily, accept by simulated annealing whose temperature is a function
 * of the *spent share of the time budget*. It is the same method as
 * `timetable-generator/src/core/gc_alns.cpp`, operator for operator, and TIMETABLE-GENERATION.md §5
 * describes both; what differs is only what a browser needs — one thread, no 128-bit masks, progress
 * messages instead of a trajectory file.
 *
 * This module knows nothing about the LNU model. `timetable-solver.ts` turns blocks, rules and rooms
 * into the flat {@link GcProblem} below, runs this on it, and re-measures what comes back with its own
 * bucket-by-bucket counters — so the numbers a user is shown are never the ones this search kept for
 * itself.
 *
 * ## The representation
 *
 * One **bucket** per (person, day), (room, day) and (shared place, day). A *person* is a lecturer or
 * a group — the two kinds of thing that can have a вікно — in one index space, lecturers first.
 *
 * Time is a **bitmask over start instants**: bit k is the k-th distinct minute at which anything in
 * the problem starts, and a class covers the bits that fall inside it. Two classes overlap exactly
 * when their masks intersect (whichever starts later, its own start bit is inside the other), and the
 * вікна of a day are the uncovered bell bits between the first covered bit and the last — so both
 * questions the search asks millions of times a second are a few integer instructions. Two 32-bit
 * words, because that is what JavaScript's integers are: 64 distinct start times.
 */

export const GC_PLACE_ROOM = 0;
export const GC_PLACE_ABSTRACT_HERE = 1;
export const GC_PLACE_ABSTRACT_NOWHERE = 2;
export const GC_PLACE_ONLINE = 3;

/** One class: what it needs, and where it sits (`day` < 0 = nowhere). */
export interface GcClass {
  movable: boolean;
  lecturers: number[];
  groups: number[];
  durationMinutes: number;
  /** Admissible placements in time. Empty for an immovable class. */
  slots: { day: number; timeIdx: number; parity: number }[];
  /** Admissible rooms; the single -1 of a class that is not held in a room. */
  rooms: Int32Array;
  /** `rooms` is every room of the faculty, so membership needs no scan. */
  anyRoom: boolean;
  placeKind: number;
  abstractRoom: number;
  /** Building of a class that is not in a room, -1 when it has none. */
  homeBuilding: number;
  students: number;
  day: number;
  timeIdx: number;
  parity: number;
  room: number;
  /** Start minute of the current placement; an immovable class may start off every known bell. */
  start: number;
}

export interface GcProblem {
  classes: GcClass[];
  nLecturers: number;
  nGroups: number;
  nRooms: number;
  /** Start minute of every bell, by the index `timeIdx` refers to. */
  bellStarts: number[];
  days: number[];
  roomBuilding: Int32Array;
  isFacultyRoom: Uint8Array;
  /** Ceiling on the students sharing an abstract room at once; -1 = none. */
  abstractCapacity: number[];
  /** MAX_CLASSES_PER_DAY, `[person * 8 + day]` and `[room * 8 + day]`; -1 = none. */
  personCap: Int32Array;
  roomCap: Int32Array;
  /** 1 where a room has a time rule on that day, `[room * 8 + day]` — everywhere else it is free. */
  roomHasTimeRule: Uint8Array;
  roomTimeAllowed: (room: number, day: number, start: number, end: number) => boolean;
  /** Minutes between two buildings, directed; ≤ 0 = nothing to cross. */
  travelBetween: (from: number, to: number) => number;
  /** Is there any journey in this problem at all? */
  travelKnown: boolean;
  abstractTravelMinutes: number;
  commuteMinutes: number;
  /** β₁…β₉ in the order of {@link GcCounters}. */
  weights: GcCounters;
}

/** The nine Π terms. */
export interface GcCounters {
  lecturerConflicts: number;
  groupConflicts: number;
  roomConflicts: number;
  groupTravel: number;
  lecturerTravel: number;
  abstractRoomOverflow: number;
  lecturerWindows: number;
  groupWindows: number;
  mixedOnlineDays: number;
}

export interface GcOptions {
  /** Absolute, in `Date.now()` milliseconds. */
  deadline: number;
  /** A bound below 10⁹ makes the run a function of the seed alone: the temperature then follows the
   *  candidates spent instead of the clock, and `deadline` is only a safety net. */
  maxCandidates: number;
  /** Starting temperature as a fraction of the constructed objective, and final over starting. */
  startTemperature: number;
  cooling: number;
  /** Ruin sizes: from `ruinMin` classes to `ruinScale`·√(movable classes). */
  ruinMin: number;
  ruinScale: number;
  /** Share of ruins that take the two-day closure. */
  twoDayShare: number;
  /** Share of ruins aimed at an unplaced class while there is one. */
  rescueShare: number;
  /** How often a seed comes from a defective day rather than from anywhere. */
  hotShare: number;
  hotRefresh: number;
  permutationSize: number;
  roomSample: number;
  roomScanFullBelow: number;
}

/** The incumbent, as the arrays a caller can turn into assignments. */
export interface GcSchedule {
  day: Int16Array;
  timeIdx: Int32Array;
  room: Int32Array;
  parity: Int8Array;
}

export interface GcProgress {
  candidates: number;
  counters: GcCounters;
  hard: number;
  objective: number;
  unplaced: number;
  /** Candidates since the incumbent last improved. */
  stagnation: number;
}

export interface GcResult extends GcProgress {
  best: GcSchedule;
  /** (candidates, f) of the incumbent as it improved, thinned. */
  history: { iteration: number; objective: number }[];
}

const DAY = 8;
/** Scan-ordering prices: a clash is never preferred to a gap, an impossible walk sits between. */
const CLASH = 1e9;
const TRAVEL = 1e7;
const INFEASIBLE = 1e18;
/** Once a scan holds a placement cheaper than this, one with any clash at all has lost, so it need not be
 *  counted how many it has. */
const CLASH_LOSES = 0.5 * CLASH;
/** The longest break, in minutes, that still leaves two consecutive classes one block. */
const BLOCK_BREAK = 40;

const OP_RUIN = 0, OP_REPACK = 1, OP_PERMUTE = 2, OP_COUNT = 4;   // the fourth is the block shift

const SEL_UNIFORM = 0, SEL_RELATED = 1, SEL_BUCKET = 2, SEL_GAPS = 3, SEL_DAY = 4, SEL_COMMUNITY = 5,
      SEL_TWO_DAYS = 6;

function popcount(v: number): number {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const weeksMeet = (a: number, b: number): boolean => a === 0 || b === 0 || a === b;

/**
 * Runs the search and returns the best timetable it saw.
 *
 * `onTick` is called a few times a second with the state of the incumbent; `currentBest` inside it
 * hands over the timetable itself, for the caller that has to be able to stop at any moment.
 */
export function runGcAlns(
  p: GcProblem,
  o: GcOptions,
  rnd: () => number,
  onTick: (s: GcProgress, phase: 'CONSTRUCT' | 'SEARCH', best: GcSchedule) => void,
  shouldStop: () => boolean
): GcResult {
  const V = p.classes.length;
  const nPeople = p.nLecturers + p.nGroups;
  const nAbstract = p.abstractCapacity.length;
  const ROOMS = nPeople * DAY;
  const ABSTRACT = ROOMS + p.nRooms * DAY;
  const BUCKETS = ABSTRACT + nAbstract * DAY;
  const below = (n: number): number => (rnd() * n) | 0;

  // ── the time axis ─────────────────────────────────────────────────────────
  const axis = [...new Set([
    ...p.bellStarts,
    ...p.classes.filter((c) => c.day >= 0 && c.start >= 0).map((c) => c.start)
  ])].sort((a, b) => a - b);
  if (axis.length > 64) {
    throw new Error(`Замало розрядів для осі часу: ${axis.length} різних часів початку, підтримується 64`);
  }
  const bells = new Set(p.bellStarts);
  let bellLo = 0, bellHi = 0;
  axis.forEach((m, k) => { if (bells.has(m)) { if (k < 32) bellLo |= 1 << k; else bellHi |= 1 << (k - 32); } });
  const bitsOf = (start: number, end: number): [number, number] => {
    let lo = 0, hi = 0;
    for (let k = 0; k < axis.length; k++) {
      if (axis[k] < start || axis[k] >= end) continue;
      if (k < 32) lo |= 1 << k; else hi |= 1 << (k - 32);
    }
    return [lo, hi];
  };

  /** Idle bells of a day whose classes cover (lo, hi): bells inside the hull that nothing covers. */
  function windows(lo: number, hi: number): number {
    if (hi === 0) {
      if (lo === 0) return 0;
      const hull = (-1 << (31 - Math.clz32(lo & -lo))) & (-1 >>> Math.clz32(lo));
      return popcount(hull & ~lo & bellLo);
    }
    const hullHi = (lo !== 0 ? -1 : -1 << (31 - Math.clz32(hi & -hi))) & (-1 >>> Math.clz32(hi));
    let n = popcount(hullHi & ~hi & bellHi);
    if (lo !== 0) n += popcount((-1 << (31 - Math.clz32(lo & -lo))) & ~lo & bellLo);
    return n;
  }

  // ── classes, flattened ────────────────────────────────────────────────────
  const movable: number[] = [];
  const isMovable = new Uint8Array(V);
  const duration = new Int32Array(V);
  const kind = new Uint8Array(V);
  const abstractOf = new Int32Array(V);
  const home = new Int32Array(V);
  const students = new Int32Array(V);
  const day = new Int16Array(V);
  const timeIdx = new Int32Array(V);
  const parity = new Int8Array(V);
  const room = new Int32Array(V);
  const building = new Int32Array(V);
  const start = new Int32Array(V);
  const end = new Int32Array(V);
  const maskLo = new Int32Array(V);
  const maskHi = new Int32Array(V);

  // Slots, decoded once: the scan reads five numbers per candidate and must not unpack any of them.
  const slotFrom = new Int32Array(V + 1);
  {
    let n = 0;
    p.classes.forEach((c, i) => { slotFrom[i] = n; n += c.slots.length; });
    slotFrom[V] = n;
  }
  const slotDay = new Int8Array(slotFrom[V]);
  const slotTime = new Int16Array(slotFrom[V]);
  const slotParity = new Int8Array(slotFrom[V]);
  const slotLo = new Int32Array(slotFrom[V]);
  const slotHi = new Int32Array(slotFrom[V]);
  const maskCache = new Map<number, [number, number]>();
  const maskAt = (t: number, minutes: number): [number, number] => {
    const key = t * 2000 + minutes;
    let m = maskCache.get(key);
    if (!m) { m = bitsOf(p.bellStarts[t], p.bellStarts[t] + minutes); maskCache.set(key, m); }
    return m;
  };

  /**
   * `peopleFrom`/`people`: every person of a class. The first `met[i]` of them have another class
   * somewhere in the problem; the rest cannot clash or have a gap, so only the per-day cap ever looks
   * at them.
   */
  const load = new Int32Array(nPeople);
  for (const c of p.classes) {
    for (const l of c.lecturers) load[l]++;
    for (const g of c.groups) load[p.nLecturers + g]++;
  }
  const peopleFrom = new Int32Array(V + 1);
  const met = new Int32Array(V);
  const peopleList: number[] = [];
  let hopeless = 0;
  for (let i = 0; i < V; i++) {
    const c = p.classes[i];
    const all = [...c.lecturers, ...c.groups.map((g) => p.nLecturers + g)];
    const busy = all.filter((e) => load[e] > 1);
    peopleFrom[i] = peopleList.length;
    met[i] = busy.length;
    peopleList.push(...busy, ...all.filter((e) => load[e] <= 1));

    isMovable[i] = c.movable ? 1 : 0;
    duration[i] = c.durationMinutes;
    kind[i] = c.placeKind;
    abstractOf[i] = c.abstractRoom;
    home[i] = c.homeBuilding;
    students[i] = c.students;
    day[i] = -1; timeIdx[i] = -1; room[i] = -1; parity[i] = c.parity; start[i] = -1; end[i] = -1;
    building[i] = c.placeKind === GC_PLACE_ROOM ? -1 : c.homeBuilding;
    if (c.movable) {
      movable.push(i);
      if (!c.slots.length || !c.rooms.length) hopeless++;
    }
    c.slots.forEach((s, k) => {
      const at = slotFrom[i] + k;
      slotDay[at] = s.day; slotTime[at] = s.timeIdx; slotParity[at] = s.parity;
      [slotLo[at], slotHi[at]] = maskAt(s.timeIdx, c.durationMinutes);
    });
  }
  peopleFrom[V] = peopleList.length;
  const people = Int32Array.from(peopleList);
  const isGroup = (e: number): boolean => e >= p.nLecturers;

  // ── buckets and their statistics ──────────────────────────────────────────
  const members: number[][] = Array.from({ length: BUCKETS }, () => []);
  const occ1Lo = new Int32Array(ABSTRACT), occ1Hi = new Int32Array(ABSTRACT);
  const occ2Lo = new Int32Array(ABSTRACT), occ2Hi = new Int32Array(ABSTRACT);
  const conflicts = new Int32Array(ABSTRACT);
  const travel = new Int32Array(ROOMS);
  const win1 = new Int32Array(ROOMS), win2 = new Int32Array(ROOMS);
  /** Online / in-a-place bits of a group's day: 1 and 2 in the numerator week, 4 and 8 in the other. */
  const kinds = new Uint8Array(ROOMS);
  const overflow = new Int32Array(BUCKETS - ABSTRACT);
  const isDirty = new Uint8Array(BUCKETS);
  const dirty: number[] = [];

  let lecConf = 0, grpConf = 0, roomConf = 0, lecTrav = 0, grpTrav = 0, over = 0;
  let lecHalves = 0, grpHalves = 0, mixHalves = 0;
  let unplaced = 0;

  function addStat(b: number, sign: number) {
    if (b < ROOMS) {
      const halves = sign * (win1[b] + win2[b]);
      if (b < p.nLecturers * DAY) {
        lecConf += sign * conflicts[b]; lecTrav += sign * travel[b]; lecHalves += halves;
      } else {
        grpConf += sign * conflicts[b]; grpTrav += sign * travel[b]; grpHalves += halves;
        const k = kinds[b];
        if ((k & 3) === 3) mixHalves += sign;
        if ((k & 12) === 12) mixHalves += sign;
      }
    } else if (b < ABSTRACT) {
      roomConf += sign * conflicts[b];
    } else {
      over += sign * overflow[b - ABSTRACT];
    }
  }

  /** Minutes the journey from class `a` to the later class `c` takes; 0 = nothing to cross. */
  function journey(kA: number, absA: number, bA: number, c: number): number {
    const kC = kind[c];
    if (kA === GC_PLACE_ONLINE || kC === GC_PLACE_ONLINE) return kA === kC ? 0 : p.commuteMinutes;
    if (absA >= 0 && absA === abstractOf[c]) return 0;
    if (kA === GC_PLACE_ABSTRACT_NOWHERE || kC === GC_PLACE_ABSTRACT_NOWHERE) return p.abstractTravelMinutes;
    const bC = building[c];
    if (bA < 0 || bC < 0 || bA === bC) return 0;
    return p.travelBetween(bA, bC);
  }
  function journeyBack(c: number, kA: number, absA: number, bA: number): number {
    const kC = kind[c];
    if (kA === GC_PLACE_ONLINE || kC === GC_PLACE_ONLINE) return kA === kC ? 0 : p.commuteMinutes;
    if (absA >= 0 && absA === abstractOf[c]) return 0;
    if (kA === GC_PLACE_ABSTRACT_NOWHERE || kC === GC_PLACE_ABSTRACT_NOWHERE) return p.abstractTravelMinutes;
    const bC = building[c];
    if (bA < 0 || bC < 0 || bA === bC) return 0;
    return p.travelBetween(bC, bA);
  }

  function overflowOf(b: number): number {
    const cap = p.abstractCapacity[((b - ABSTRACT) / DAY) | 0];
    const list = members[b];
    if (cap < 0 || list.length === 0) return 0;
    let n = 0;
    for (let week = 1; week <= 2; week++) {
      for (let x = 0; x < list.length; x++) {
        const a = list[x];
        if (parity[a] !== 0 && parity[a] !== week) continue;
        // One charge per distinct instant: two classes starting together describe one crowd.
        let seen = false;
        for (let k = 0; k < x && !seen; k++) {
          seen = start[list[k]] === start[a] && (parity[list[k]] === 0 || parity[list[k]] === week);
        }
        if (seen) continue;
        let total = 0, anyMovable = false;
        for (let y = 0; y < list.length; y++) {
          const c = list[y];
          if (parity[c] !== 0 && parity[c] !== week) continue;
          if (start[c] > start[a] || end[c] <= start[a]) continue;
          total += students[c];
          if (isMovable[c]) anyMovable = true;
        }
        if (anyMovable && total > cap) n++;
      }
    }
    return n;
  }

  function recompute(b: number) {
    if (b >= ABSTRACT) { overflow[b - ABSTRACT] = overflowOf(b); return; }
    const list = members[b];
    const person = b < ROOMS;
    const wantTravel = person && p.travelKnown;
    let conf = 0, trav = 0, lo1 = 0, hi1 = 0, lo2 = 0, hi2 = 0, k = 0;
    for (let x = 0; x < list.length; x++) {
      const a = list[x];
      const pa = parity[a];
      if (pa !== 2) { lo1 |= maskLo[a]; hi1 |= maskHi[a]; }
      if (pa !== 1) { lo2 |= maskLo[a]; hi2 |= maskHi[a]; }
      const bit = kind[a] === GC_PLACE_ONLINE ? 1 : 2;
      if (pa !== 2) k |= bit;
      if (pa !== 1) k |= bit << 2;
      for (let y = x + 1; y < list.length; y++) {
        const c = list[y];
        // A pair neither of whose classes may move is nobody's to repair, in any run.
        if (!isMovable[a] && !isMovable[c]) continue;
        if (!weeksMeet(pa, parity[c])) continue;
        if ((maskLo[a] & maskLo[c]) !== 0 || (maskHi[a] & maskHi[c]) !== 0) { conf++; continue; }
        if (!wantTravel) continue;
        const first = start[a] <= start[c] ? a : c, last = first === a ? c : a;
        const need = journey(kind[first], abstractOf[first], building[first], last);
        if (need > 0 && start[last] - end[first] < need) trav++;
      }
    }
    conflicts[b] = conf;
    occ1Lo[b] = lo1; occ1Hi[b] = hi1; occ2Lo[b] = lo2; occ2Hi[b] = hi2;
    if (!person) return;
    travel[b] = trav;
    win1[b] = windows(lo1, hi1);
    win2[b] = windows(lo2, hi2);
    kinds[b] = k;
  }

  function touch(b: number) {
    if (isDirty[b]) return;
    isDirty[b] = 1;
    dirty.push(b);
    addStat(b, -1);
  }
  function flush() {
    for (let k = 0; k < dirty.length; k++) {
      const b = dirty[k];
      recompute(b);
      addStat(b, 1);
      isDirty[b] = 0;
    }
    dirty.length = 0;
  }
  function drop(list: number[], i: number) {
    const at = list.indexOf(i);
    if (at < 0) return;
    list[at] = list[list.length - 1];
    list.length--;
  }

  /** Moves one class without bringing the counters back into step; `flush` does that. */
  function put(i: number, d: number, t: number, par: number, r: number, startAt = -1) {
    const was = day[i];
    const a = abstractOf[i];
    if (was >= 0) {
      for (let k = peopleFrom[i]; k < peopleFrom[i + 1]; k++) { const b = people[k] * DAY + was; touch(b); drop(members[b], i); }
      if (room[i] >= 0) { const b = ROOMS + room[i] * DAY + was; touch(b); drop(members[b], i); }
      if (a >= 0) { const b = ABSTRACT + a * DAY + was; touch(b); drop(members[b], i); }
      if (d < 0 && isMovable[i]) unplaced++;
    } else if (d >= 0 && isMovable[i]) {
      unplaced--;
    }
    day[i] = d; timeIdx[i] = t; parity[i] = par; room[i] = r;
    if (kind[i] === GC_PLACE_ROOM) building[i] = r >= 0 ? p.roomBuilding[r] : -1;
    if (d < 0) { start[i] = -1; end[i] = -1; maskLo[i] = 0; maskHi[i] = 0; return; }
    const from = startAt >= 0 ? startAt : p.bellStarts[t];
    start[i] = from; end[i] = from + duration[i];
    const m = t >= 0 ? maskAt(t, duration[i]) : bitsOf(from, end[i]);
    maskLo[i] = m[0]; maskHi[i] = m[1];
    for (let k = peopleFrom[i]; k < peopleFrom[i + 1]; k++) { const b = people[k] * DAY + d; touch(b); members[b].push(i); }
    if (r >= 0) { const b = ROOMS + r * DAY + d; touch(b); members[b].push(i); }
    if (a >= 0) { const b = ABSTRACT + a * DAY + d; touch(b); members[b].push(i); }
  }

  // ── the objective ─────────────────────────────────────────────────────────
  const W = p.weights;
  const hardNow = (): number => lecConf + grpConf + roomConf + grpTrav + lecTrav + over;
  const priced = (lw: number, gw: number, mx: number): number =>
    W.lecturerConflicts * lecConf * lecConf + W.groupConflicts * grpConf * grpConf
    + W.roomConflicts * roomConf * roomConf + W.groupTravel * grpTrav * grpTrav
    + W.lecturerTravel * lecTrav * lecTrav + W.abstractRoomOverflow * over * over
    + W.lecturerWindows * lw * lw + W.groupWindows * gw * gw + W.mixedOnlineDays * mx * mx;
  /** What the search descends: the averaged terms unrounded, so half a вікно is worth something. */
  const surrogate = (): number => priced(lecHalves / 2, grpHalves / 2, mixHalves / 2);
  /** f(σ) as it is reported. */
  const objective = (): number =>
    priced(Math.round(lecHalves / 2), Math.round(grpHalves / 2), Math.round(mixHalves / 2));
  const counters = (): GcCounters => ({
    lecturerConflicts: lecConf, groupConflicts: grpConf, roomConflicts: roomConf,
    groupTravel: grpTrav, lecturerTravel: lecTrav, abstractRoomOverflow: over,
    lecturerWindows: Math.round(lecHalves / 2), groupWindows: Math.round(grpHalves / 2),
    mixedOnlineDays: Math.round(mixHalves / 2)
  });
  let lambda = 1e6;
  /** What acceptance compares: f̃ plus a finite price on a violation, and eight of those on a class
   *  left out — which no Π term notices, so that without it dropping classes would look like progress. */
  const cost = (): number => surrogate() + lambda * (hardNow() + 8 * unplaced);

  // ── hard rules that are not clashes ───────────────────────────────────────
  /** Would one more class of this parity break a per-day cap here? Counted per calendar week. */
  function capExceeded(b: number, cap: number, self: number, par: number): boolean {
    let one = par !== 2 ? 1 : 0, two = par !== 1 ? 1 : 0;
    const list = members[b];
    for (let k = 0; k < list.length; k++) {
      if (list[k] === self) continue;
      const q = parity[list[k]];
      if (q !== 2) one++;
      if (q !== 1) two++;
    }
    return one > cap || two > cap;
  }
  function peopleCapOk(i: number, d: number, par: number): boolean {
    for (let k = peopleFrom[i]; k < peopleFrom[i + 1]; k++) {
      const b = people[k] * DAY + d;
      const cap = p.personCap[b];
      if (cap >= 0 && capExceeded(b, cap, i, par)) return false;
    }
    return true;
  }
  function roomOk(i: number, d: number, t: number, par: number, r: number): boolean {
    if (r < 0) return true;
    const at = r * DAY + d;
    if (p.roomHasTimeRule[at] && !p.roomTimeAllowed(r, d, p.bellStarts[t], p.bellStarts[t] + duration[i])) return false;
    return p.roomCap[at] < 0 || !capExceeded(ROOMS + at, p.roomCap[at], i, par);
  }
  /** Every such rule, asked again of a finished set: a cap is a property of the set, and k classes that
   *  each passed on their own can break it together. */
  function legal(set: number[]): boolean {
    for (let k = 0; k < set.length; k++) {
      const i = set[k];
      if (day[i] < 0) continue;
      if (!peopleCapOk(i, day[i], parity[i]) || !roomOk(i, day[i], timeIdx[i], parity[i], room[i])) return false;
    }
    return true;
  }

  // ── scoring a placement ───────────────────────────────────────────────────
  let priceLec = 1, priceGrp = 4, priceMix = 0;
  /**
   * Gap pricing. f squares its counters, so one more half вікно costs β·(Π + ¼): the more there are of
   * a kind, the dearer the next. Constant weights — what this scan used before — are that slope at
   * Π = 0 whatever Π is, and steer by an objective the timetable no longer has.
   */
  function priceGaps() {
    const unit = W.lecturerWindows * 0.5 || 1;
    priceLec = W.lecturerWindows * (lecHalves + 0.5) / unit;
    priceGrp = W.groupWindows * (grpHalves + 0.5) / unit;
    priceMix = W.mixedOnlineDays * (mixHalves + 0.5) / unit;
  }

  function peopleScore(i: number, d: number, par: number, lo: number, hi: number, best: number): number {
    let clashes = 0, gaps = 0;
    const w1 = par !== 2, w2 = par !== 1;
    const foe = kind[i] === GC_PLACE_ONLINE ? 2 : 1;
    const from = peopleFrom[i], to = from + met[i];
    for (let k = from; k < to; k++) {
      const e = people[k];
      const b = e * DAY + d;
      const a1 = occ1Lo[b], h1 = occ1Hi[b], a2 = occ2Lo[b], h2 = occ2Hi[b];
      // An empty intersection with the week's occupancy settles it without walking the bucket.
      if ((w1 && ((lo & a1) !== 0 || (hi & h1) !== 0)) || (w2 && ((lo & a2) !== 0 || (hi & h2) !== 0))) {
        if (best < CLASH_LOSES) return INFEASIBLE;
        const list = members[b];
        for (let q = 0; q < list.length; q++) {
          const c = list[q];
          if (c !== i && weeksMeet(par, parity[c]) && ((lo & maskLo[c]) !== 0 || (hi & maskHi[c]) !== 0)) clashes++;
        }
      }
      let delta = 0;
      if (w1) delta += windows(a1 | lo, h1 | hi) - win1[b];
      if (w2) delta += windows(a2 | lo, h2 | hi) - win2[b];
      if (isGroup(e)) {
        gaps += delta * priceGrp;
        const kd = kinds[b];
        if (kd !== 0) {
          if (w1 && (kd & 3) !== 3 && (kd & foe) !== 0) gaps += priceMix;
          if (w2 && (kd & 12) !== 12 && (kd & (foe << 2)) !== 0) gaps += priceMix;
        }
      } else {
        gaps += delta * priceLec;
      }
    }
    return CLASH * clashes + 0.5 * gaps;
  }
  function roomScore(i: number, d: number, par: number, lo: number, hi: number, r: number, best: number): number {
    if (r < 0) return 0;
    const b = ROOMS + r * DAY + d;
    if (!((par !== 2 && ((lo & occ1Lo[b]) !== 0 || (hi & occ1Hi[b]) !== 0))
       || (par !== 1 && ((lo & occ2Lo[b]) !== 0 || (hi & occ2Hi[b]) !== 0)))) return 0;
    if (best < CLASH_LOSES) return INFEASIBLE;
    let n = 0;
    const list = members[b];
    for (let q = 0; q < list.length; q++) {
      const c = list[q];
      if (c !== i && weeksMeet(par, parity[c]) && ((lo & maskLo[c]) !== 0 || (hi & maskHi[c]) !== 0)) n++;
    }
    return CLASH * n;
  }
  function travelScore(i: number, d: number, t: number, par: number, lo: number, hi: number, r: number): number {
    if (!p.travelKnown) return 0;
    const k = kind[i], a = abstractOf[i];
    const at = k === GC_PLACE_ROOM ? (r >= 0 ? p.roomBuilding[r] : -1) : home[i];
    const s = p.bellStarts[t], e = s + duration[i];
    let bad = 0;
    const from = peopleFrom[i], to = from + met[i];
    for (let q = from; q < to; q++) {
      const list = members[people[q] * DAY + d];
      for (let x = 0; x < list.length; x++) {
        const c = list[x];
        if (c === i || !weeksMeet(par, parity[c]) || (lo & maskLo[c]) !== 0 || (hi & maskHi[c]) !== 0) continue;
        if (s <= start[c]) {
          const need = journey(k, a, at, c);
          if (need > 0 && start[c] - e < need) bad++;
        } else {
          const need = journeyBack(c, k, a, at);
          if (need > 0 && s - end[c] < need) bad++;
        }
      }
    }
    return TRAVEL * bad;
  }

  let foundSlot = -1, foundRoom = -1;
  /**
   * The best placement of a lifted class, into `foundSlot`/`foundRoom`: every slot of its domain against
   * every room of it, or against `roomSample` random ones where the domain is the whole faculty and
   * `wide` is not asked for. It does not stop at a placement costing nothing — one that *fills* a вікно
   * costs less than nothing, and stopping early is how it gets passed over.
   */
  function scan(i: number, wide: boolean): boolean {
    const from = slotFrom[i], n = slotFrom[i + 1] - from;
    const rooms = p.classes[i].rooms;
    const R = rooms.length;
    if (n === 0 || R === 0) return false;
    const take = wide || R <= o.roomScanFullBelow ? R : Math.min(R, o.roomSample);
    const offset = below(R), first = below(n);
    let best = 1e300, capDay = -1, capPar = -1, capOk = false;
    foundSlot = -1;
    for (let k = 0; k < n; k++) {
      const s = from + (first + k) % n;
      const d = slotDay[s], par = slotParity[s];
      if (d !== capDay || par !== capPar) { capDay = d; capPar = par; capOk = peopleCapOk(i, d, par); }
      if (!capOk) continue;
      const lo = slotLo[s], hi = slotHi[s];
      const base = peopleScore(i, d, par, lo, hi, best);
      if (base >= best) continue;
      const t = slotTime[s];
      for (let m = 0; m < take; m++) {
        const r = rooms[(offset + m) % R];
        let score = base + roomScore(i, d, par, lo, hi, r, best);
        if (score >= best || !roomOk(i, d, t, par, r)) continue;
        score += travelScore(i, d, t, par, lo, hi, r);
        if (score >= best) continue;
        best = score;
        foundSlot = s; foundRoom = r;
        if (score <= base) break;   // no other room of this slot can do better
      }
    }
    return foundSlot >= 0;
  }
  function insertBest(i: number): boolean {
    priceGaps();
    if (!scan(i, false) && !scan(i, true)) return false;
    put(i, slotDay[foundSlot], slotTime[foundSlot], slotParity[foundSlot], foundRoom);
    flush();
    return true;
  }

  function hasSlot(i: number, d: number, t: number, par: number): boolean {
    for (let s = slotFrom[i]; s < slotFrom[i + 1]; s++) {
      if (slotTime[s] === t && slotDay[s] === d && slotParity[s] === par) return true;
    }
    return false;
  }
  function hasRoom(i: number, r: number): boolean {
    const c = p.classes[i];
    if (c.anyRoom) return r >= 0 && p.isFacultyRoom[r] === 1;
    return c.rooms.indexOf(r) >= 0;
  }

  // ── the candidate journal: (class, day, time, parity, room) as it was ─────
  const journal: number[] = [];
  const note = (i: number) => { journal.push(i, day[i], timeIdx[i], parity[i], room[i]); };
  function lift(i: number) { note(i); put(i, -1, -1, parity[i], -1); }
  function rollback() {
    for (let k = journal.length - 5; k >= 0; k -= 5) put(journal[k], journal[k + 1], journal[k + 2], journal[k + 3], journal[k + 4]);
    flush();
    journal.length = 0;
  }
  /** Where in the journal a class's original placement is, or -1. */
  function originAt(i: number): number {
    for (let k = 0; k < journal.length; k += 5) if (journal[k] === i) return k;
    return -1;
  }

  function shuffle(list: number[]) {
    for (let k = list.length - 1; k > 0; k--) {
      const j = below(k + 1);
      const v = list[k]; list[k] = list[j]; list[j] = v;
    }
  }
  const stamp = new Int32Array(V);
  let stampNow = 0;
  /** Removes repeats, keeping first occurrences. */
  function unique(list: number[]) {
    stampNow++;
    let n = 0;
    for (let k = 0; k < list.length; k++) {
      if (stamp[list[k]] === stampNow) continue;
      stamp[list[k]] = stampNow;
      list[n++] = list[k];
    }
    list.length = n;
  }

  // ── communities of the conflict graph ─────────────────────────────────────
  /** Label propagation on classes ↔ people: groups of classes that genuinely contend with each other. */
  const clusters: number[][] = (() => {
    const label = new Int32Array(V).fill(-1);
    movable.forEach((i, k) => { label[i] = k; });
    const of: number[][] = Array.from({ length: nPeople }, () => []);
    for (const i of movable) for (let k = peopleFrom[i]; k < peopleFrom[i + 1]; k++) of[people[k]].push(i);
    const labelE = new Int32Array(nPeople).fill(-1);
    const tally = new Map<number, number>();
    const plurality = (): number => {
      let best = -1, n = 0;
      for (const [v, c] of tally) if (c > n || (c === n && v < best)) { n = c; best = v; }
      return best;
    };
    for (let round = 0; round < 6; round++) {
      for (let e = 0; e < nPeople; e++) {
        if (!of[e].length) continue;
        tally.clear();
        for (const i of of[e]) tally.set(label[i], (tally.get(label[i]) ?? 0) + 1);
        labelE[e] = plurality();
      }
      for (const i of movable) {
        if (peopleFrom[i] === peopleFrom[i + 1]) continue;
        tally.clear();
        for (let k = peopleFrom[i]; k < peopleFrom[i + 1]; k++) tally.set(labelE[people[k]], (tally.get(labelE[people[k]]) ?? 0) + 1);
        label[i] = plurality();
      }
    }
    const by = new Map<number, number[]>();
    for (const i of movable) { const l = by.get(label[i]); if (l) l.push(i); else by.set(label[i], [i]); }
    return [...by.values()];
  })();

  // ── where the defects are ─────────────────────────────────────────────────
  const hot: number[] = [], warm: number[] = [], missing: number[] = [];
  function refreshLists() {
    hot.length = 0; warm.length = 0; missing.length = 0;
    const take = (b: number, into: number[]) => { for (const i of members[b]) if (isMovable[i]) into.push(i); };
    const broken = hardNow() > 0;
    for (let b = 0; b < BUCKETS; b++) {
      if (members[b].length === 0) continue;
      if (broken && (b < ABSTRACT ? conflicts[b] > 0 || (b < ROOMS && travel[b] > 0) : overflow[b - ABSTRACT] > 0)) take(b, hot);
      if (b < ROOMS && (win1[b] > 0 || win2[b] > 0
          || (b >= p.nLecturers * DAY && ((kinds[b] & 3) === 3 || (kinds[b] & 12) === 12)))) take(b, warm);
    }
    unique(hot);
    unique(warm);
    if (unplaced > hopeless) {
      for (const i of movable) if (day[i] < 0 && slotFrom[i + 1] > slotFrom[i] && p.classes[i].rooms.length) missing.push(i);
    }
  }
  function pick(): number {
    const list = hardNow() > 0 ? hot : warm;
    return list.length > 0 && rnd() < o.hotShare ? list[below(list.length)] : movable[below(movable.length)];
  }
  const pickWarm = (): number => (warm.length ? warm[below(warm.length)] : pick());
  const pickPerson = (i: number): number => (met[i] === 0 ? -1 : people[peopleFrom[i] + below(met[i])]);

  // ── what to lift ──────────────────────────────────────────────────────────
  const victims: number[] = [], own: number[] = [], others: number[] = [], lifted: number[] = [];
  const takeMovable = (b: number, into: number[]) => {
    const list = members[b];
    for (let k = 0; k < list.length; k++) if (isMovable[list[k]]) into.push(list[k]);
  };

  /**
   * The closure of a person's вікно: everything that person teaches or attends on the seed's day — and,
   * in the two-day form, on another of their days — plus what everyone they meet there has on the same
   * days, sampled down to `size`.
   *
   * A gap in one lecturer's Tuesday is usually held open by the groups in front of them, whose Tuesdays
   * are packed against other lecturers. Lifting any one of the three puts every class back where it was;
   * lifting all three is what lets the day be repacked, and two days is what lets a class leave it.
   */
  function selectClosure(twoDays: boolean, size: number): boolean {
    victims.length = 0;
    const seed = pickWarm();
    const d1 = day[seed];
    if (d1 < 0) return false;
    const e = pickPerson(seed);
    if (e < 0) { victims.push(seed); return true; }
    let d2 = d1;
    if (twoDays) {
      let n = 0;
      for (const d of p.days) if (d !== d1 && members[e * DAY + d].length > 0 && below(++n) === 0) d2 = d;
    }
    own.length = 0; others.length = 0;
    for (let q = 0; q < (d2 === d1 ? 1 : 2); q++) {
      const d = q === 0 ? d1 : d2;
      const list = members[e * DAY + d];
      for (let k = 0; k < list.length; k++) {
        const m = list[k];
        if (isMovable[m]) own.push(m);
        for (let f = peopleFrom[m]; f < peopleFrom[m] + met[m]; f++) if (people[f] !== e) takeMovable(people[f] * DAY + d, others);
      }
    }
    shuffle(own);
    for (let k = 0; k < own.length && victims.length < size; k++) victims.push(own[k]);
    if (victims.length < size) {
      unique(others);
      shuffle(others);
      stampNow++;
      for (let k = 0; k < own.length; k++) stamp[own[k]] = stampNow;
      for (let k = 0; k < others.length && victims.length < size; k++) if (stamp[others[k]] !== stampNow) victims.push(others[k]);
    }
    return victims.length > 0;
  }

  /** While a class has no place at all: that class, and what its people have on one day of its domain —
   *  a day held at MAX_CLASSES_PER_DAY admits nothing until something leaves it. */
  function selectRescue(size: number): boolean {
    others.length = 0;
    for (let k = 0; k < missing.length; k++) if (day[missing[k]] < 0) others.push(missing[k]);
    if (!others.length) return false;
    const u = others[below(others.length)];
    const d = slotDay[slotFrom[u] + below(slotFrom[u + 1] - slotFrom[u])];
    others.length = 0;
    for (let f = peopleFrom[u]; f < peopleFrom[u + 1]; f++) takeMovable(people[f] * DAY + d, others);
    unique(others);
    shuffle(others);
    victims.length = 0;
    victims.push(u);
    for (let k = 0; k < others.length && victims.length < Math.max(2, size); k++) victims.push(others[k]);
    return true;
  }

  function selectVictims(selector: number, size: number): boolean {
    if (selector === SEL_DAY || selector === SEL_TWO_DAYS) return selectClosure(selector === SEL_TWO_DAYS, size);
    victims.length = 0;
    if (selector === SEL_UNIFORM) {
      for (let k = 0; k < size; k++) victims.push(movable[below(movable.length)]);
    } else if (selector === SEL_RELATED) {
      const seed = pick();
      victims.push(seed);
      for (let f = peopleFrom[seed]; f < peopleFrom[seed] + met[seed]; f++) for (const d of p.days) takeMovable(people[f] * DAY + d, victims);
    } else if (selector === SEL_BUCKET) {
      const seed = pick();
      if (day[seed] < 0) return false;
      const e = pickPerson(seed);
      if (e < 0) victims.push(seed); else takeMovable(e * DAY + day[seed], victims);
    } else if (selector === SEL_COMMUNITY) {
      const c = clusters[below(clusters.length)];
      if (c.length > 4 * size) for (let k = 0; k < size; k++) victims.push(c[below(c.length)]);
      else for (let k = 0; k < c.length; k++) victims.push(c[k]);
    } else {
      const seed = pickWarm();
      if (day[seed] < 0) return false;
      for (let f = peopleFrom[seed]; f < peopleFrom[seed] + met[seed]; f++) {
        const b = people[f] * DAY + day[seed];
        if (win1[b] > 0 || win2[b] > 0) takeMovable(b, victims);
      }
    }
    unique(victims);
    if (victims.length > size) { shuffle(victims); victims.length = size; }
    return victims.length > 0;
  }

  // ── putting it back ───────────────────────────────────────────────────────
  /** Most people first — the fewest bells everyone is free at — but a class that came in unplaced
   *  before any of them. A class nothing will take goes back where it was. */
  function recreate(list: number[]) {
    shuffle(list);
    const rank = (i: number): number => (missing.length && journal[originAt(i) + 1] < 0 ? 1e6 : met[i]);
    list.sort((a, b) => rank(b) - rank(a));
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      if (insertBest(i)) continue;
      const at = originAt(i);
      if (at >= 0) { put(i, journal[at + 1], journal[at + 2], journal[at + 3], journal[at + 4]); flush(); }
    }
  }

  const pair = [0, 0];
  /** Exact pairwise exchanges under the true surrogate, over at most 48 pairs. */
  function refinePairs(list: number[], rounds: number) {
    let budget = 48;
    for (let round = 0; round < rounds && budget > 0; round++) {
      let changed = false;
      for (let a = 0; a < list.length && budget > 0; a++) {
        for (let b = a + 1; b < list.length && budget > 0; b++) {
          budget--;
          const x = list[a], y = list[b];
          if (day[x] < 0 || day[y] < 0) continue;
          const xd = day[x], xt = timeIdx[x], xp = parity[x], xr = room[x];
          const yd = day[y], yt = timeIdx[y], yp = parity[y], yr = room[y];
          if (!hasSlot(x, yd, yt, yp) || !hasSlot(y, xd, xt, xp) || !hasRoom(x, yr) || !hasRoom(y, xr)) continue;
          const before = cost();
          put(x, yd, yt, yp, yr);
          put(y, xd, xt, xp, xr);
          flush();
          pair[0] = x; pair[1] = y;
          if (cost() < before - 1e-9 && legal(pair)) {
            journal.push(x, xd, xt, xp, xr, y, yd, yt, yp, yr);
            changed = true;
          } else {
            put(x, xd, xt, xp, xr);
            put(y, yd, yt, yp, yr);
            flush();
          }
        }
      }
      if (!changed) break;
    }
  }

  // ── operators ─────────────────────────────────────────────────────────────
  const ruinMin = Math.max(2, o.ruinMin);
  const ruinMax = Math.max(ruinMin + 1, Math.round(o.ruinScale * Math.sqrt(movable.length)));

  function opRuin(): boolean {
    const size = ruinMin + below(ruinMax - ruinMin + 1);
    let ok = missing.length > 0 && rnd() < o.rescueShare && selectRescue(size);
    if (!ok) ok = selectVictims(rnd() < o.twoDayShare ? SEL_TWO_DAYS : below(6), size);
    if (!ok) return false;
    for (let k = 0; k < victims.length; k++) lift(victims[k]);
    flush();
    recreate(victims);
    return legal(victims);
  }
  function opRepack(): boolean {
    if (!selectVictims(SEL_BUCKET, 16)) return false;
    for (let k = 0; k < victims.length; k++) lift(victims[k]);
    flush();
    recreate(victims);
    refinePairs(victims, 1);
    return legal(victims);
  }
  /** Which permutation of the placements these classes hold between them is best? An assignment problem
   *  once all of them are lifted, solved exactly; `refinePairs` repairs what the relaxation ignored. */
  function opPermute(): boolean {
    if (!selectVictims(rnd() < 0.35 ? SEL_COMMUNITY : SEL_GAPS, Math.max(2, o.permutationSize))) return false;
    const n = victims.length;
    if (n < 2) return false;
    for (let k = 0; k < n; k++) if (day[victims[k]] < 0) return false;
    for (let k = 0; k < n; k++) lift(victims[k]);
    flush();
    priceGaps();
    const m = new Float64Array(n * n).fill(INFEASIBLE);
    for (let r = 0; r < n; r++) {
      const i = victims[r];
      for (let q = 0; q < n; q++) {
        const d = journal[q * 5 + 1], t = journal[q * 5 + 2], par = journal[q * 5 + 3], rm = journal[q * 5 + 4];
        if (!hasSlot(i, d, t, par) || !hasRoom(i, rm) || !peopleCapOk(i, d, par) || !roomOk(i, d, t, par, rm)) continue;
        const [lo, hi] = maskAt(t, duration[i]);
        m[r * n + q] = peopleScore(i, d, par, lo, hi, INFEASIBLE) + roomScore(i, d, par, lo, hi, rm, INFEASIBLE) + travelScore(i, d, t, par, lo, hi, rm);
      }
    }
    const to = assign(m, n);
    let identity = true;
    for (let r = 0; r < n; r++) {
      if (m[r * n + to[r]] >= INFEASIBLE) return false;
      if (to[r] !== r) identity = false;
    }
    // Putting everybody back costs exactly zero, is always accepted, and would be most of what it did.
    if (identity) return false;
    for (let r = 0; r < n; r++) { const q = to[r] * 5; put(victims[r], journal[q + 1], journal[q + 2], journal[q + 3], journal[q + 4]); }
    flush();
    if (!legal(victims)) return false;
    refinePairs(victims, 3);
    return true;
  }
  /** Slides the block of classes on one side of a вікно one bell towards it, then lifts and re-inserts
   *  whoever it landed on. Moving only the class next to a gap moves the gap to its other side. */
  function opShift(): boolean {
    const src = warm.length ? warm : hot;
    if (!src.length) return false;
    const seed = src[below(src.length)];
    const d = day[seed];
    if (d < 0) return false;
    let e = -1, seen = 0;
    for (let f = peopleFrom[seed]; f < peopleFrom[seed] + met[seed]; f++) {
      const b = people[f] * DAY + d;
      if ((win1[b] > 0 || win2[b] > 0) && below(++seen) === 0) e = people[f];
    }
    if (e < 0) return false;
    const b = e * DAY + d;
    let week = 1 + below(2);
    if ((week === 1 ? win1[b] : win2[b]) === 0) week = 3 - week;
    const lo = week === 1 ? occ1Lo[b] : occ2Lo[b], hi = week === 1 ? occ1Hi[b] : occ2Hi[b];
    const covered = (k: number): boolean => ((k < 32 ? lo >>> k : hi >>> (k - 32)) & 1) === 1;
    let first = 0, last = axis.length - 1;
    while (!covered(first)) first++;
    while (!covered(last)) last--;
    let gap = -1, n = 0;
    for (let k = first; k <= last; k++) if (!covered(k) && bells.has(axis[k]) && below(++n) === 0) gap = axis[k];
    if (gap < 0) return false;

    const earlier = rnd() < 0.5;   // the block after the gap moves earlier, or the one before it later
    own.length = 0;
    for (const m of members[b]) if (parity[m] === 0 || parity[m] === week) own.push(m);
    own.sort((x, y) => (earlier ? start[x] - start[y] : start[y] - start[x]) || x - y);
    victims.length = 0;
    let edge = -1;
    for (const m of own) {
      if (earlier ? start[m] < gap : start[m] >= gap) continue;
      if (edge >= 0 && (earlier ? start[m] > edge + BLOCK_BREAK : end[m] + BLOCK_BREAK < edge)) break;
      if (!isMovable[m]) break;
      victims.push(m);
      edge = earlier ? end[m] : start[m];
    }
    let moved = false;
    for (const m of victims) {
      let to = -1, toStart = 0;
      for (let s = slotFrom[m]; s < slotFrom[m + 1]; s++) {
        if (slotDay[s] !== d || slotParity[s] !== parity[m]) continue;
        const at = p.bellStarts[slotTime[s]];
        if (earlier ? at < start[m] && (to < 0 || at > toStart) : at > start[m] && (to < 0 || at < toStart)) { to = slotTime[s]; toStart = at; }
      }
      if (to < 0) break;
      let r = room[m];
      if (!roomOk(m, d, to, parity[m], r)) {
        const rooms = p.classes[m].rooms;
        let found = -2;
        for (let k = 0; k < Math.min(rooms.length, 12) && found === -2; k++) {
          const c = rooms[below(rooms.length)];
          if (roomOk(m, d, to, parity[m], c)) found = c;
        }
        if (found === -2) break;
        r = found;
      }
      note(m);
      put(m, d, to, parity[m], r);
      moved = true;
    }
    if (!moved) return false;
    flush();
    stampNow++;
    own.length = 0;
    for (let k = 0; k < journal.length; k += 5) { own.push(journal[k]); stamp[journal[k]] = stampNow; }
    lifted.length = 0;
    const collect = (m: number, list: number[]) => {
      for (const x of list) {
        if (stamp[x] === stampNow || !isMovable[x] || !weeksMeet(parity[m], parity[x])) continue;
        if ((maskLo[m] & maskLo[x]) === 0 && (maskHi[m] & maskHi[x]) === 0) continue;
        stamp[x] = stampNow;
        lifted.push(x);
      }
    };
    for (const m of own) {
      for (let f = peopleFrom[m]; f < peopleFrom[m] + met[m]; f++) collect(m, members[people[f] * DAY + d]);
      if (room[m] >= 0) collect(m, members[ROOMS + room[m] * DAY + d]);
    }
    if (lifted.length) {
      for (const x of lifted) lift(x);
      flush();
      recreate(lifted);
    }
    return legal(own) && legal(lifted);
  }

  // ── the incumbent ─────────────────────────────────────────────────────────
  const best: GcSchedule = {
    day: new Int16Array(V), timeIdx: new Int32Array(V), room: new Int32Array(V), parity: new Int8Array(V)
  };
  const state: GcProgress = { candidates: 0, counters: counters(), hard: 0, objective: 0, unplaced: 0, stagnation: 0 };
  const history: { iteration: number; objective: number }[] = [];
  let improvements = 0;
  /** Lexicographic: fewest classes left out, then fewest violations, then f. */
  function noteIncumbent(force = false): boolean {
    const h = hardNow();
    if (!force && (unplaced > state.unplaced || (unplaced === state.unplaced && h > state.hard))) return false;
    const f = objective();
    if (!force && unplaced === state.unplaced && h === state.hard && f >= state.objective) return false;
    state.unplaced = unplaced; state.hard = h; state.objective = f;
    state.counters = counters();
    state.stagnation = 0;
    best.day.set(day); best.timeIdx.set(timeIdx); best.room.set(room); best.parity.set(parity);
    if ((improvements++ & 15) === 0) history.push({ iteration: state.candidates, objective: f });
    return true;
  }

  // ── construction: most constrained first ──────────────────────────────────
  unplaced = movable.length;
  for (let i = 0; i < V; i++) {
    const c = p.classes[i];
    if (!c.movable && c.day >= 0 && c.start >= 0) put(i, c.day, c.timeIdx, c.parity, c.room, c.start);
  }
  flush();
  const begun = Date.now();
  {
    const order = [...movable];
    shuffle(order);
    const options = (i: number): number => (slotFrom[i + 1] - slotFrom[i]) * p.classes[i].rooms.length;
    order.sort((a, b) => options(a) - options(b) || met[b] - met[a]);
    for (const i of order) {
      if (insertBest(i)) continue;
      // Every admissible place is closed by a cap or a room rule. If it already had one, keep it there
      // rather than leaving a hole the rest of the run would schedule into.
      const c = p.classes[i];
      if (c.day < 0 || c.timeIdx < 0 || (c.placeKind === GC_PLACE_ROOM && c.room < 0)) continue;
      if (!hasSlot(i, c.day, c.timeIdx, c.parity) || !peopleCapOk(i, c.day, c.parity) || !roomOk(i, c.day, c.timeIdx, c.parity, c.room)) continue;
      put(i, c.day, c.timeIdx, c.parity, c.room);
      flush();
    }
  }
  noteIncumbent(true);
  onTick(state, 'CONSTRUCT', best);

  // ── the search ────────────────────────────────────────────────────────────
  if (movable.length) {
    const s0 = Math.max(1, surrogate());
    lambda = Math.max(1e6, 0.02 * s0);
    const t0 = o.startTemperature * s0;
    let temperature = t0;
    const total = Math.max(1, o.deadline - begun);
    const counted = o.maxCandidates < 1e9;
    const weight = [1, 1, 1, 1];
    const reward = [0, 0, 0, 0], draws = [0, 0, 0, 0];
    let segment = 0, listAge = 0, step = 0, lastTick = 0;
    let current = cost();
    refreshLists();

    while (state.candidates < o.maxCandidates) {
      if (unplaced === hopeless && hardNow() === 0 && surrogate() <= 0) break;   // nothing left to find
      if ((step++ & 31) === 0) {
        const now = Date.now();
        if (now >= o.deadline || shouldStop()) break;
        // The temperature follows the share of the budget that is gone, not a count of candidates, so ten
        // seconds and two minutes both end cold — on this machine and on one a third as fast.
        temperature = t0 * Math.pow(o.cooling, counted ? state.candidates / o.maxCandidates : (now - begun) / total);
        if (now - lastTick > 120) { lastTick = now; onTick(state, 'SEARCH', best); }
      }

      let roll = rnd() * (weight[0] + weight[1] + weight[2] + weight[3]);
      let op = 0;
      while (op < OP_COUNT - 1 && (roll -= weight[op]) > 0) op++;
      draws[op]++;
      journal.length = 0;
      const applied = op === OP_RUIN ? opRuin() : op === OP_REPACK ? opRepack() : op === OP_PERMUTE ? opPermute() : opShift();
      if (!applied) { rollback(); continue; }

      state.candidates++;
      state.stagnation++;
      const after = cost();
      const delta = after - current;
      if (delta <= 0 || (delta < 40 * temperature && rnd() < Math.exp(-delta / temperature))) {
        current = after;
        reward[op] += noteIncumbent() ? 4 : delta < -1e-9 ? 1.5 : 0.3;
      } else {
        rollback();
      }

      // Operator weights: credit per draw, failed draws included.
      if (++segment >= 4000) {
        segment = 0;
        for (let k = 0; k < OP_COUNT; k++) {
          const w = 0.95 * weight[k] + 0.05 * (1 + 300 * reward[k] / Math.max(1, draws[k]));
          weight[k] = Math.min(40, Math.max(0.05, w));
          reward[k] = 0; draws[k] = 0;
        }
      }
      if (++listAge >= o.hotRefresh) { listAge = 0; refreshLists(); }
    }
  }
  return { ...state, best, history };
}

/** The Hungarian method on a row-major n×n matrix, O(n³): `out[row] = column` minimising the total. */
function assign(cost: Float64Array, n: number): number[] {
  const u = new Float64Array(n + 1), v = new Float64Array(n + 1);
  const row = new Int32Array(n + 1), way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    row[0] = i;
    let j0 = 0;
    const min = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = row[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const c = cost[(i0 - 1) * n + j - 1] - u[i0] - v[j];
        if (c < min[j]) { min[j] = c; way[j] = j0; }
        if (min[j] < delta) { delta = min[j]; j1 = j; }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) { u[row[j]] += delta; v[j] -= delta; } else min[j] -= delta;
      }
      j0 = j1;
    } while (row[j0] !== 0);
    do { const j1 = way[j0]; row[j0] = row[j1]; j0 = j1; } while (j0);
  }
  const out = new Array<number>(n).fill(0);
  for (let j = 1; j <= n; j++) if (row[j]) out[row[j] - 1] = j - 1;
  return out;
}
