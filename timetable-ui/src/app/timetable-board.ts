/**
 * The timetable as it stands, and what is wrong with it — pure TypeScript, no Angular, no I/O.
 *
 * The solver answers "what is the best timetable?". A person editing one asks three smaller questions,
 * and this module answers those:
 *
 *  - **What is wrong with this class?** — {@link TimetableBoard.check}
 *  - **What would be wrong if I put it there?** — {@link TimetableBoard.consider}, which also counts what
 *    the move leaves behind on the day the class came from
 *  - **Where could it go?** — {@link TimetableBoard.slots} and {@link TimetableBoard.suggest}
 *
 * The rules are the solver's, taken from `timetable-rules.ts`; the two severities are the solver's too.
 * **Hard** is what makes a timetable impossible to follow: a lecturer, a group or a room in two places at
 * once, a walk longer than the break, a shared place over its capacity, a constraint row broken, a room or
 * a bell the workload does not allow. **Soft** is what makes it uncomfortable: a вікно, a day split
 * between home and the campus — and a class with no room written down yet.
 *
 * A board is immutable. {@link TimetableBoard.with} returns another one with some classes elsewhere, which
 * is how a preview is measured without touching what is on screen. Building one takes a few milliseconds
 * for a faculty, so nothing here is incremental.
 */

import {
  type DayRules, type SolverConstraint, type WeekParity, NO_RULES, PARITY_DENOMINATOR, PARITY_NAMES,
  PARITY_NUMERATOR, PARITY_WEEKLY, parseMinutes, resolveRules, timesOverlap, weeksOverlap
} from './timetable-rules';
import { pluralUk } from './wording';

// ── Public shapes ───────────────────────────────────────────────────────────

export type SubjectKind = 'group' | 'lecturer' | 'room';
export type Severity = 'hard' | 'soft';

/** Where one class sits. Minutes since midnight, and the parity codes of `timetable-rules.ts`. */
export interface BoardPlacement {
  day: number;
  start: number;
  /** null for a class held in an abstract room or online — and for one whose room nobody has chosen. */
  roomId: string | null;
  parity: number;
}

export interface BoardClass {
  key: string;
  /** Another faculty's class: it takes part in every check and can never be moved from here. */
  external: boolean;
  title: string;
  /** «Лекції», «Практичні»… — already a label. */
  hourType: string;
  durationMinutes: number;
  /** The grid of bells it runs on; '' for an external class, whose bells are not ours to check. */
  setId: string;
  lecturerIds: string[];
  groupIds: string[];
  /** Rooms its workload allows; empty = any room of the faculty. */
  roomIds: string[];
  abstractRoomId: string | null;
  isOnline: boolean;
  studentsCount: number;
  isBiweekly: boolean;
  placement: BoardPlacement | null;
}

export interface BoardBell {
  id: string;
  setId: string;
  ordinal: number;
  start: number;
}

export interface BoardAbstractRoom {
  id: string;
  name: string;
  capacity: number | null;
  buildingId: string | null;
}

/** Everything about the university a check needs beyond the classes themselves. */
export interface BoardContext {
  bells: BoardBell[];
  days: number[];
  /** This faculty's rooms — the domain of a workload that names none. */
  facultyRoomIds: string[];
  lecturerConstraints: Map<string, SolverConstraint[]>;
  groupConstraints: Map<string, SolverConstraint[]>;
  roomConstraints: Map<string, SolverConstraint[]>;
  roomBuilding: Map<string, string>;
  /** `fromId + '>' + toId` → minutes, directed. */
  buildingTravel: Map<string, number>;
  abstractRooms: BoardAbstractRoom[];
  abstractRoomTravelMinutes: number;
  universityCommuteMinutes: number;
  /** Names to put in a message. An id missing here is shown as «—» rather than as a number. */
  names: Record<SubjectKind, Map<string, string>>;
}

export type IssueKind =
  | 'CLASH' | 'TRAVEL' | 'CAPACITY' | 'UNAVAILABLE' | 'DAY_CAP' | 'ROOM_NOT_ALLOWED' | 'WRONG_BELL'
  | 'NO_FREE_ROOM' | 'WINDOW' | 'NEW_WINDOW' | 'MIXED_DAY' | 'NO_ROOM';

/** One problem one class causes, in words. */
export interface Issue {
  severity: Severity;
  kind: IssueKind;
  /** «Група ПМі-31», «Аудиторія 265» — who it happens to; '' when it is about the class itself. */
  who: string;
  text: string;
  /** The same with nothing said twice, for a start time in a list of fifty: see {@link briefly}. */
  brief: string;
  subjectKind: SubjectKind | null;
  subjectIds: string[];
  /** The other class involved, when there is exactly one to look at. */
  otherKey: string | null;
}

/** One start time the picker can offer. */
export interface SlotOption {
  day: number;
  bell: BoardBell;
  start: number;
  end: number;
  placement: BoardPlacement;
  issues: Issue[];
  severity: Severity | null;
  /** Allowed rooms that are free then, best first. Empty when the class needs no room. */
  freeRoomIds: string[];
  isCurrent: boolean;
}

/** Counts over a whole board, defined exactly as the solver's Π terms are, plus the broken rules. */
export interface BoardMeasure {
  lecturerConflicts: number;
  groupConflicts: number;
  roomConflicts: number;
  groupTravel: number;
  lecturerTravel: number;
  abstractRoomOverflow: number;
  /** Constraint rows, day caps, rooms and bells not allowed. The solver has no such term: it never
   *  considers a placement that would break one. */
  brokenRules: number;
  lecturerWindows: number;
  groupWindows: number;
  mixedOnlineDays: number;
}

// ── Words ───────────────────────────────────────────────────────────────────

export function formatMinutes(total: number): string {
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

const SUBJECT_WORDS: Record<SubjectKind, [string, string]> = {
  group: ['Група', 'Групи'],
  lecturer: ['Викладач', 'Викладачі'],
  room: ['Аудиторія', 'Аудиторії']
};

const DAY_IN: Record<number, string> = {
  1: 'у понеділок', 2: 'у вівторок', 3: 'у середу', 4: 'у четвер', 5: 'у п’ятницю', 6: 'у суботу', 7: 'у неділю'
};

const WEEK_NUM = 1;
const WEEK_DEN = 2;
const weekMask = (parity: number): number =>
  parity === PARITY_NUMERATOR ? WEEK_NUM : parity === PARITY_DENOMINATOR ? WEEK_DEN : WEEK_NUM | WEEK_DEN;

/** A finding before the subjects that share it are gathered into one sentence. */
interface Finding {
  severity: Severity;
  kind: IssueKind;
  subjectKind: SubjectKind | null;
  subjectId: string | null;
  /** Findings with the same kind, subject kind and detail are one issue with several subjects. */
  detail: string;
  text: (plural: boolean) => string;
  /** What happened, without whom it happened to. Defaults to `text`. */
  brief?: string;
  otherKey: string | null;
  weeks: number;
}

// ── The board ───────────────────────────────────────────────────────────────

export class TimetableBoard {
  private readonly byKey = new Map<string, BoardClass>();
  /** `kind:id:day` → the classes one group, lecturer or room has that day. */
  private readonly buckets = new Map<string, BoardClass[]>();
  private readonly abstractBuckets = new Map<string, BoardClass[]>();
  private readonly statics: BoardStatics;
  readonly classes: BoardClass[];
  readonly context: BoardContext;

  constructor(classes: BoardClass[], context: BoardContext, statics?: BoardStatics) {
    this.classes = classes;
    this.context = context;
    this.statics = statics ?? new BoardStatics(context);
    for (const c of classes) {
      this.byKey.set(c.key, c);
      const p = c.placement;
      if (!p) continue;
      for (const id of c.groupIds) push(this.buckets, `group:${id}:${p.day}`, c);
      for (const id of c.lecturerIds) push(this.buckets, `lecturer:${id}:${p.day}`, c);
      if (p.roomId) push(this.buckets, `room:${p.roomId}:${p.day}`, c);
      if (c.abstractRoomId && !c.isOnline) push(this.abstractBuckets, `${c.abstractRoomId}:${p.day}`, c);
    }
  }

  get(key: string): BoardClass | undefined {
    return this.byKey.get(key);
  }

  /** The same timetable with some classes elsewhere; null takes a class off it. */
  with(changes: Map<string, BoardPlacement | null>): TimetableBoard {
    const classes = this.classes.map((c) =>
      changes.has(c.key) ? { ...c, placement: changes.get(c.key)! } : c);
    return new TimetableBoard(classes, this.context, this.statics);
  }

  /** Every class of one subject on one day, earliest first. */
  dayOf(kind: SubjectKind, id: string, day: number): BoardClass[] {
    return [...(this.buckets.get(`${kind}:${id}:${day}`) ?? [])]
      .sort((a, b) => a.placement!.start - b.placement!.start);
  }

  isInRoom(c: BoardClass): boolean {
    return !c.isOnline && !c.abstractRoomId;
  }

  // ── What is wrong ─────────────────────────────────────────────────────────

  /**
   * Every problem this class causes at `placement` — its own, unless another is given. The class is
   * never compared with itself, so a hypothetical placement is judged against everybody *else*.
   */
  check(key: string, placement?: BoardPlacement | null): Issue[] {
    const c = this.byKey.get(key);
    const p = placement === undefined ? c?.placement : placement;
    if (!c || !p) return [];
    return this.phrase(this.findings(c, p), c, p);
  }

  /**
   * The same for a class about to move: what the new place costs, plus the вікно its departure opens on
   * the day it leaves. That second half is what makes a green slot mean "nothing gets worse" rather than
   * "nothing is wrong over there".
   */
  consider(key: string, placement: BoardPlacement): Issue[] {
    const c = this.byKey.get(key);
    if (!c) return [];
    return this.phrase([...this.findings(c, placement), ...this.leftBehind(c, placement)], c, placement);
  }

  private findings(c: BoardClass, p: BoardPlacement): Finding[] {
    const out: Finding[] = [];
    const end = p.start + c.durationMinutes;
    const mine = weekMask(p.parity);

    for (const kind of ['lecturer', 'group'] as const) {
      const ids = kind === 'lecturer' ? c.lecturerIds : c.groupIds;
      for (const id of ids) {
        const others = this.others(kind, id, p.day, c);
        this.checkRules(out, kind, id, c, p, end, others);
        for (const o of others) {
          const q = o.placement!;
          if (!weeksOverlap(p.parity, q.parity)) continue;
          if (timesOverlap(p.start, end, q.start, q.start + o.durationMinutes)) {
            out.push(this.clash(kind, id, o, mine & weekMask(q.parity)));
          } else {
            this.checkTravel(out, kind, id, c, p, o);
          }
        }
        this.checkWindows(out, kind, id, c, p, end, others);
        if (kind === 'group') this.checkMixedDay(out, id, c, p, others);
      }
    }

    if (this.isInRoom(c)) this.checkRoom(out, c, p, end);
    else if (c.abstractRoomId && !c.isOnline) this.checkCapacity(out, c, p, end);

    if (!c.external && !this.statics.bellAt(c.setId, p.start)) {
      out.push({
        severity: 'hard', kind: 'WRONG_BELL', subjectKind: null, subjectId: null, detail: '',
        text: () => 'Цього часу немає в наборі дзвінків заняття', otherKey: null, weeks: 0
      });
    }
    return out;
  }

  private others(kind: SubjectKind, id: string, day: number, c: BoardClass): BoardClass[] {
    return (this.buckets.get(`${kind}:${id}:${day}`) ?? []).filter((o) => o.key !== c.key);
  }

  private clash(kind: SubjectKind, id: string, o: BoardClass, weeks: number): Finding {
    const what = this.describe(o);
    return {
      severity: 'hard', kind: 'CLASH', subjectKind: kind, subjectId: id, detail: o.key,
      text: (many) => kind === 'room'
        ? `зайнята: ${what}`
        : `вже ${many ? 'мають' : 'має'} заняття: ${what}`,
      brief: `«${o.title}»${o.hourType ? ` (${o.hourType.toLowerCase()})` : ''}${o.external ? ', інший факультет' : ''}`,
      otherKey: o.key, weeks
    };
  }

  /** The four constraint rows, for one subject on one day. */
  private checkRules(out: Finding[], kind: SubjectKind, id: string, c: BoardClass, p: BoardPlacement,
                     end: number, others: BoardClass[]) {
    const rules = this.statics.rules(kind, id, p.day);
    const mine = weekMask(p.parity);
    const add = (detail: string, issueKind: IssueKind, text: (many: boolean) => string, weeks = 0) =>
      out.push({ severity: 'hard', kind: issueKind, subjectKind: kind, subjectId: id, detail, text, otherKey: null, weeks });

    const able = (many: boolean) => many ? 'доступні' : kind === 'lecturer' ? 'доступний' : 'доступна';
    if (rules.notBefore >= 0 && p.start < rules.notBefore) {
      add(`nb${rules.notBefore}`, 'UNAVAILABLE', (many) => `${able(many)} лише з ${formatMinutes(rules.notBefore)}`);
    }
    if (end > rules.notAfter) {
      add(`na${rules.notAfter}`, 'UNAVAILABLE', (many) => `${able(many)} лише до ${formatMinutes(rules.notAfter)}, а заняття до ${formatMinutes(end)}`);
    }
    for (let i = 0; i < rules.windows.length; i += 2) {
      const from = rules.windows[i], to = rules.windows[i + 1];
      if (!timesOverlap(p.start, end, from, to)) continue;
      add(`un${from}-${to}`, 'UNAVAILABLE', (many) => `не${able(many)} ${formatMinutes(from)}–${formatMinutes(to)}`);
    }
    if (rules.maxPerDay >= 0) {
      let worst = 0;
      let weeks = 0;
      for (const w of [WEEK_NUM, WEEK_DEN]) {
        if (!(mine & w)) continue;
        const n = 1 + others.filter((o) => weekMask(o.placement!.parity) & w).length;
        if (n > rules.maxPerDay) weeks |= w;
        worst = Math.max(worst, n);
      }
      if (weeks) {
        const cap = rules.maxPerDay;
        add(`cap${cap}:${worst}`, 'DAY_CAP',
            (many) => `${many ? 'мають' : 'має'} ${worst} ${pluralUk(worst, 'заняття', 'заняття', 'занять')} за день, дозволено ${cap}`, weeks);
      }
    }
  }

  private checkTravel(out: Finding[], kind: 'lecturer' | 'group', id: string, c: BoardClass,
                      p: BoardPlacement, o: BoardClass) {
    const q = o.placement!;
    const first = p.start <= q.start;
    const need = first ? this.statics.journey(c, p, o, q) : this.statics.journey(o, q, c, p);
    const gap = first ? q.start - (p.start + c.durationMinutes) : p.start - (q.start + o.durationMinutes);
    if (need <= 0 || gap >= need) return;
    out.push({
      severity: 'hard', kind: 'TRAVEL', subjectKind: kind, subjectId: id, detail: o.key,
      text: (many) => `не ${many ? 'встигнуть' : 'встигне'} дійти ${first ? 'на' : 'з'} ${this.describe(o)}: `
        + `є ${gap} хв, треба ${need}`,
      brief: `дорога ${need} хв, а перерва ${gap}: «${o.title}»`,
      otherKey: o.key, weeks: weekMask(p.parity) & weekMask(q.parity)
    });
  }

  /** The вікна that begin or end at this class. One that merely exists elsewhere that day is not its doing. */
  private checkWindows(out: Finding[], kind: 'lecturer' | 'group', id: string, c: BoardClass,
                       p: BoardPlacement, end: number, others: BoardClass[]) {
    if (!others.length) return;
    const mine = weekMask(p.parity);
    for (const w of [WEEK_NUM, WEEK_DEN]) {
      if (!(mine & w)) continue;
      let before: BoardClass | null = null, reach = -1;
      let after: BoardClass | null = null, next = Number.MAX_SAFE_INTEGER, covered = false;
      for (const o of others) {
        const q = o.placement!;
        if (!(weekMask(q.parity) & w)) continue;
        const oEnd = q.start + o.durationMinutes;
        if (q.start < p.start && oEnd > reach) { reach = oEnd; before = o; }
        if (q.start < end && oEnd > end) covered = true;
        if (q.start >= end && q.start < next) { next = q.start; after = o; }
      }
      if (before && reach < p.start && this.statics.freeStarts(reach, p.start)) {
        out.push(this.window(kind, id, 'WINDOW', reach, p.start, 'перед заняттям', before.key, w));
      }
      if (after && !covered && this.statics.freeStarts(end, next)) {
        out.push(this.window(kind, id, 'WINDOW', end, next, 'після заняття', after.key, w));
      }
    }
  }

  private window(kind: 'lecturer' | 'group', id: string, issue: IssueKind, from: number, to: number,
                 where: string, otherKey: string | null, weeks: number): Finding {
    return {
      severity: 'soft', kind: issue, subjectKind: kind, subjectId: id, detail: `${from}-${to}:${where}`,
      text: () => `вікно ${formatMinutes(from)}–${formatMinutes(to)} ${where}`,
      brief: `вікно ${formatMinutes(from)}–${formatMinutes(to)}${issue === 'NEW_WINDOW' ? ` ${where}` : ''}`,
      otherKey, weeks
    };
  }

  /** The вікно a class leaves where it used to be, once it is at `p` instead. */
  private leftBehind(c: BoardClass, p: BoardPlacement): Finding[] {
    const was = c.placement;
    if (!was || (was.day === p.day && was.start === p.start && was.parity === p.parity)) return [];
    const out: Finding[] = [];
    const wasEnd = was.start + c.durationMinutes;
    const where = was.day === p.day ? 'на старому місці' : `на старому місці ${DAY_IN[was.day] ?? ''}`.trim();
    for (const kind of ['lecturer', 'group'] as const) {
      for (const id of kind === 'lecturer' ? c.lecturerIds : c.groupIds) {
        const others = this.others(kind, id, was.day, c);
        for (const w of [WEEK_NUM, WEEK_DEN]) {
          if (!(weekMask(was.parity) & w)) continue;
          const spans = others.filter((o) => weekMask(o.placement!.parity) & w)
            .map((o) => [o.placement!.start, o.placement!.start + o.durationMinutes]);
          const stays = was.day === p.day && !!(weekMask(p.parity) & w);
          if (stays) spans.push([p.start, p.start + c.durationMinutes]);
          spans.sort((a, b) => a[0] - b[0]);
          let reach = spans.length ? spans[0][1] : 0;
          for (let i = 1; i < spans.length; i++) {
            const [from, to] = [reach, spans[i][0]];
            reach = Math.max(reach, spans[i][1]);
            if (from >= to || from >= wasEnd || to <= was.start) continue;
            // Bounded by the class itself at its new time: already reported as its own вікно.
            if (stays && (to === p.start || from === p.start + c.durationMinutes)) continue;
            if (!this.statics.freeStarts(from, to)) continue;
            out.push(this.window(kind, id, 'NEW_WINDOW', from, to, where, null, w));
          }
        }
      }
    }
    return out;
  }

  private checkMixedDay(out: Finding[], id: string, c: BoardClass, p: BoardPlacement, others: BoardClass[]) {
    let weeks = 0;
    for (const o of others) {
      if (o.isOnline !== c.isOnline) weeks |= weekMask(o.placement!.parity) & weekMask(p.parity);
    }
    if (!weeks) return;
    out.push({
      severity: 'soft', kind: 'MIXED_DAY', subjectKind: 'group', subjectId: id, detail: '',
      text: (many) => `того ж дня ${many ? 'мають' : 'має'} і онлайн, і очні заняття`, otherKey: null, weeks
    });
  }

  private checkRoom(out: Finding[], c: BoardClass, p: BoardPlacement, end: number) {
    if (!p.roomId) {
      out.push({
        severity: 'soft', kind: 'NO_ROOM', subjectKind: null, subjectId: null, detail: '',
        text: () => 'Аудиторію не вказано', otherKey: null, weeks: 0
      });
      return;
    }
    const others = this.others('room', p.roomId, p.day, c);
    this.checkRules(out, 'room', p.roomId, c, p, end, others);
    for (const o of others) {
      const q = o.placement!;
      if (weeksOverlap(p.parity, q.parity) && timesOverlap(p.start, end, q.start, q.start + o.durationMinutes)) {
        out.push(this.clash('room', p.roomId, o, weekMask(p.parity) & weekMask(q.parity)));
      }
    }
    if (!c.external && c.roomIds.length && !c.roomIds.includes(p.roomId)) {
      out.push({
        severity: 'hard', kind: 'ROOM_NOT_ALLOWED', subjectKind: 'room', subjectId: p.roomId, detail: '',
        text: () => 'не входить до дозволених для цього заняття', otherKey: null, weeks: 0
      });
    }
  }

  /** A shared place over its capacity at some instant of this class — the total is what counts. */
  private checkCapacity(out: Finding[], c: BoardClass, p: BoardPlacement, end: number) {
    const place = this.statics.abstractRoom(c.abstractRoomId!);
    if (!place || !place.capacity || place.capacity <= 0) return;
    const others = (this.abstractBuckets.get(`${place.id}:${p.day}`) ?? []).filter((o) => o.key !== c.key);
    let worst = 0;
    let weeks = 0;
    for (const w of [WEEK_NUM, WEEK_DEN]) {
      if (!(weekMask(p.parity) & w)) continue;
      const here = others.filter((o) => weekMask(o.placement!.parity) & w
        && timesOverlap(p.start, end, o.placement!.start, o.placement!.start + o.durationMinutes));
      if (!here.length) continue;
      // The sum of a set of intervals peaks at one of their starts.
      for (const at of [p.start, ...here.map((o) => o.placement!.start).filter((s) => s >= p.start && s < end)]) {
        const total = c.studentsCount + here
          .filter((o) => o.placement!.start <= at && o.placement!.start + o.durationMinutes > at)
          .reduce((n, o) => n + o.studentsCount, 0);
        if (total > place.capacity) { weeks |= w; worst = Math.max(worst, total); }
      }
    }
    if (!weeks) return;
    out.push({
      severity: 'hard', kind: 'CAPACITY', subjectKind: null, subjectId: null, detail: '',
      text: () => `${place.name}: ${worst} студентів одночасно, місткість ${place.capacity}`, otherKey: null, weeks
    });
  }

  /** «Фізика» (Лекції), 10:10–11:30 — the other side of a clash. */
  private describe(o: BoardClass): string {
    const p = o.placement!;
    const type = o.hourType ? ` (${o.hourType.toLowerCase()})` : '';
    const whose = o.external ? ' іншого факультету' : '';
    return `«${o.title}»${type}${whose}, ${formatMinutes(p.start)}–${formatMinutes(p.start + o.durationMinutes)}`;
  }

  /** Gathers the subjects that share one finding into a single sentence, hard ones first. */
  private phrase(findings: Finding[], c: BoardClass, p: BoardPlacement): Issue[] {
    const merged = new Map<string, { f: Finding; ids: string[]; weeks: number }>();
    for (const f of findings) {
      const key = `${f.kind}|${f.subjectKind}|${f.detail}`;
      const m = merged.get(key);
      if (!m) merged.set(key, { f, ids: f.subjectId ? [f.subjectId] : [], weeks: f.weeks });
      else {
        if (f.subjectId && !m.ids.includes(f.subjectId)) m.ids.push(f.subjectId);
        m.weeks |= f.weeks;
      }
    }
    const out: Issue[] = [];
    for (const { f, ids, weeks } of merged.values()) {
      const many = ids.length > 1;
      const names = f.subjectKind
        ? ids.map((id) => this.context.names[f.subjectKind!].get(id) ?? '—') : [];
      // A weekly class with a problem in one of the two weeks says which; a biweekly one has only one.
      const week = p.parity === PARITY_WEEKLY && (weeks === WEEK_NUM || weeks === WEEK_DEN)
        ? ` (${weeks === WEEK_NUM ? 'чисельник' : 'знаменник'})` : '';
      out.push({
        severity: f.severity, kind: f.kind,
        who: f.subjectKind ? `${SUBJECT_WORDS[f.subjectKind][many ? 1 : 0]} ${names.join(', ')}` : '',
        text: f.text(many) + week,
        brief: (f.brief ?? f.text(many)) + week,
        subjectKind: f.subjectKind, subjectIds: ids, otherKey: f.otherKey
      });
    }
    return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'hard' ? -1 : 1));
  }

  /**
   * A class's problems with whoever shares one gathered onto its line: a lecture that meets another class
   * meets it with its lecturer, its seven groups and perhaps its room, and that is one problem, not three.
   */
  briefly(c: BoardClass, issues: Issue[]): { severity: Severity; who: string; text: string }[] {
    const lines = new Map<string, { severity: Severity; text: string; ids: Record<SubjectKind, string[]> }>();
    for (const i of issues) {
      const key = i.kind === 'CLASH' ? `${i.otherKey}` : `${i.kind}|${i.brief}`;
      let line = lines.get(key);
      if (!line) lines.set(key, line = { severity: i.severity, text: i.brief, ids: { lecturer: [], group: [], room: [] } });
      if (i.subjectKind) for (const id of i.subjectIds) if (!line.ids[i.subjectKind].includes(id)) line.ids[i.subjectKind].push(id);
    }
    const name = (kind: SubjectKind, id: string) => this.context.names[kind].get(id) ?? '—';
    return [...lines.values()].map(({ severity, text, ids }) => ({
      severity, text,
      who: [...ids.lecturer.map((id) => name('lecturer', id)),
            ...(ids.group.length > 2 && ids.group.length === c.groupIds.length ? ['усі групи'] : ids.group.map((id) => name('group', id))),
            ...ids.room.map((id) => `ауд. ${name('room', id)}`)].join(', ')
    }));
  }

  // ── Where it could go ─────────────────────────────────────────────────────

  /** The rooms a class may be held in: its own list, or every room of the faculty. */
  allowedRooms(c: BoardClass): string[] {
    return c.roomIds.length ? c.roomIds : this.context.facultyRoomIds;
  }

  /** Whether a room can take the class at that time: nobody in it, and none of its own rules broken. */
  roomIsFree(c: BoardClass, roomId: string, at: BoardPlacement): boolean {
    const found: Finding[] = [];
    const end = at.start + c.durationMinutes;
    const others = this.others('room', roomId, at.day, c);
    this.checkRules(found, 'room', roomId, c, at, end, others);
    if (found.length) return false;
    return !others.some((o) => weeksOverlap(at.parity, o.placement!.parity)
      && timesOverlap(at.start, end, o.placement!.start, o.placement!.start + o.durationMinutes));
  }

  /**
   * Allowed rooms free at that time, best first: the one the class is in now, then those nobody has to
   * cross the city to reach.
   */
  freeRooms(c: BoardClass, at: BoardPlacement): string[] {
    if (!this.isInRoom(c)) return [];
    const free = this.allowedRooms(c).filter((id) => this.roomIsFree(c, id, at));
    if (free.length < 2) return free;
    const late = new Map<string, number>();
    const lateness = (id: string) => {
      const building = this.context.roomBuilding.get(id) ?? '';
      let n = late.get(building);
      if (n === undefined) {
        n = this.findings(c, { ...at, roomId: id }).filter((f) => f.kind === 'TRAVEL').length;
        late.set(building, n);
      }
      return n;
    };
    const mine = c.placement?.roomId;
    return free.map((id, i) => ({ id, i, late: lateness(id) }))
      .sort((a, b) => (a.late - b.late) || (Number(b.id === mine) - Number(a.id === mine)) || (a.i - b.i))
      .map((r) => r.id);
  }

  /**
   * Every start time of the class's own bells on every working day, judged.
   *
   * `roomId` null means "find me one": each slot is then judged in its best free room, and a slot with
   * none at all is hard. A room given is a room meant, so a slot where it is taken says so — and
   * `freeRoomIds` says what else there is.
   */
  slots(key: string, parity: number, roomId: string | null): SlotOption[] {
    const c = this.byKey.get(key);
    if (!c) return [];
    const inRoom = this.isInRoom(c);
    const out: SlotOption[] = [];
    for (const day of this.context.days) {
      for (const bell of this.statics.bellsOf(c.setId)) {
        const at: BoardPlacement = { day, start: bell.start, roomId: null, parity };
        const freeRoomIds = this.freeRooms(c, at);
        const placement = { ...at, roomId: inRoom ? roomId ?? freeRoomIds[0] ?? null : null };
        let issues = this.consider(key, placement);
        if (inRoom && !placement.roomId) {
          issues = [{
            severity: 'hard', kind: 'NO_FREE_ROOM', who: '', text: 'Немає вільної дозволеної аудиторії',
            brief: 'немає вільної дозволеної аудиторії',
            subjectKind: null, subjectIds: [], otherKey: null
          }, ...issues.filter((i) => i.kind !== 'NO_ROOM')];
        }
        const was = c.placement;
        out.push({
          day, bell, start: bell.start, end: bell.start + c.durationMinutes, placement, issues,
          severity: worstOf(issues), freeRoomIds,
          isCurrent: !!was && was.day === day && was.start === bell.start && was.parity === parity
        });
      }
    }
    return out;
  }

  /**
   * The best few places for a class, over both weeks when it is held every second one. Fewest hard
   * problems, then fewest soft, then nearest to where it is now — a suggestion that upends somebody's
   * week to save one вікно is not a good suggestion.
   */
  suggest(key: string, limit: number): SlotOption[] {
    const c = this.byKey.get(key);
    if (!c) return [];
    const was = c.placement;
    const parities = c.isBiweekly ? [PARITY_NUMERATOR, PARITY_DENOMINATOR] : [PARITY_WEEKLY];
    const cost = (s: SlotOption) => {
      let hard = 0, soft = 0;
      for (const i of s.issues) {
        const n = Math.max(1, i.subjectIds.length);
        if (i.severity === 'hard') hard += n; else soft += n;
      }
      const away = was
        ? (s.day === was.day ? 0 : 4) + Math.abs(s.start - was.start) / 100
          + (s.placement.parity === was.parity ? 0 : 1) + (s.placement.roomId === was.roomId ? 0 : 1)
        : s.start / 1000;
      // Saturday is a working day the bells allow and nobody wants: last among equals.
      return hard * 1e6 + soft * 1e3 + away + (s.day >= 6 && was?.day !== s.day ? 10 : 0);
    };
    return parities.flatMap((parity) => this.slots(key, parity, null))
      .filter((s) => !(s.isCurrent && s.placement.roomId === was?.roomId))
      .map((s) => ({ s, cost: cost(s) }))
      .sort((a, b) => a.cost - b.cost)
      .slice(0, limit)
      .map((x) => x.s);
  }

  // ── How good the whole thing is ───────────────────────────────────────────

  /**
   * The solver's Π terms, counted from the definitions rather than from the messages above. A pair of
   * external classes is skipped, as there: nobody on this page can do anything about it.
   */
  measure(): BoardMeasure {
    const m: BoardMeasure = {
      lecturerConflicts: 0, groupConflicts: 0, roomConflicts: 0, groupTravel: 0, lecturerTravel: 0,
      abstractRoomOverflow: 0, brokenRules: 0, lecturerWindows: 0, groupWindows: 0, mixedOnlineDays: 0
    };
    for (const [key, bucket] of this.buckets) {
      const kind = key.slice(0, key.indexOf(':')) as SubjectKind;
      for (let x = 0; x < bucket.length; x++) {
        for (let y = x + 1; y < bucket.length; y++) {
          const a = bucket[x], b = bucket[y];
          if (a.external && b.external) continue;
          const p = a.placement!, q = b.placement!;
          if (!weeksOverlap(p.parity, q.parity)) continue;
          if (timesOverlap(p.start, p.start + a.durationMinutes, q.start, q.start + b.durationMinutes)) {
            if (kind === 'lecturer') m.lecturerConflicts++;
            else if (kind === 'group') m.groupConflicts++;
            else m.roomConflicts++;
          } else if (kind !== 'room') {
            const [f, s] = p.start <= q.start ? [a, b] : [b, a];
            const need = this.statics.journey(f, f.placement!, s, s.placement!);
            const gap = s.placement!.start - f.placement!.start - f.durationMinutes;
            if (need > 0 && gap < need) { if (kind === 'group') m.groupTravel++; else m.lecturerTravel++; }
          }
        }
      }
      if (kind === 'room') continue;
      let windows = 0, mixed = 0;
      for (const w of [WEEK_NUM, WEEK_DEN]) {
        const day = bucket.filter((c) => weekMask(c.placement!.parity) & w)
          .sort((a, b) => a.placement!.start - b.placement!.start);
        let reach = -1;
        for (const c of day) {
          if (reach >= 0 && c.placement!.start > reach) windows += this.statics.freeStarts(reach, c.placement!.start);
          reach = Math.max(reach, c.placement!.start + c.durationMinutes);
        }
        if (day.some((c) => c.isOnline) && day.some((c) => !c.isOnline)) mixed++;
      }
      if (kind === 'group') { m.groupWindows += windows / 2; m.mixedOnlineDays += mixed / 2; }
      else m.lecturerWindows += windows / 2;
    }
    m.groupWindows = Math.round(m.groupWindows);
    m.lecturerWindows = Math.round(m.lecturerWindows);
    m.mixedOnlineDays = Math.round(m.mixedOnlineDays);
    m.abstractRoomOverflow = this.overflow();
    for (const c of this.classes) {
      if (c.external || !c.placement) continue;
      for (const f of this.findings(c, c.placement)) {
        if (f.kind === 'UNAVAILABLE' || f.kind === 'DAY_CAP' || f.kind === 'ROOM_NOT_ALLOWED' || f.kind === 'WRONG_BELL') {
          m.brokenRules++;
        }
      }
    }
    return m;
  }

  /** Π₆ — see the solver's `abstractOverflowTotal`: one charge per crowded instant per week. */
  private overflow(): number {
    let n = 0;
    for (const [key, bucket] of this.abstractBuckets) {
      const cap = this.statics.abstractRoom(key.slice(0, key.lastIndexOf(':')))?.capacity ?? 0;
      if (cap <= 0 || bucket.length < 2) continue;
      for (const w of [WEEK_NUM, WEEK_DEN]) {
        const here = bucket.filter((c) => weekMask(c.placement!.parity) & w);
        for (const at of new Set(here.map((c) => c.placement!.start))) {
          const inside = here.filter((c) => c.placement!.start <= at && c.placement!.start + c.durationMinutes > at);
          if (inside.some((c) => !c.external) && inside.reduce((s, c) => s + c.studentsCount, 0) > cap) n++;
        }
      }
    }
    return n;
  }
}

/** What a board's checks look up and never change — shared by every board {@link TimetableBoard.with} makes. */
class BoardStatics {
  private readonly resolved = new Map<string, DayRules[]>();
  private readonly starts: number[];
  private readonly bySet = new Map<string, BoardBell[]>();
  private readonly abstract: Map<string, BoardAbstractRoom>;
  private readonly context: BoardContext;

  constructor(context: BoardContext) {
    this.context = context;
    this.starts = [...new Set(context.bells.map((b) => b.start))].sort((a, b) => a - b);
    for (const b of [...context.bells].sort((a, c) => a.start - c.start)) push(this.bySet, b.setId, b);
    this.abstract = new Map(context.abstractRooms.map((a) => [a.id, a]));
  }

  bellsOf(setId: string): BoardBell[] {
    return this.bySet.get(setId) ?? [];
  }

  bellAt(setId: string, start: number): BoardBell | undefined {
    return this.bellsOf(setId).find((b) => b.start === start);
  }

  abstractRoom(id: string): BoardAbstractRoom | undefined {
    return this.abstract.get(id);
  }

  rules(kind: SubjectKind, id: string, day: number): DayRules {
    const rows = kind === 'lecturer' ? this.context.lecturerConstraints
      : kind === 'group' ? this.context.groupConstraints : this.context.roomConstraints;
    const list = rows.get(id);
    if (!list?.length) return NO_RULES;
    const key = `${kind}:${id}`;
    let r = this.resolved.get(key);
    if (!r) this.resolved.set(key, r = resolveRules(list));
    return r[day] ?? NO_RULES;
  }

  /** How many bells ring in [from, to) — zero is an ordinary break, anything more a вікно. */
  freeStarts(from: number, to: number): number {
    let n = 0;
    for (const t of this.starts) {
      if (t >= to) break;
      if (t >= from) n++;
    }
    return n;
  }

  /** Minutes from one class to the next: the solver's `journeyMinutes`, rule for rule. */
  journey(a: BoardClass, p: BoardPlacement, b: BoardClass, q: BoardPlacement): number {
    if (a.isOnline && b.isOnline) return 0;
    if (a.isOnline || b.isOnline) return Math.max(0, this.context.universityCommuteMinutes);
    if (a.abstractRoomId && a.abstractRoomId === b.abstractRoomId) return 0;
    const from = this.buildingOf(a, p), to = this.buildingOf(b, q);
    if ((a.abstractRoomId && !from) || (b.abstractRoomId && !to)) {
      return Math.max(0, this.context.abstractRoomTravelMinutes);
    }
    if (!from || !to || from === to) return 0;
    return Math.max(0, this.context.buildingTravel.get(`${from}>${to}`) ?? 0);
  }

  private buildingOf(c: BoardClass, p: BoardPlacement): string | null {
    if (c.abstractRoomId) return this.abstract.get(c.abstractRoomId)?.buildingId ?? null;
    return p.roomId ? this.context.roomBuilding.get(p.roomId) ?? null : null;
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function worstOf(issues: Issue[]): Severity | null {
  return issues.some((i) => i.severity === 'hard') ? 'hard' : issues.length ? 'soft' : null;
}

/** «HH:MM» of a bell → a board bell. */
export function toBell(t: { id: string; setId: string; ordinal: number; startTime: string }): BoardBell {
  return { id: t.id, setId: t.setId, ordinal: t.ordinal, start: parseMinutes(t.startTime) };
}

export function parityName(code: number): WeekParity {
  return PARITY_NAMES[code];
}
