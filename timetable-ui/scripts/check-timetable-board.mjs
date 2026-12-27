#!/usr/bin/env node
/**
 * Checks `timetable-board.ts` — what «Формування розкладу» tells a person — against the solver, and
 * against itself.
 *
 *     npm run check:board
 *
 * The two were written apart: the solver counts Π₁…Π₉ over its own buckets, the board finds problems
 * class by class and puts them in words. If they disagree, one of them is wrong, and the page would call
 * a slot green that the generator refuses. Small random timetables, some with room to spare and some crowded on
 * purpose so that something is always left broken, with every way a class can be held and every kind of constraint row.
 *
 *   1. The board's `measure()` equals the solver's own violations on the timetable the solver returns.
 *   2. The solver never breaks a rule the board can see.
 *   3. A slot judged clean makes no figure worse; one judged soft makes no *hard* figure worse. This is
 *      the promise the colours make.
 *   4. A clash is reported by both classes in it.
 */
import { loadSolver } from './timetable-bench/load-solver.mjs';
import { fileURLToPath } from 'node:url';

const src = (f) => fileURLToPath(new URL(`../src/app/${f}`, import.meta.url));
const { solveTimetable } = await loadSolver(src('timetable-solver.ts'));
const { TimetableBoard, toBell } = await loadSolver(src('timetable-board.ts'));

const ROUNDS = Number(process.argv[2] ?? 200);
const PARITY = { WEEKLY: 0, NUMERATOR: 1, DENOMINATOR: 2 };
const NAMES = ['WEEKLY', 'NUMERATOR', 'DENOMINATOR'];

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function instance(seed) {
  const r = random(seed);
  const int = (n) => Math.floor(r() * n);
  const some = (list, n) => [...list].sort(() => r() - 0.5).slice(0, n);
  const ids = (p, n) => Array.from({ length: n }, (_, i) => `${p}${i}`);
  const lecturers = ids('l', 6), groups = ids('g', 5), rooms = ids('r', 3), buildings = ids('b', 3);
  const classTimes = [
    ...['08:30', '10:10', '11:50', '13:30', '15:05'].map((startTime, i) => ({ id: `m${i}`, setId: 'main', ordinal: i + 1, startTime })),
    ...['09:00', '10:40', '12:20'].map((startTime, i) => ({ id: `s${i}`, setId: 'sport', ordinal: i + 1, startTime }))
  ];
  const rule = () => [
    { type: 'NOT_BEFORE', dayOfWeek: r() < 0.5 ? null : 1 + int(3), value: '10:00' },
    { type: 'NOT_AFTER', dayOfWeek: r() < 0.5 ? null : 1 + int(3), value: '15:00' },
    { type: 'MAX_CLASSES_PER_DAY', dayOfWeek: r() < 0.5 ? null : 1 + int(3), value: String(2 + int(2)) },
    { type: 'UNAVAILABLE', dayOfWeek: r() < 0.5 ? null : 1 + int(3), value: '11:00-12:30' }
  ][int(4)];
  const rules = (list) => new Map(list.filter(() => r() < 0.35).map((id) => [id, r() < 0.3 ? [rule(), { ...rule(), dayOfWeek: 2 }] : [rule()]]));
  const abstractRooms = [
    { id: 'a0', name: 'Спортзали', capacity: 40, buildingId: 'b1' }, { id: 'a1', name: 'База', capacity: null, buildingId: null }
  ];
  const held = () => {
    const x = r();
    return x < 0.12 ? { isOnline: true, abstractRoomId: null } : x < 0.4 ? { isOnline: false, abstractRoomId: r() < 0.7 ? 'a0' : 'a1' }
      : { isOnline: false, abstractRoomId: null };
  };
  const requirements = Array.from({ length: 10 + (seed % 4) * 8 }, (_, i) => ({
    key: `k${i}`, workloadId: `w${i}`, entryId: null, courseName: `К${i}`, hourType: '', durationHours: r() < 0.15 ? 3 : 2,
    classStartTimeSetId: r() < 0.2 ? 'sport' : 'main', lecturerIds: some(lecturers, r() < 0.2 ? 2 : 1),
    groupIds: some(groups, 1 + int(2)), roomIds: r() < 0.5 ? some(rooms, 2) : [], ...held(), studentsCount: 25,
    isBiweekly: r() < 0.3, current: null, locked: false
  }));
  const fixedEntries = Array.from({ length: 6 }, (_, i) => {
    const h = held();
    return {
      id: `x${i}`, dayOfWeek: 1 + int(3), weekParity: NAMES[int(3)], startTime: classTimes[int(8)].startTime, durationHours: 2,
      lecturerIds: some(lecturers, 1), groupIds: some(groups, 1), roomId: h.isOnline || h.abstractRoomId ? null : rooms[int(3)],
      ...h, studentsCount: 25
    };
  });
  const buildingTravel = new Map();
  for (const a of buildings) for (const b of buildings) if (a !== b && r() < 0.8) buildingTravel.set(`${a}>${b}`, 10 + int(40));
  return {
    requirements, fixedEntries, classTimes, rooms, academicHourMinutes: 40, days: [1, 2, 3],
    lecturerConstraints: rules(lecturers), groupConstraints: rules(groups), roomConstraints: rules(rooms),
    roomBuilding: new Map(rooms.slice(0, 2).map((id, i) => [id, buildings[i]])), buildingTravel, abstractRooms,
    abstractRoomTravelMinutes: 60, universityCommuteMinutes: 80
  };
}

function boardOf(p, assignments) {
  const at = new Map(assignments.map((a) => [a.key, a.placement]));
  const start = new Map(p.classTimes.map((t) => [t.id, toBell(t).start]));
  const shape = (x) => ({
    lecturerIds: x.lecturerIds, groupIds: x.groupIds, abstractRoomId: x.abstractRoomId, isOnline: x.isOnline,
    studentsCount: x.studentsCount, durationMinutes: x.durationHours * p.academicHourMinutes, hourType: ''
  });
  const label = (list) => new Map(list.map((id) => [id, id]));
  return new TimetableBoard([
    ...p.requirements.map((q) => {
      const a = at.get(q.key);
      return {
        ...shape(q), key: q.key, external: false, title: q.courseName, setId: q.classStartTimeSetId, roomIds: q.roomIds,
        isBiweekly: q.isBiweekly,
        placement: a ? { day: a.dayOfWeek, start: start.get(a.classStartTimeId), roomId: a.roomId, parity: PARITY[a.weekParity] } : null
      };
    }),
    ...p.fixedEntries.map((e) => ({
      ...shape(e), key: `external:${e.id}`, external: true, title: e.id, setId: '', roomIds: [], isBiweekly: false,
      placement: { day: e.dayOfWeek, start: toBell(e).start, roomId: e.roomId, parity: PARITY[e.weekParity] }
    }))
  ], {
    ...p, bells: p.classTimes.map(toBell), facultyRoomIds: p.rooms,
    names: { lecturer: label(['l0', 'l1', 'l2', 'l3', 'l4', 'l5']), group: label(['g0', 'g1', 'g2', 'g3', 'g4']), room: label(p.rooms) }
  });
}

const HARD = ['lecturerConflicts', 'groupConflicts', 'roomConflicts', 'groupTravel', 'lecturerTravel', 'abstractRoomOverflow', 'brokenRules'];
const SOFT = ['lecturerWindows', 'groupWindows', 'mixedOnlineDays'];
let failures = 0;
const fail = (seed, what) => { if (failures++ < 20) console.error(`seed ${seed}: ${what}`); };
const seen = Object.fromEntries([...HARD, ...SOFT].map((k) => [k, 0]));
let judged = 0, clean = 0, soft = 0;

for (let seed = 1; seed <= ROUNDS; seed++) {
  const p = instance(seed);
  // Too few candidates to finish the job: a timetable with nothing wrong in it would check nothing.
  const result = solveTimetable(p, { maxIterations: 40, timeLimitMs: 5000, seed });
  const board = boardOf(p, result.assignments);
  const before = board.measure();
  for (const [k, v] of Object.entries(result.violations)) {
    seen[k] += v;
    if (before[k] !== v) fail(seed, `${k}: the board counts ${before[k]}, the solver ${v}`);
  }
  if (before.brokenRules) fail(seed, `the solver broke ${before.brokenRules} rule(s) the board sees`);

  const r = random(seed * 31);
  for (const c of board.classes.filter((x) => !x.external)) {
    for (const i of board.check(c.key)) {
      if (i.kind !== 'CLASH' || i.otherKey.startsWith('external:')) continue;
      const back = board.check(i.otherKey).some((j) => j.kind === 'CLASH' && j.otherKey === c.key && j.subjectKind === i.subjectKind);
      if (!back) fail(seed, `${c.key} clashes with ${i.otherKey}, which does not know it`);
    }
    if (r() > 0.4) continue;
    const parity = c.isBiweekly ? 1 + Math.floor(r() * 2) : 0;
    for (const s of board.slots(c.key, parity, r() < 0.5 ? null : c.placement?.roomId ?? null)) {
      judged++;
      const after = board.with(new Map([[c.key, s.placement]])).measure();
      const worse = (keys) => keys.filter((k) => after[k] > before[k]);
      if (s.severity !== 'hard' && worse(HARD).length) fail(seed, `${c.key} → ${s.day}:${s.start} is ${s.severity ?? 'clean'}, yet worsens ${worse(HARD)}`);
      if (!s.severity) { clean++; if (worse(SOFT).length) fail(seed, `${c.key} → ${s.day}:${s.start} is clean, yet worsens ${worse(SOFT)}`); }
      else if (s.severity === 'soft') soft++;
    }
  }
}

console.log(`${ROUNDS} timetables, ${judged} slots judged (${clean} clean, ${soft} soft).`);
console.log('Violations met:', Object.entries(seen).map(([k, v]) => `${k} ${v}`).join(', '));
if (failures) { console.error(`\n${failures} disagreement(s).`); process.exit(1); }
console.log('The board and the solver agree, and no colour promises more than it keeps.');
