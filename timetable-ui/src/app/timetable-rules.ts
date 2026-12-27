/**
 * The scheduling rules of the timetable, stated once — pure TypeScript, no Angular, no I/O.
 *
 * Two readers need them to mean the same thing: `timetable-solver.ts`, which filters the placements it
 * may choose by them, and `timetable-board.ts`, which tells a person what is wrong with a placement they
 * have made or are about to make. A second copy would be a page that calls a slot green and a generator
 * that refuses to use it, so what a constraint row says — which one wins, what an interval covers, when
 * two weeks meet — is decided here and nowhere else.
 */

/** timetable_entries.week_parity. */
export type WeekParity = 'WEEKLY' | 'NUMERATOR' | 'DENOMINATOR';

/** timetable_constraint_type — the four scheduling restrictions, shared by all three subjects. */
export type ConstraintType = 'MAX_CLASSES_PER_DAY' | 'NOT_BEFORE' | 'NOT_AFTER' | 'UNAVAILABLE';

/** One row of lecturer_/academic_group_/room_timetable_constraints. */
export interface SolverConstraint {
  type: ConstraintType;
  /** null = every day; 1..7 = that day only (a day rule overrides the every-day rule of its type). */
  dayOfWeek: number | null;
  /** 'N' | 'HH:MM' | 'HH:MM-HH:MM', exactly as stored. */
  value: string;
}

// ── Time ────────────────────────────────────────────────────────────────────

/** "HH:MM" → minutes since midnight. Returns -1 for anything unparseable. */
export function parseMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm ?? '');
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

export const PARITY_WEEKLY = 0;
export const PARITY_NUMERATOR = 1;
export const PARITY_DENOMINATOR = 2;

export const PARITY_NAMES: WeekParity[] = ['WEEKLY', 'NUMERATOR', 'DENOMINATOR'];

export function parityCode(p: WeekParity): number {
  return p === 'NUMERATOR' ? PARITY_NUMERATOR : p === 'DENOMINATOR' ? PARITY_DENOMINATOR : PARITY_WEEKLY;
}

/** Two classes in one slot clash only if their week patterns overlap (article, §Input Data). */
export function weeksOverlap(a: number, b: number): boolean {
  return a === PARITY_WEEKLY || b === PARITY_WEEKLY || a === b;
}

/** Half-open interval overlap. */
export function timesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export const DAY_SLOTS = 8; // day is 1..7; index 0 is unused, which keeps the arithmetic obvious

// ── Constraint rows ─────────────────────────────────────────────────────────

/** The resolved scheduling rules of one subject on one day. */
export interface DayRules {
  /** Nothing may start before this minute; -1 when unset. */
  notBefore: number;
  /** Nothing may end after this minute; Number.MAX_SAFE_INTEGER when unset. */
  notAfter: number;
  /** Forbidden [from, to) windows, flattened as pairs. */
  windows: number[];
  /** Cap per calendar week; -1 when unset. */
  maxPerDay: number;
}

export const NO_RULES: DayRules = { notBefore: -1, notAfter: Number.MAX_SAFE_INTEGER, windows: [], maxPerDay: -1 };

/**
 * Resolves a subject's constraint rows into one `DayRules` per day, applying the
 * "more specific wins" rule from schema.sql: a day-specific row *overrides* the every-day row
 * of the same type, except UNAVAILABLE windows, which accumulate.
 */
export function resolveRules(constraints: SolverConstraint[] | undefined): DayRules[] {
  const out: DayRules[] = [];
  for (let d = 0; d < DAY_SLOTS; d++) {
    out.push({ notBefore: -1, notAfter: Number.MAX_SAFE_INTEGER, windows: [], maxPerDay: -1 });
  }
  if (!constraints || constraints.length === 0) return out;

  const days = [1, 2, 3, 4, 5, 6, 7];
  for (const type of ['NOT_BEFORE', 'NOT_AFTER', 'MAX_CLASSES_PER_DAY'] as ConstraintType[]) {
    const general = constraints.find((c) => c.type === type && c.dayOfWeek == null);
    for (const d of days) {
      const specific = constraints.find((c) => c.type === type && c.dayOfWeek === d);
      const row = specific ?? general;
      if (!row) continue;
      const rules = out[d];
      if (type === 'NOT_BEFORE') rules.notBefore = parseMinutes(row.value);
      else if (type === 'NOT_AFTER') {
        const v = parseMinutes(row.value);
        rules.notAfter = v < 0 ? Number.MAX_SAFE_INTEGER : v;
      } else {
        const n = Number(row.value);
        rules.maxPerDay = Number.isFinite(n) && n >= 0 ? n : -1;
      }
    }
  }
  // UNAVAILABLE accumulates: several disjoint gaps in one day are a normal thing to want.
  for (const c of constraints) {
    if (c.type !== 'UNAVAILABLE') continue;
    const [rawFrom, rawTo] = (c.value ?? '').split('-');
    const from = parseMinutes(rawFrom ?? '');
    const to = parseMinutes(rawTo ?? '');
    if (from < 0 || to < 0) continue;
    const targets = c.dayOfWeek == null ? days : [c.dayOfWeek];
    for (const d of targets) {
      if (d < 0 || d >= DAY_SLOTS) continue;
      out[d].windows.push(from, to);
    }
  }
  return out;
}

/** Whether a class occupying [start, end) on `day` is allowed by one subject's time rules. */
export function timeAllowed(rules: DayRules, start: number, end: number): boolean {
  if (rules.notBefore >= 0 && start < rules.notBefore) return false;
  if (end > rules.notAfter) return false;
  const w = rules.windows;
  for (let i = 0; i < w.length; i += 2) {
    if (timesOverlap(start, end, w[i], w[i + 1])) return false;
  }
  return true;
}
