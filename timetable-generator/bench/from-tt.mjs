#!/usr/bin/env node
// Converts an instance of the dissertation's package (`tt-instance 1`, written by its generator of
// LNU-shaped faculties) into a timetable-bench archive {meta, problem, hidden}, so this solver and the
// browser's can be measured on it with the same independent validator as on everything else.
//
//   node bench/from-tt.mjs --out bench/instances-lnu path/to/Thesis/code/data/gc/test/*.tt
//
// `FILE.planted`, the feasible schedule the instance was built around, has to lie beside `FILE.tt`.
//
// The .tt format gives every class its own list of admissible (day, bell, parity) slots; a SolverProblem has
// bells, days and per-subject rules instead.  The difference is carried exactly by one *domain subject* per
// class: a synthetic lecturer who teaches nothing else and is UNAVAILABLE at every bell the class may not
// take.  With a single class that subject has no clash, no journey and no window, so no Π term changes; the
// script re-derives every domain from the result and refuses an instance whose domains differ.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const VALIDATE = process.env.VALIDATE ?? join(here, '../../timetable-ui/scripts/timetable-bench/validate.mjs');
const { validate } = await import(VALIDATE);

const args = process.argv.slice(2);
let out = 'bench/instances-lnu';
const files = [];
for (let i = 0; i < args.length; i++) { if (args[i] === '--out') out = args[++i]; else files.push(args[i]); }
mkdirSync(out, { recursive: true });

const HOUR = 40;
const PARITY = ['WEEKLY', 'NUMERATOR', 'DENOMINATOR'];
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function parse(text) {
  const tok = text.split(/\s+/); let p = 0;
  const next = () => tok[p++]; const num = () => Number(tok[p++]);
  const expect = (k) => { const t = next(); if (t !== k) throw new Error(`expected ${k}, got ${t}`); };
  const I = {};
  expect('tt-instance'); num(); expect('name'); I.name = next(); expect('days'); I.days = num();
  expect('times'); I.times = Array.from({ length: num() }, () => ({ start: num(), grid: num() }));
  expect('buildings'); I.nB = num(); I.travel = Array.from({ length: I.nB * I.nB }, num);
  expect('commute'); I.commute = num(); expect('abstract_travel'); I.absTravel = num();
  expect('rooms'); I.rooms = Array.from({ length: num() }, () => ({ b: num(), cap: num() }));
  expect('abstract'); I.abs = Array.from({ length: num() }, () => ({ b: num(), cap: num() }));
  expect('lecturers'); I.nL = num(); expect('groups'); I.nG = num();
  expect('max_per_day'); I.cap = Array.from({ length: num() }, num);
  expect('room_blocked'); I.blocked = Array.from({ length: num() }, () => [num(), num(), num()]);
  expect('classes');
  I.classes = Array.from({ length: num() }, () => {
    const c = { movable: num() === 1, kind: num(), dur: num(), students: num(), abs: num() };
    expect('L'); c.L = Array.from({ length: num() }, num);
    expect('G'); c.G = Array.from({ length: num() }, num);
    expect('S'); c.S = Array.from({ length: num() }, () => [num(), num(), num()]);
    expect('R'); c.R = Array.from({ length: num() }, num);
    if (!c.movable) { expect('F'); c.F = [num(), num(), num(), num()]; }
    return c;
  });
  return I;
}

for (const file of files) {
  const I = parse(readFileSync(file, 'utf8'));
  const planted = readFileSync(file.replace(/\.tt$/, '.planted'), 'utf8').trim().split('\n').slice(1).map((r) => r.split(/\s+/).map(Number));
  // Shared places are numbered in the format's one entity space: lecturers, groups, rooms, then these.
  const absBase = I.nL + I.nG + I.rooms.length;
  const A = (e) => {
    if (e < 0) return null;
    if (!I.abs[e - absBase]) throw new Error(`no shared place ${e}`);
    return `a${e - absBase}`;
  };
  const L = (e) => `l${e}`, G = (e) => `g${e - I.nL}`, R = (r) => `r${r}`, B = (b) => (b < 0 ? null : `b${b}`), T = (t) => `t${t}`;
  const problem = {
    requirements: [], fixedEntries: [],
    classTimes: I.times.map((t, i) => ({ id: T(i), setId: `grid${t.grid}`, ordinal: I.times.slice(0, i + 1).filter((x) => x.grid === t.grid).length, startTime: hhmm(t.start) })),
    rooms: I.rooms.map((_, r) => R(r)), academicHourMinutes: HOUR,
    days: Array.from({ length: I.days }, (_, d) => d + 1),
    lecturerConstraints: [], groupConstraints: [], roomConstraints: [],
    roomBuilding: I.rooms.map((x, r) => [R(r), B(x.b)]).filter(([, b]) => b), buildingTravel: [],
    abstractRooms: I.abs.map((a, i) => ({ id: `a${i}`, name: `Спільне приміщення ${i + 1}`, capacity: a.cap >= 0 ? a.cap : null, buildingId: B(a.b) })),
    abstractRoomTravelMinutes: I.absTravel, universityCommuteMinutes: I.commute,
  };
  for (let a = 0; a < I.nB; a++) for (let b = 0; b < I.nB; b++) if (a !== b) problem.buildingTravel.push([`b${a}>b${b}`, I.travel[a * I.nB + b]]);
  I.cap.forEach((cap, e) => {
    if (cap >= 1 << 20) return;
    const row = [{ type: 'MAX_CLASSES_PER_DAY', dayOfWeek: null, value: String(cap) }];
    if (e < I.nL) problem.lecturerConstraints.push([L(e), row]); else if (e < I.nL + I.nG) problem.groupConstraints.push([G(e), row]);
  });
  const roomRows = new Map();
  for (const [r, d, t] of I.blocked) { if (!roomRows.has(r)) roomRows.set(r, []); roomRows.get(r).push({ type: 'UNAVAILABLE', dayOfWeek: d, value: `${hhmm(I.times[t].start)}-${hhmm(I.times[t].start + 1)}` }); }
  for (const [r, rows] of roomRows) problem.roomConstraints.push([R(r), rows]);

  const hidden = [];
  let lost = 0, refused = 0;
  I.classes.forEach((c, i) => {
    if (c.dur % HOUR) throw new Error(`class ${i}: duration ${c.dur}`);
    const online = c.kind === 3 || (c.R.length === 0 && c.abs < 0);
    const common = { durationHours: c.dur / HOUR, lecturerIds: c.L.map(L), groupIds: c.G.map(G), abstractRoomId: A(c.abs), isOnline: online, studentsCount: c.students };
    if (!c.movable) {
      const [d, t, p, r] = c.F;
      problem.fixedEntries.push({ id: `x${i}`, dayOfWeek: d, weekParity: PARITY[p], startTime: hhmm(I.times[t].start), ...common, roomId: r >= 0 ? R(r) : null });
      return;
    }
    const grids = new Set(c.S.map(([, t]) => I.times[t].grid));
    if (grids.size !== 1) { refused++; return; }
    const grid = [...grids][0];
    const biweekly = c.S.some(([, , p]) => p !== 0);
    const want = new Set(c.S.map(([d, t]) => `${d}|${t}`));
    const rows = [];
    for (let d = 1; d <= I.days; d++) I.times.forEach((x, t) => {
      if (x.grid !== grid || want.has(`${d}|${t}`)) return;
      rows.push({ type: 'UNAVAILABLE', dayOfWeek: d, value: `${hhmm(x.start)}-${hhmm(x.start + 1)}` });
    });
    // re-derive the domain, as the solvers will
    const blocked = rows.map((w) => [w.dayOfWeek, Number(w.value.slice(0, 2)) * 60 + Number(w.value.slice(3, 5))]);
    let got = 0;
    for (let d = 1; d <= I.days; d++) I.times.forEach((x, t) => {
      if (x.grid !== grid) return;
      const ok = !blocked.some(([wd, m]) => wd === d && x.start <= m && m < x.start + c.dur);
      if (ok) got++;
      if (ok !== want.has(`${d}|${t}`)) lost++;
    });
    const parities = biweekly ? 2 : 1;
    if (got * parities !== c.S.length) lost++;
    if (rows.length) problem.lecturerConstraints.push([`dom${i}`, rows]);
    problem.requirements.push({ key: `k${i}`, workloadId: `w${i}`, entryId: null, courseName: `Дисципліна ${i}`, hourType: c.G.length > 1 ? 'LECTURE' : 'PRACTICAL',
      ...common, lecturerIds: rows.length ? [...common.lecturerIds, `dom${i}`] : common.lecturerIds,
      classStartTimeSetId: `grid${grid}`, roomIds: c.R.map(R), isBiweekly: biweekly, current: null, locked: false });
    const [d, t, p, r] = planted[i];
    hidden.push({ key: `k${i}`, dayOfWeek: d, classStartTimeId: T(t), roomId: r >= 0 ? R(r) : null, weekParity: PARITY[p] });
  });
  // The planted schedule is feasible by construction, so anything else means the translation is wrong.
  const v = validate(problem, hidden);
  if (!v.feasible || lost || refused) throw new Error(`${file}: hard ${v.hard}, ${JSON.stringify(v.filters)}, domain differences ${lost}, refused ${refused}`);
  const meta = { nClasses: I.classes.length, seed: Number(/-(\d+)$/.exec(I.name)?.[1] ?? 0), source: 'thesis lnu generator', name: I.name, lecturers: I.nL, groups: I.nG, rooms: I.rooms.length, requirements: problem.requirements.length, fixedEntries: problem.fixedEntries.length };
  const name = `${basename(file).replace(/\.tt$/, '')}.json.gz`;
  writeFileSync(join(out, name), gzipSync(Buffer.from(JSON.stringify({ meta, problem, hidden }))));
  console.log(`${name}: ${meta.requirements}+${meta.fixedEntries} classes; hidden hard=${v.hard} soft=${v.soft} f=${v.objective}`);
}
