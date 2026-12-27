import { Component, ElementRef, Input, OnChanges, OnDestroy, OnInit, computed, inject, linkedSignal, signal,
         ChangeDetectionStrategy } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { GraphqlService } from './graphql.service';
import { AuthService } from './auth.service';
import { AccessLevel, allows, maxLevel } from './access-level';
import { Option, SearchSelect } from './search-select';
import { DAY_OF_WEEK_OPTIONS, SEMESTER_PARITY_OPTIONS, WEEK_PARITY_OPTIONS, hourTypeLabel,
         onlineClassPlatformLabel } from './entities';
import { compareUk } from './sort';
import { FilterChange, FilterOption, FilterPicker } from './filter-picker';
import { SlotPicker } from './slot-picker';
import { TimetableWeek, WeekSubject } from './timetable-week';
import { WhenVisible } from './when-visible';
import { warnBeforeLosing } from './unsaved-work';
import { AbstractRoomRef, RoomRef, Surroundings, loadSurroundings } from './timetable-surroundings';
import { BoardClass, BoardMeasure, BoardPlacement, Issue, Severity, SubjectKind, TimetableBoard, formatMinutes,
         toBell, worstOf } from './timetable-board';
import { PARITY_NAMES, parityCode, parseMinutes } from './timetable-rules';
// Types only: the solver itself must not land in the initial bundle. It is reached through the Web
// Worker, and — in the rare host with no `Worker` — through a dynamic import in runSolver().
import type {
  SolverOptions,
  SolverPlacement,
  SolverConflict,
  SolverProblem,
  SolverProgress,
  SolverRequirement,
  SolverResult
} from './timetable-solver';
import type { SerializedProblem, SolverRequest, SolverResponse } from './timetable-solver.worker';
import { CourseTagRef, courseLabel } from './course-label';
import { mutationError, pluralUk } from './wording';

/** How long the solver may run. Small faculties converge in seconds; the longest setting is for a
 *  full re-generation of a large one, where the window-reduction phase keeps paying for a while. */
const SEARCH_BUDGET_OPTIONS: Option[] = [
  { id: '10000', label: '10 секунд' },
  { id: '30000', label: '30 секунд' },
  { id: '60000', label: '1 хвилина' },
  { id: '120000', label: '2 хвилини' }
];

/** Working days a class may be put on — timetable_entries.day_of_week, 1 = Monday. */
const WORKING_DAYS = DAY_OF_WEEK_OPTIONS.map((o) => Number(o.value));

/** How many mutations are sent per GraphQL request when the plan is applied (aliased into one document). */
const APPLY_BATCH = 25;

/**
 * The first seed of the search portfolio; each worker gets `BASE_SEED + i * 7919`.
 *
 * The stride is a prime well away from the solver's mulberry32 state size, so the k streams start
 * far apart rather than a few steps into each other — two searches whose random sequences overlap
 * are one search that costs twice as much.
 */
const BASE_SEED = 20260802;

interface GroupRef {
  id: string;
  name: string;
  /** `academic_groups.students_count`, nullable — an abstract room's capacity is a ceiling on the
   *  sum of these across everything sharing it, and an unknown one counts as 0. */
  studentsCount?: number | null;
}

interface LecturerRef {
  id: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
}

interface RawEntry {
  id: string;
  dayOfWeek: number;
  weekParity: string;
  classStartTime: { id: string; ordinal: number; startTime: string };
  /** Nullable since V7: an abstract-room or online class has no room to record. */
  room: { id: string; number: string } | null;
}

interface RawWorkload {
  id: string;
  durationHours: number;
  classStartTimeSet: { id: string; name: string } | null;
  lecturers: LecturerRef[];
  academicGroups: GroupRef[];
  combinedGroups: { id: string; academicGroups: GroupRef[] }[];
  /** Where the class may be held: the union of these two, empty meaning unrestricted. */
  rooms: RoomRef[];
  roomGroups: { id: string; name: string; rooms: RoomRef[] }[];
  /** A list in GraphQL because the framework reads a join table as a many-to-many, but
   *  lecturer_workload_abstract_rooms is keyed on the workload alone, so at most one element. */
  abstractRooms?: AbstractRoomRef[] | null;
  /** Present when this workload is held online — the row's existence *is* the fact. */
  onlineClass?: { platform?: string | null } | null;
  timetableEntries: RawEntry[];
}

interface RawWorkingItem {
  id: string;
  /** Non-empty when merged into a combined_working_curriculum_item — such items are handled via
   *  the combined item instead, so they're skipped here to avoid double-counting their workload. */
  combinedWorkingCurriculumItems: { id: string }[];
  /** The specific elective chosen for this working curriculum item (working_curriculum_items.course_id),
   *  set only when the item's curriculum item course is an ELECTIVE_GROUP — see courseNameFor(). */
  course?: { id: string; name: string; semester?: number | null; tags?: CourseTagRef[] | null } | null;
  curriculumItemHours: { hourType: string; hours: number; curriculumItem: { course: { id: string; name: string; courseType: string; semester?: number | null; tags?: CourseTagRef[] | null } } };
  workloads: RawWorkload[];
}

interface RawCombinedItem {
  id: string;
  // Server-filtered to this faculty and semester parity already (see loadCombinedItems), so
  // members no longer need their own department/semester for client-side filtering.
  workingCurriculumItems: {
    id: string;
    course?: { id: string; name: string; semester?: number | null; tags?: CourseTagRef[] | null } | null;
    curriculumItemHours: { hourType: string; hours: number; curriculumItem: { course: { id: string; name: string; courseType: string; semester?: number | null; tags?: CourseTagRef[] | null } } };
  }[];
  workloads: RawWorkload[];
}

/** The discipline a block belongs to: its id, its bare name for sorting, its label for display. */
interface CourseRef {
  id: string;
  name: string;
  label: string;
}

/** One lecturer_workloads row, normalized regardless of whether it targets a working curriculum
 *  item directly or a combined_working_curriculum_item. */
interface WorkloadSource {
  workloadId: string;
  /** `courses.id` behind courseName — what the block's heading links to. */
  courseId: string;
  /** Bare `courses.name` — what `sortBlocks` collates on. */
  courseName: string;
  /** `courseName` with the course's tags in parentheses — what every heading here shows. */
  courseLabel: string;
  hourType: string;
  hours: number;
  durationHours: number;
  classStartTimeSetId: string | null;
  classStartTimeSetName: string;
  academicGroupNames: string[];
  lecturerNames: string[];
  lecturerIds: string[];
  academicGroupIds: string[];
  /** Eligible rooms (rooms ∪ roomGroups' rooms); empty means "any room of the faculty" — but only
   *  for a class that is in a room at all, see `abstractRoom` and `isOnline`. */
  roomIds: string[];
  /** The shared place this class is held in instead of a room, if any. */
  abstractRoom: AbstractRoomRef | null;
  /** Held online, so in no place at all. Overrides both of the above. */
  isOnline: boolean;
  /** `lecturer_workload_online_classes.platform`; null is legal — the row's presence is the fact,
   *  its columns only say how to attend. Shown beside «Онлайн», never used to decide anything. */
  onlinePlatform: string | null;
  /** Students attending, summed over the groups; a group with no `students_count` adds 0. */
  studentsCount: number;
  entries: RawEntry[];
}

/** One schedulable class session derived from a workload's required weekly/biweekly class count. */
interface Block {
  key: string;
  workloadId: string;
  entryId: string | null;
  courseId: string;
  /** Bare `courses.name` — sorted on. */
  courseName: string;
  /** `courseName` with the course's tags in parentheses — displayed. */
  courseLabel: string;
  hourType: string;
  durationHours: number;
  academicGroupNames: string[];
  lecturerNames: string[];
  lecturerIds: string[];
  academicGroupIds: string[];
  roomIds: string[];
  /** The shared place this class is held in instead of a room, if any (see AbstractRoomRef). */
  abstractRoom: AbstractRoomRef | null;
  /** Held online — no place at all. */
  isOnline: boolean;
  /** The platform, when the online row names one — display only. */
  onlinePlatform: string | null;
  /** Students attending, for the abstract room's capacity ceiling. */
  studentsCount: number;
  isBiweekly: boolean;
  dayOfWeek: number | null;
  /** The grid of bells this class runs on — decided per workload, not per occurrence. */
  classStartTimeSetId: string | null;
  classStartTimeSetName: string;
  classStartTimeId: string | null;
  roomId: string | null;
  weekParity: string; // 'WEEKLY' for non-biweekly blocks; 'NUMERATOR' | 'DENOMINATOR' for biweekly ones
}

interface BlockForm {
  dayOfWeek: string;
  classStartTimeId: string;
  roomId: string;
  weekParity: string;
  /** The server state this form was last seeded from — see `form()`. */
  stamp: string;
}

/** What applying the generated schedule would do, before anything is written. */
interface Plan {
  creates: { block: Block; placement: SolverPlacement }[];
  updates: { block: Block; placement: SolverPlacement }[];
  unchanged: number;
  /** Blocks the generator was told to leave alone (the "fill the gaps" mode). */
  kept: number;
  /**
   * Blocks that are scheduled today but that the solver could not place. Their rows are left
   * exactly as they are: the generator refusing to find a slot is not evidence that the deanery
   * wanted the class removed, and deleting a legal row because a heuristic ran out of options
   * would make "перевизначити весь розклад" destructive.
   */
  unresolved: Block[];
}

/** «selected» is the third way in: only the classes ticked on the board move, everything else stands. */
type GenerationMode = 'gaps' | 'all' | 'selected';
type GenerationStage = 'loading' | 'solving' | 'preview' | 'applying' | 'done' | 'error';

const PHASE_LABELS: Record<string, string> = {
  PREPARE: 'Підготовка даних',
  CONSTRUCT: 'Початкове розміщення занять',
  REPAIR: 'Усунення накладок',
  WINDOWS: 'Зменшення вікон у розкладі',
  DONE: 'Завершено'
};

/** Which classes the board shows, besides whose they are. */
type StatusFilter = '' | 'unplaced' | 'hard' | 'soft' | 'clean' | 'dirty';

/** The query parameter each filter is kept in. */
const FILTER_PARAM: Record<SubjectKind, string> = { group: 'groups', lecturer: 'lecturers', room: 'rooms' };

/** One card of the board, with what is wrong with the class as it is stored. */
interface Row {
  block: Block;
  issues: Issue[];
  severity: Severity | null;
}

/** How to put one class back where it was. */
interface UndoStep {
  workloadId: string;
  /** The row to act on; for one that was deleted, the id it had. */
  entryId: string;
  /** Where it was — null when it was nowhere, so undoing means taking it off again. */
  was: SolverPlacement | null;
  deleted: boolean;
}

interface UndoEntry {
  label: string;
  steps: UndoStep[];
}

/** What a plan is worth, in the figures the board itself is judged by. */
interface PlanImpact {
  before: BoardMeasure;
  after: BoardMeasure;
  unplacedBefore: number;
  unplacedAfter: number;
}

/** Cards rendered at once, and how many more each time the end of the list comes into view. */
const PAGE = 30;

/** How long a «Збережено» note stays, in ms — long enough to reach its «Повернути». */
const TOAST_MS = 9000;

/**
 * Faculty-wide schedule builder: auto-generates one "block" per class session required by every
 * lecturer_workload delivered by the faculty's departments (based on curriculum_item_hours.hours,
 * the semester_duration_weeks global property, and each workload's own duration_hours — see
 * classCounts()), and lets the user assign each block a day of week, class start time and room
 * (plus week parity for biweekly blocks), creating/updating/deleting the corresponding
 * timetable_entries row.
 *
 * Those blocks can also be filled in automatically: "Згенерувати розклад" hands them to the
 * client-side solver in `timetable-solver.ts` (running in a Web Worker), together with every
 * scheduling constraint that applies and with the *current* timetable of the rooms, lecturers and
 * groups this faculty shares with the rest of the university. Those shared classes are read but
 * never moved — see TIMETABLE-GENERATION.md.
 */
@Component({
  selector: 'app-faculty-timetable-list',
  templateUrl: './faculty-timetable-list.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [FormsModule, RouterLink, SearchSelect, FilterPicker, SlotPicker, TimetableWeek, WhenVisible],
  host: { '(document:keydown)': 'onKey($event)' }
})
export class FacultyTimetableList implements OnInit, OnChanges, OnDestroy {
  private gql = inject(GraphqlService);
  private auth = inject(AuthService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() { warnBeforeLosing(() => this.dirtyKeys().size > 0); }

  @Input() facultyId!: string;

  /**
   * This account's level on the факультет whose розклад is being built.
   *
   * One question for the whole board: every `timetable_entries` row written here belongs to a
   * workload of a кафедра of this факультет, and the solver writes them by the hundred in one pass,
   * so the факультет is the scope both the hand-placed and the generated writes answer to.
   */
  private facultyLevel = signal<AccessLevel | null>(null);

  /** The level in force: the факультет's own, or a stronger university-wide grant. */
  private effectiveLevel = computed(() => maxLevel(this.auth.globalLevel(), this.facultyLevel()));

  /** Placing a class, moving one, and applying a generated розклад — all creates and updates. */
  canEdit = computed(() => allows(this.effectiveLevel(), 'EDIT'));

  /** «Скасувати» on a placed class, which deletes its `timetable_entries` row. */
  canDelete = computed(() => allows(this.effectiveLevel(), 'FULL'));

  readonly hourTypeLabel = hourTypeLabel;
  readonly formatMinutes = formatMinutes;
  readonly pluralUk = pluralUk;
  readonly DAY_OF_WEEK_OPTIONS: Option[] = DAY_OF_WEEK_OPTIONS.map((o) => ({ id: o.value, label: o.label }));
  readonly BIWEEKLY_PARITY_OPTIONS: Option[] = WEEK_PARITY_OPTIONS
    .filter((o) => o.value !== 'WEEKLY')
    .map((o) => ({ id: o.value, label: o.label }));
  readonly SEMESTER_PARITY_OPTIONS = SEMESTER_PARITY_OPTIONS;
  readonly SEARCH_BUDGET_OPTIONS = SEARCH_BUDGET_OPTIONS;

  /** Which semester (by parity) to build the schedule for; defaults to the current_semester_parity
   *  global property once it loads (see loadGlobalProperties), but the user can override it. */
  selectedSemesterParity = signal('ODD');

  /** semester_duration_weeks / academic_hour_duration_minutes global properties — used to compute
   *  how many classes a workload's total hours require (see classCounts) and each class's end time
   *  (see endTimeFor). Defaults match data.sql's seed values until loadGlobalProperties resolves. */
  semesterDurationWeeks = signal(16);
  academicHourDurationMinutes = signal(40);

  /** abstract_room_travel_time_minutes — the journey to or from a shared place that has no
   *  building, which is the only figure there can be when there is no address to measure from. */
  abstractRoomTravelMinutes = signal(60);
  /** university_commute_time_minutes — how long it takes to get between home and the university,
   *  which is the gap a day mixing an online class with an in-room one has to leave. */
  universityCommuteMinutes = signal(80);

  private wciItems = signal<RawWorkingItem[]>([]);
  private combinedItems = signal<RawCombinedItem[]>([]);

  /** Every room met so far, by id: this faculty's, plus any a workload or a stored class names. */
  private rooms = signal<ReadonlyMap<string, RoomRef>>(new Map());
  roomOptions = computed<Option[]>(() => [...this.rooms().values()]
    .map((r) => ({ id: r.id, label: r.name ? `${r.number} (${r.name})` : r.number }))
    .sort((a, b) => compareUk(a.label, b.label)));
  /** Rooms belonging to this faculty — the domain a workload with no room restriction may use. */
  private facultyRoomIds = signal<string[]>([]);

  // Every derived view of the bells is a computed over one signal, not a Map filled by a
  // subscription. The blocks list sorts by start-time ordinal, so if the ordinals lived in a plain
  // Map the blocks computed would never be invalidated when they arrived — and since the times and
  // the items are independent requests, a late times response left the list mis-sorted (and an
  // early "Згенерувати" would have handed the solver no bells at all).
  private classStartTimes = signal<{ id: string; setId: string; ordinal: number; startTime: string }[]>([]);
  /** setId -> that set's times, in ordinal order. */
  private classStartTimeOptionsBySet = computed(() => {
    const bySet = new Map<string, Option[]>();
    for (const t of this.classStartTimes()) {
      const list = bySet.get(t.setId) ?? [];
      list.push({ id: t.id, label: `${t.ordinal}. ${t.startTime}` });
      bySet.set(t.setId, list);
    }
    return bySet;
  });
  private classStartTimeOrdinals = computed(() => new Map(this.classStartTimes().map((t) => [t.id, t.ordinal])));
  private classStartTimeStarts = computed(() => new Map(this.classStartTimes().map((t) => [t.id, t.startTime])));

  error = signal('');
  actionError = signal('');

  /** Per-block editable selection, keyed by Block.key — see `form()`. */
  formState: Record<string, BlockForm> = {};

  blocks = computed(() => this.buildBlocks());

  // ── The board: what is wrong, and where ───────────────────────────────────

  /** The constraints, buildings and outside classes the checks need; null until they arrive. */
  private surroundings = signal<Surroundings | null>(null);
  boardError = signal('');

  /** Every class with its surroundings, or null while those are still being read. */
  board = computed<TimetableBoard | null>(() => {
    const around = this.surroundings();
    if (!around) return null;
    const minutes = this.academicHourDurationMinutes();
    const groups = new Map<string, string>();
    const lecturers = new Map<string, string>();
    const classes: BoardClass[] = this.blocks().map((b) => {
      b.academicGroupIds.forEach((id, i) => groups.set(id, b.academicGroupNames[i]));
      b.lecturerIds.forEach((id, i) => lecturers.set(id, shortName(b.lecturerNames[i])));
      const stored = this.storedPlacement(b);
      return {
        key: b.key, external: false, title: b.courseName, hourType: hourTypeLabel(b.hourType),
        durationMinutes: b.durationHours * minutes, setId: b.classStartTimeSetId ?? '',
        lecturerIds: b.lecturerIds, groupIds: b.academicGroupIds, roomIds: b.roomIds,
        abstractRoomId: b.abstractRoom?.id ?? null, isOnline: b.isOnline, studentsCount: b.studentsCount,
        isBiweekly: b.isBiweekly, placement: stored ? this.toBoardPlacement(stored) : null
      };
    });
    for (const e of around.external) {
      e.groupIds.forEach((id, i) => { if (!groups.has(id)) groups.set(id, e.groupNames[i]); });
      const start = parseMinutes(e.startTime);
      if (start < 0) continue;
      classes.push({
        key: `external:${e.id}`, external: true, title: e.title, hourType: e.hourType,
        durationMinutes: e.durationHours * minutes, setId: '', lecturerIds: e.lecturerIds, groupIds: e.groupIds,
        roomIds: [], abstractRoomId: e.abstractRoomId, isOnline: e.isOnline, studentsCount: e.studentsCount,
        isBiweekly: e.weekParity !== 'WEEKLY',
        placement: { day: e.dayOfWeek, start, roomId: e.roomId, parity: parityCode(e.weekParity) }
      });
    }
    return new TimetableBoard(classes, {
      bells: this.classStartTimes().map(toBell), days: WORKING_DAYS, facultyRoomIds: this.facultyRoomIds(),
      lecturerConstraints: around.lecturerConstraints, groupConstraints: around.groupConstraints,
      roomConstraints: around.roomConstraints, roomBuilding: around.roomBuilding,
      buildingTravel: around.buildingTravel, abstractRooms: around.abstractRooms,
      abstractRoomTravelMinutes: this.abstractRoomTravelMinutes(),
      universityCommuteMinutes: this.universityCommuteMinutes(),
      names: {
        group: groups, lecturer: lecturers, room: new Map([...this.rooms()].map(([id, r]) => [id, r.number]))
      }
    });
  });

  /** What each stored class breaks, by block key. */
  issues = computed<Map<string, Issue[]>>(() => {
    const board = this.board();
    const map = new Map<string, Issue[]>();
    if (board) for (const c of board.classes) if (!c.external && c.placement) map.set(c.key, board.check(c.key));
    return map;
  });

  private rows = computed<Row[]>(() => {
    const issues = this.issues();
    return this.blocks().map((block) => {
      const list = issues.get(block.key) ?? [];
      return { block, issues: list, severity: worstOf(list) };
    });
  });

  /** Where a block is stored, in the shape everything else speaks; null when it is nowhere. */
  private storedPlacement(b: Block): SolverPlacement | null {
    if (!b.entryId || b.dayOfWeek == null || !b.classStartTimeId) return null;
    return {
      dayOfWeek: b.dayOfWeek, classStartTimeId: b.classStartTimeId, roomId: b.roomId,
      weekParity: b.weekParity as SolverPlacement['weekParity']
    };
  }

  private toBoardPlacement(p: SolverPlacement): BoardPlacement {
    return {
      day: p.dayOfWeek, start: parseMinutes(this.classStartTimeStarts().get(p.classStartTimeId) ?? ''),
      roomId: p.roomId, parity: parityCode(p.weekParity)
    };
  }

  private fromBoardPlacement(block: Block, p: BoardPlacement): SolverPlacement | null {
    const time = this.classStartTimes().find((t) =>
      t.setId === (block.classStartTimeSetId ?? '') && parseMinutes(t.startTime) === p.start);
    return time ? { dayOfWeek: p.day, classStartTimeId: time.id, roomId: p.roomId, weekParity: PARITY_NAMES[p.parity] } : null;
  }

  private readSurroundings(): Promise<Surroundings> {
    const lecturerIds = new Set<string>();
    const groupIds = new Set<string>();
    const roomIds = new Set<string>(this.facultyRoomIds());
    const workloadIds = new Set<string>();
    const abstractRooms: AbstractRoomRef[] = [];
    for (const b of this.blocks()) {
      b.lecturerIds.forEach((id) => lecturerIds.add(id));
      b.academicGroupIds.forEach((id) => groupIds.add(id));
      b.roomIds.forEach((id) => roomIds.add(id));
      if (b.roomId) roomIds.add(b.roomId);
      if (b.abstractRoom) abstractRooms.push(b.abstractRoom);
      workloadIds.add(b.workloadId);
    }
    return loadSurroundings((q, v) => this.request(q, v), {
      facultyId: this.facultyId, semesterParity: this.selectedSemesterParity(),
      lecturerIds, groupIds, roomIds, workloadIds, abstractRooms
    }).then((around) => { this.mergeRooms(around.rooms); return around; });
  }

  private async loadBoardContext(token: number) {
    this.boardError.set('');
    try {
      const around = await this.readSurroundings();
      if (token === this.loadToken) this.surroundings.set(around);
    } catch (e) {
      // The board can still be edited blind, exactly as it could before it was able to see.
      if (token === this.loadToken) this.boardError.set(e instanceof Error ? e.message : String(e));
    }
  }

  retryBoard() {
    void this.loadBoardContext(this.loadToken);
  }

  // ── Filters ───────────────────────────────────────────────────────────────
  //
  // Kept in the address, like the tab itself: «група ПМі-31» can be sent to a colleague, survives a
  // reload, and — since switching from one group to the next is the commonest thing done here — is what
  // the browser's Back button returns to.

  private query = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  readonly filters = computed<Record<SubjectKind, string[]>>(() => {
    const ids = (name: string) => (this.query().get(name) ?? '').split(',').filter(Boolean);
    return { group: ids(FILTER_PARAM.group), lecturer: ids(FILTER_PARAM.lecturer), room: ids(FILTER_PARAM.room) };
  });
  status = computed<StatusFilter>(() => (this.query().get('show') ?? '') as StatusFilter);
  search = computed(() => this.query().get('q') ?? '');

  anyFilter = computed(() => !!this.status() || !!this.search() || this.anySubject());
  private anySubject = computed(() => Object.values(this.filters()).some((ids) => ids.length > 0));

  /** Whether anything other than `kind` narrows the board. */
  othersActive(kind: SubjectKind): boolean {
    const f = this.filters();
    return !!this.status() || !!this.search()
      || (Object.keys(f) as SubjectKind[]).some((k) => k !== kind && f[k].length > 0);
  }

  private setQuery(queryParams: Record<string, string | null>, replaceUrl = false) {
    void this.router.navigate([], { relativeTo: this.route, queryParams, queryParamsHandling: 'merge', replaceUrl });
  }

  onFilter(kind: SubjectKind, change: FilterChange) {
    const own = { [FILTER_PARAM[kind]]: change.ids.join(',') || null };
    this.setQuery(change.leaveOthers ? { ...NO_FILTERS, ...own } : own);
  }

  /** Shows one group, lecturer or room and nothing else — what clicking a name on a card does. */
  focusOn(kind: SubjectKind, id: string) {
    this.setQuery({ ...NO_FILTERS, [FILTER_PARAM[kind]]: id });
    this.scrollToBoard();
  }

  isFocused(kind: SubjectKind, id: string): boolean {
    return this.filters()[kind].includes(id);
  }

  setStatus(status: StatusFilter) {
    this.setQuery({ show: this.status() === status ? null : status || null });
  }

  setSearch(text: string) {
    this.setQuery({ q: text || null }, true);
  }

  clearFilters() {
    this.setQuery(NO_FILTERS);
  }

  /** Whose a class is. One not placed yet belongs to the rooms it has been given to choose from. */
  private subjectIds(b: Block, kind: SubjectKind): string[] {
    if (kind === 'group') return b.academicGroupIds;
    if (kind === 'lecturer') return b.lecturerIds;
    return b.roomId ? [b.roomId] : b.dayOfWeek == null ? b.roomIds : [];
  }

  private matches(r: Row, except?: SubjectKind | 'status'): boolean {
    const f = this.filters();
    for (const kind of ['group', 'lecturer', 'room'] as const) {
      if (kind === except || !f[kind].length) continue;
      if (!this.subjectIds(r.block, kind).some((id) => f[kind].includes(id))) return false;
    }
    const q = this.search().trim().toLowerCase();
    if (q && !r.block.courseLabel.toLowerCase().includes(q)) return false;
    return except === 'status' || this.hasStatus(r, this.status());
  }

  private hasStatus(r: Row, s: StatusFilter): boolean {
    switch (s) {
      case 'unplaced': return r.block.dayOfWeek == null;
      case 'hard': return r.severity === 'hard';
      case 'soft': return r.issues.some((i) => i.severity === 'soft');
      case 'clean': return r.block.dayOfWeek != null && !r.severity;
      case 'dirty': return this.dirtyKeys().has(r.block.key);
      default: return true;
    }
  }

  shown = computed(() => this.rows().filter((r) => this.matches(r)));

  /** How many cards each status would leave, under the other filters. */
  statusCounts = computed(() => {
    const rows = this.rows().filter((r) => this.matches(r, 'status'));
    const n = (s: StatusFilter) => rows.filter((r) => this.hasStatus(r, s)).length;
    return { all: rows.length, unplaced: n('unplaced'), hard: n('hard'), soft: n('soft'), clean: n('clean'), dirty: n('dirty') };
  });

  groupChoices = computed(() => this.choices('group'));
  lecturerChoices = computed(() => this.choices('lecturer'));
  roomChoices = computed(() => this.choices('room'));

  private choices(kind: SubjectKind): FilterOption[] {
    const byId = new Map<string, FilterOption>();
    for (const r of this.rows()) {
      const inScope = this.matches(r, kind);
      const b = r.block;
      this.subjectIds(b, kind).forEach((id, i) => {
        let o = byId.get(id);
        if (!o) {
          const label = kind === 'group' ? b.academicGroupNames[i] : kind === 'lecturer' ? b.lecturerNames[i]
            : this.rooms().get(id)?.number ?? '…';
          byId.set(id, o = { id, label, count: 0, hard: 0, soft: 0 });
        }
        if (!inScope) return;
        o.count++;
        if (r.severity === 'hard') o.hard++;
        else if (r.severity === 'soft') o.soft++;
      });
    }
    return [...byId.values()].sort((a, b) => compareUk(a.label, b.label));
  }

  /** The groups, lecturers and rooms a week can be drawn for: each filter that names exactly one. */
  weekSubjects = computed<WeekSubject[]>(() => {
    const f = this.filters();
    const choices = { group: this.groupChoices(), lecturer: this.lecturerChoices(), room: this.roomChoices() };
    return (['group', 'lecturer', 'room'] as const).filter((k) => f[k].length === 1).flatMap((kind) => {
      const o = choices[kind].find((x) => x.id === f[kind][0]);
      return o ? [{ kind, id: o.id, label: kind === 'room' ? `ауд. ${o.label}` : o.label }] : [];
    });
  });
  private weekKind = signal<SubjectKind | null>(null);
  week = computed(() => this.weekSubjects().find((s) => s.kind === this.weekKind()) ?? this.weekSubjects()[0] ?? null);
  weekOpen = signal(true);

  showWeekOf(kind: SubjectKind) {
    this.weekKind.set(kind);
  }

  // ── The list ──────────────────────────────────────────────────────────────

  /** Eight hundred cards of pickers are a page a browser labours over; the end of the list asks for more. */
  private filterKey = computed(() => JSON.stringify([this.filters(), this.status(), this.search(), this.selectedSemesterParity()]));
  private limit = linkedSignal<string, number>({ source: this.filterKey, computation: () => PAGE });
  visible = computed(() => this.shown().slice(0, this.limit()));
  hasMore = computed(() => this.shown().length > this.limit());

  showMore() {
    this.limit.update((n) => n + PAGE);
  }

  /** The day heading a card starts, or '' when it is in the same day as the one above. */
  headingBefore(i: number): string {
    const rows = this.visible();
    const day = rows[i].block.dayOfWeek;
    if (i > 0 && rows[i - 1].block.dayOfWeek === day) return '';
    const n = this.shown().filter((r) => r.block.dayOfWeek === day).length;
    return `${day == null ? 'Не заплановано' : this.dayLabel(day)} · ${n}`;
  }

  flashKey = signal('');

  /** Brings another class into view, leaving the filters for a group they share when they hide it. */
  reveal(key: string, issue?: Issue) {
    let at = this.shown().findIndex((r) => r.block.key === key);
    if (at < 0 && issue?.subjectKind && issue.subjectIds.length) {
      this.setQuery({ ...NO_FILTERS, [FILTER_PARAM[issue.subjectKind]]: issue.subjectIds[0] });
    }
    setTimeout(() => {
      at = this.shown().findIndex((r) => r.block.key === key);
      if (at < 0) return;
      if (at >= this.limit()) this.limit.set(at + PAGE);
      this.flashKey.set(key);
      setTimeout(() => this.cardOf(key)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
      setTimeout(() => { if (this.flashKey() === key) this.flashKey.set(''); }, 2500);
    }, 50);
  }

  private cardOf(key: string): Element | null {
    return this.host.nativeElement.querySelector(`[data-key="${CSS.escape(key)}"]`);
  }

  private scrollToBoard() {
    setTimeout(() => {
      const top = this.host.nativeElement.querySelector('.tb-anchor');
      if (top && top.getBoundingClientRect().top < 0) top.scrollIntoView({ block: 'start' });
    }, 50);
  }

  // ── Drafts ────────────────────────────────────────────────────────────────

  /** Bumped by every edit of a card: `formState` is plain data, and a computed only follows signals. */
  private draftTick = signal(0);

  touch() {
    this.draftTick.update((n) => n + 1);
  }

  /** Cards holding a choice that has not been saved. */
  dirtyKeys = computed<ReadonlySet<string>>(() => {
    this.draftTick();
    return new Set(this.blocks().filter((b) => {
      const f = this.formState[b.key];
      return !!f && f.stamp === stampOf(b) && !sameChoice(f, seedOf(b));
    }).map((b) => b.key));
  });

  /** What each unsaved choice would break, for the ones complete enough to say. */
  private draftIssues = computed<Map<string, Issue[]>>(() => {
    const board = this.board();
    const map = new Map<string, Issue[]>();
    if (!board) return map;
    for (const b of this.blocks()) {
      if (!this.dirtyKeys().has(b.key)) continue;
      const p = this.draftPlacement(b);
      if (p) map.set(b.key, board.consider(b.key, this.toBoardPlacement(p)));
    }
    return map;
  });

  private draftPlacement(b: Block): SolverPlacement | null {
    const f = this.formState[b.key];
    if (!f?.dayOfWeek || !f.classStartTimeId) return null;
    return {
      dayOfWeek: Number(f.dayOfWeek), classStartTimeId: f.classStartTimeId,
      roomId: this.isInRoom(b) ? f.roomId || null : null,
      weekParity: (b.isBiweekly ? f.weekParity || 'NUMERATOR' : 'WEEKLY') as SolverPlacement['weekParity']
    };
  }

  /** What the foot of a card lists: the unsaved choice's problems while there is one, else the stored one's. */
  issuesOf(r: Row): Issue[] {
    return this.draftIssues().get(r.block.key) ?? r.issues;
  }

  isDraftJudged(b: Block): boolean {
    return this.draftIssues().has(b.key);
  }

  severityOf(r: Row): Severity | null {
    return worstOf(this.issuesOf(r));
  }

  resetDraft(b: Block) {
    delete this.formState[b.key];
    this.touch();
  }

  async saveDrafts() {
    for (const b of this.blocks()) {
      if (this.dirtyKeys().has(b.key) && this.canSave(b) && !(await this.save(b))) return;
    }
  }

  /**
   * The rooms offered on a card: the workload's own first, then the rest, and — once the card names an
   * hour — which of them are free then. Remembered per card and hour, since the template asks every time.
   */
  roomOptionsFor(b: Block): Option[] {
    const board = this.board();
    const all = this.roomOptions();
    if (!board) return all;
    if (this.roomCache.board !== board || this.roomCache.all !== all) this.roomCache = { board, all, lists: new Map() };
    const draft = this.draftPlacement(b);
    const at = draft ? this.toBoardPlacement(draft) : null;
    const key = `${b.key}|${at ? `${at.day}:${at.start}:${at.parity}` : ''}`;
    let list = this.roomCache.lists.get(key);
    if (!list) {
      const c = board.get(b.key)!;
      const allowed = new Set(board.allowedRooms(c));
      const rank = (id: string) => {
        if (!allowed.has(id)) return 2;
        return at && !board.roomIsFree(c, id, at) ? 1 : 0;
      };
      list = all.map((o) => ({ o, rank: rank(o.id) })).sort((x, y) => x.rank - y.rank).map(({ o, rank: r }) => ({
        id: o.id, label: r === 2 ? `${o.label} — не дозволена` : r === 1 ? `${o.label} — зайнята` : at ? `${o.label} — вільна` : o.label
      }));
      this.roomCache.lists.set(key, list);
    }
    return list;
  }
  private roomCache: { board: TimetableBoard | null; all: Option[]; lists: Map<string, Option[]> } =
    { board: null, all: [], lists: new Map() };

  // ── The start-time window ─────────────────────────────────────────────────

  pickerKey = signal<string | null>(null);
  pickerBlock = computed(() => this.blocks().find((b) => b.key === this.pickerKey()) ?? null);
  pickerDraft = signal<{ day: number | null; start: number | null; roomId: string | null; parity: number }>(
    { day: null, start: null, roomId: null, parity: 0 });

  openPicker(block: Block, at?: BoardPlacement) {
    if (!this.board() || !this.canEdit()) return;
    const f = this.form(block);
    const start = f.classStartTimeId ? parseMinutes(this.classStartTimeStarts().get(f.classStartTimeId) ?? '') : null;
    this.pickerDraft.set(at ?? {
      day: f.dayOfWeek ? Number(f.dayOfWeek) : null, start, roomId: f.roomId || null,
      parity: parityCode((block.isBiweekly ? f.weekParity || 'NUMERATOR' : 'WEEKLY') as SolverPlacement['weekParity'])
    });
    this.pickerKey.set(block.key);
  }

  openPickerFor(key: string) {
    const block = this.blocks().find((b) => b.key === key);
    if (block) this.openPicker(block);
  }

  async savePicked(p: BoardPlacement) {
    const block = this.pickerBlock();
    const placement = block && this.fromBoardPlacement(block, p);
    if (block && placement && await this.store(block, placement)) this.pickerKey.set(null);
  }

  /** A class let go over another hour of the week. Red is a question rather than a refusal. */
  onDrop(e: { key: string; placement: BoardPlacement; severity: Severity | null }) {
    const block = this.blocks().find((b) => b.key === e.key);
    if (!block) return;
    const placement = this.fromBoardPlacement(block, e.placement);
    if (e.severity === 'hard' || !placement) this.openPicker(block, e.placement);
    else void this.store(block, placement);
  }

  // ── The selection ─────────────────────────────────────────────────────────

  selection = signal<ReadonlySet<string>>(new Set());
  private lastTicked = '';

  /** Ticks one card, or with Shift everything between it and the one ticked before. */
  toggleSelect(key: string, range = false) {
    const next = new Set(this.selection());
    const on = !next.has(key);
    const keys = this.shown().map((r) => r.block.key);
    const from = keys.indexOf(this.lastTicked), to = keys.indexOf(key);
    if (range && from >= 0 && to >= 0) {
      for (const k of keys.slice(Math.min(from, to), Math.max(from, to) + 1)) if (on) next.add(k); else next.delete(k);
    } else if (on) next.add(key);
    else next.delete(key);
    this.lastTicked = key;
    this.selection.set(next);
  }

  allShownSelected = computed(() => this.shown().length > 0 && this.shown().every((r) => this.selection().has(r.block.key)));

  toggleAllShown() {
    const next = new Set(this.selection());
    const on = !this.allShownSelected();
    for (const r of this.shown()) if (on) next.add(r.block.key); else next.delete(r.block.key);
    this.selection.set(next);
  }

  clearSelection() {
    this.selection.set(new Set());
  }

  /** Classes the ticked ones collide with, that are not ticked themselves: moving one side of a clash is
   *  often impossible where moving either would do. */
  colliding = computed<string[]>(() => {
    const issues = this.issues();
    const more = new Set<string>();
    for (const key of this.selection()) {
      for (const i of issues.get(key) ?? []) {
        if (i.severity === 'hard' && i.otherKey && issues.has(i.otherKey) && !this.selection().has(i.otherKey)) more.add(i.otherKey);
      }
    }
    return [...more];
  });

  selectColliding() {
    this.selection.set(new Set([...this.selection(), ...this.colliding()]));
  }

  selectedBlocks = computed(() => this.blocks().filter((b) => this.selection().has(b.key)));

  /** Two placed classes on the same bells and the same rhythm can simply trade places — unless they are
   *  two hours of one workload, which would trade into exactly the timetable there already is. */
  canSwap = computed(() => {
    const [a, b, more] = this.selectedBlocks();
    return !!a && !!b && !more && a.dayOfWeek != null && b.dayOfWeek != null && a.workloadId !== b.workloadId
      && a.classStartTimeSetId === b.classStartTimeSetId && a.isBiweekly === b.isBiweekly
      // At one and the same hour there is nothing to exchange, and the search for a free room would still move one.
      && !(a.dayOfWeek === b.dayOfWeek && a.classStartTimeId === b.classStartTimeId && a.weekParity === b.weekParity);
  });

  async swapSelected() {
    const board = this.board();
    const [a, b] = this.selectedBlocks();
    if (!board || !this.canSwap() || !this.canEdit()) return;
    const pa = this.storedPlacement(a)!, pb = this.storedPlacement(b)!;
    // Each goes to the other's hour. It keeps its room if that is free once both have moved, and takes the
    // room the other leaves if not.
    const moved = board.with(new Map([[a.key, null], [b.key, null]]));
    const place = (block: Block, own: SolverPlacement, to: SolverPlacement): SolverPlacement => {
      const c = moved.get(block.key)!;
      const at = { ...own, dayOfWeek: to.dayOfWeek, classStartTimeId: to.classStartTimeId, weekParity: to.weekParity };
      if (!this.isInRoom(block)) return at;
      const free = (id: string | null) => !!id && moved.allowedRooms(c).includes(id) && moved.roomIsFree(c, id, this.toBoardPlacement(at));
      return free(own.roomId) || !free(to.roomId) ? at : { ...at, roomId: to.roomId };
    };
    await this.move([{ block: a, placement: place(a, pa, pb) }, { block: b, placement: place(b, pb, pa) }],
                    `обмін «${a.courseName}» і «${b.courseName}»`);
  }

  async unscheduleSelected() {
    const placed = this.selectedBlocks().filter((b) => b.entryId);
    if (!placed.length || !this.canDelete()) return;
    const undo: UndoEntry = { label: `зняття з розкладу (${placed.length})`, steps: [] };
    await this.guarded(async () => {
      try {
        for (const b of placed) await this.deleteRow(b, undo);
      } finally {
        this.remember(undo);
      }
      this.clearSelection();
      this.say(`Знято з розкладу: ${placed.length} ${pluralUk(placed.length, 'заняття', 'заняття', 'занять')}`, true);
    });
  }

  selectedPlacedCount = computed(() => this.selectedBlocks().filter((b) => b.entryId).length);

  // ── Generation state ──────────────────────────────────────────────────────

  /** What the panel is set to. */
  genMode = signal<GenerationMode>('gaps');
  /** What the run in the modal is doing — the panel's mode, or «selected» when started from the selection. */
  runMode = signal<GenerationMode>('gaps');
  /** Whether classes improved from the selection must stay in the rooms they are in. */
  keepRooms = signal(false);
  /** Whether they must stay off Saturday — a day the search has nothing against and people have. */
  spareSaturday = signal(true);
  genBudget = signal('30000');
  genOpen = signal(false);
  genStage = signal<GenerationStage>('loading');
  genProgress = signal<SolverProgress | null>(null);
  /**
   * The best progress message that **carried a timetable**, which is what «Зупинити» plans against.
   *
   * Kept apart from `genProgress` because most messages carry none — one arrives about eight times a
   * second and a schedule rides along with roughly one a second — so reading the schedule off the
   * *latest* message found nothing seven times out of eight, and stopping threw the run away.
   */
  private genSnapshot: SolverProgress | null = null;
  genResult = signal<SolverResult | null>(null);
  genPlan = signal<Plan | null>(null);
  genImpact = signal<PlanImpact | null>(null);
  genError = signal('');
  genLoadingStep = signal('');
  applyDone = signal(0);
  applyTotal = signal(0);

  /**
   * The search runs as a **portfolio**: several workers on the same problem with different seeds,
   * and the best answer wins.
   *
   * One instance at one budget ends at 26 / 33 / 43 windows on three seeds, because a stochastic search
   * settles in whichever basin its trajectory reaches and the basins differ. The best of several costs
   * nothing in wall clock, provided the runs are concurrent and each gets the **full** budget: splitting
   * one budget across sequential runs gives up more than the choice between them returns.
   *
   * One core is deliberately left to the page, which still has a modal animating on it.
   */
  private workers: Worker[] = [];
  /**
   * How many searches this run started.
   *
   * Deliberately *not* `workers.length`: that array is emptied by `terminateWorkers`, so reading it
   * to decide "have all of them reported?" would make the answer depend on whether a stop happened
   * to have run first. The count is what the arithmetic needs, so the count is what is stored.
   */
  private fleetSize = 0;
  private finished: SolverResult[] = [];
  private failures = 0;
  private cancelRequested = false;
  private genBusy = false;
  private pendingBlocks: Block[] = [];

  private initialized = false;
  /** True once the global properties (current_semester_parity, semester_duration_weeks,
   *  academic_hour_duration_minutes) have been resolved (or given up on) — see
   *  loadGlobalProperties, which items loading waits on so the first request already uses the
   *  right parity instead of firing once with a placeholder default and again right after. */
  private parityResolved = false;

  ngOnInit() {
    this.initialized = true;
    this.loadClassStartTimes();
    if (this.facultyId) {
      this.loadPermission();
      this.loadRooms();
      this.loadGlobalProperties();
    }
  }

  ngOnChanges() {
    if (!this.initialized || !this.facultyId) return;
    this.startOver();
    this.rooms.set(new Map());
    this.loadPermission();
    this.loadRooms();
    if (this.parityResolved) this.loadItems();
    else this.loadGlobalProperties();
  }

  /**
   * Asks about the факультет this board was opened on, dropping an answer that arrives after the
   * host has moved to another one — the same care every other late response on this screen is given.
   */
  private loadPermission() {
    const id = this.facultyId;
    this.facultyLevel.set(null);
    this.auth.accessLevel('FACULTY', id).subscribe({
      next: (level) => { if (id === this.facultyId) this.facultyLevel.set(level); },
      error: () => { if (id === this.facultyId) this.facultyLevel.set(null); }
    });
  }

  ngOnDestroy() {
    this.terminateWorkers();
  }

  private terminateWorkers() {
    for (const w of this.workers) w.terminate();
    this.workers = [];
  }

  /** Π₁..Π₆ — the terms a schedule has to satisfy to be usable, summed. */
  private hardOf(v: SolverResult['violations']): number {
    return v.lecturerConflicts + v.groupConflicts + v.roomConflicts
      + v.groupTravel + v.lecturerTravel + v.abstractRoomOverflow;
  }

  /**
   * A semester or faculty change fires both item loaders again. The token drops a response that
   * belongs to a selection the user has already moved off — without it, a slow first request can
   * land after a fast second one and win. Both loaders of one round share the token.
   */
  private loadToken = 0;

  /** The first load of a semester; later re-reads keep what is on screen. */
  loading = signal(true);

  private async loadItems() {
    const token = ++this.loadToken;
    try {
      await Promise.all([this.loadWorkingCurriculumItems(token), this.loadCombinedItems(token)]);
      if (token !== this.loadToken) return;
      this.error.set('');
      this.loading.set(false);
      await this.loadBoardContext(token);
    } catch (e) {
      if (token !== this.loadToken) return;
      this.error.set(e instanceof Error ? e.message : String(e));
      this.loading.set(false);
    }
  }

  onParityChange(value: string) {
    if (value === this.selectedSemesterParity()) return;
    this.selectedSemesterParity.set(value);
    this.startOver();
    this.loadItems();
  }

  /** Another semester or another faculty is another timetable: nothing done to this one applies to it. */
  private startOver() {
    this.loading.set(true);
    this.wciItems.set([]);
    this.combinedItems.set([]);
    this.surroundings.set(null);
    this.selection.set(new Set());
    this.history.set([]);
    this.pickerKey.set(null);
    this.formState = {};
    this.draftTick.update((n) => n + 1);
    this.toast.set(null);
  }

  // Filtered server-side by facultyId (an EXISTS subquery through departments) and semesterParity
  // (an EXISTS subquery through curriculum_item_hours/curriculum_items) — see
  // CurriculumSchemaConfig#configureWorkingCurriculumItem — so there's no need to fetch every
  // working curriculum item in the system and narrow it down client-side.
  private async loadWorkingCurriculumItems(token: number) {
    const q = `query($facultyId: ID, $semesterParity: String, $limit: Int!, $offset: Int!) { workingCurriculumItems { workingCurriculumItemConnection(limit: $limit, offset: $offset, facultyId: $facultyId, semesterParity: $semesterParity) { nodes {
      id
      combinedWorkingCurriculumItems { id }
      course { id name semester tags { tag } }
      curriculumItemHours { hourType hours curriculumItem { course { id name courseType semester tags { tag } } } }
      workloads { ${WORKLOAD_SELECTION} }
    } } } }`;
    const d = await this.request(q, { facultyId: this.facultyId, semesterParity: this.selectedSemesterParity(), limit: 5000, offset: 0 });
    if (token === this.loadToken) this.wciItems.set(d.workingCurriculumItems.workingCurriculumItemConnection.nodes);
  }

  // Filtered server-side by facultyId and semesterParity (EXISTS subqueries through the member
  // working curriculum items — see CurriculumSchemaConfig#configureCombinedWorkingCurriculumItem),
  // so there's no need to fetch every combined item in the system and narrow it down client-side.
  private async loadCombinedItems(token: number) {
    const q = `query($facultyId: ID, $semesterParity: String, $limit: Int!, $offset: Int!) { combinedWorkingCurriculumItems { combinedWorkingCurriculumItemConnection(limit: $limit, offset: $offset, facultyId: $facultyId, semesterParity: $semesterParity) { nodes {
      id
      workingCurriculumItems {
        id
        course { id name semester tags { tag } }
        curriculumItemHours { hourType hours curriculumItem { course { id name courseType semester tags { tag } } } }
      }
      workloads { ${WORKLOAD_SELECTION} }
    } } } }`;
    const d = await this.request(q, { facultyId: this.facultyId, semesterParity: this.selectedSemesterParity(), limit: 2000, offset: 0 });
    if (token === this.loadToken) this.combinedItems.set(d.combinedWorkingCurriculumItems.combinedWorkingCurriculumItemConnection.nodes);
  }

  private loadGlobalProperties() {
    const q = `query($parityName: ID!, $weeksName: ID!, $hourMinutesName: ID!, $abstractTravelName: ID!, $commuteName: ID!) { globalProperties {
      parity: globalProperty(name: $parityName) { value }
      weeks: globalProperty(name: $weeksName) { value }
      hourMinutes: globalProperty(name: $hourMinutesName) { value }
      abstractTravel: globalProperty(name: $abstractTravelName) { value }
      commute: globalProperty(name: $commuteName) { value }
    } }`;
    this.gql.request(q, {
      parityName: 'current_semester_parity', weeksName: 'semester_duration_weeks',
      hourMinutesName: 'academic_hour_duration_minutes',
      abstractTravelName: 'abstract_room_travel_time_minutes',
      commuteName: 'university_commute_time_minutes'
    }).subscribe({
      next: (d: any) => {
        const props = d.globalProperties;
        const parity = props.parity?.value;
        if (parity === 'ODD' || parity === 'EVEN') this.selectedSemesterParity.set(parity);
        const weeks = Number(props.weeks?.value);
        if (weeks > 0) this.semesterDurationWeeks.set(weeks);
        const hourMinutes = Number(props.hourMinutes?.value);
        if (hourMinutes > 0) this.academicHourDurationMinutes.set(hourMinutes);
        // These two differ from the three above in what a *blank* value means. They are journeys,
        // and the solver's convention is that a journey of no positive length is no journey at
        // all — so an administrator who clears one is switching the rule off, not asking for the
        // seeded default back. The row being absent entirely (a database older than V7) is the
        // only case that keeps the default.
        const minutes = (row: any) => { const n = Number(row?.value); return Number.isFinite(n) && n > 0 ? n : 0; };
        if (props.abstractTravel) this.abstractRoomTravelMinutes.set(minutes(props.abstractTravel));
        if (props.commute) this.universityCommuteMinutes.set(minutes(props.commute));
        this.parityResolved = true;
        this.loadItems();
      },
      error: () => {
        // keep the defaults if the properties can't be read, but still proceed with loading
        this.parityResolved = true;
        this.loadItems();
      }
    });
  }

  private loadRooms() {
    const q = `query($facultyId: ID, $limit: Int!) { rooms { roomConnection(limit: $limit, facultyId: $facultyId) { nodes { id number name } } } }`;
    this.gql.request(q, { facultyId: this.facultyId, limit: 1000 }).subscribe({
      next: (d: any) => {
        const nodes = d.rooms.roomConnection.nodes as RoomRef[];
        this.facultyRoomIds.set(nodes.map((r) => r.id));
        this.mergeRooms(nodes);
      },
      error: () => {}
    });
  }

  /**
   * Rooms are not only this faculty's: a workload may name a room (or a room group) belonging to
   * another faculty or to none, and an already-scheduled entry may sit in one. The dropdown has to
   * offer every such room, or opening the page would silently blank the room of an entry it can't
   * name.
   */
  private mergeRooms(rooms: RoomRef[]) {
    const byId = new Map(this.rooms());
    for (const r of rooms) if (r?.id) byId.set(r.id, r);
    this.rooms.set(byId);
  }

  /**
   * Loads every start time, grouped by the set it belongs to.
   *
   * A flat list would be wrong now that ordinals restart within each set: "2. 10:10" and
   * "2. 10:40" would sit side by side in one dropdown with nothing to tell them apart, and a class
   * could be scheduled on bells its workload does not run on. Each block is therefore offered only
   * its own set's times — see classStartTimeOptionsFor.
   */
  private loadClassStartTimes() {
    const q = `query($limit: Int!) { classStartTimes { classStartTimeConnection(limit: $limit) { nodes {
      id ordinal startTime classStartTimeSet { id }
    } } } }`;
    this.gql.request(q, { limit: 500 }).subscribe({
      next: (d: any) => {
        const nodes = [...d.classStartTimes.classStartTimeConnection.nodes]
          .sort((a: any, b: any) => a.ordinal - b.ordinal);
        this.classStartTimes.set(nodes.map((t: any) => ({
          id: t.id, setId: t.classStartTimeSet?.id ?? '', ordinal: t.ordinal, startTime: t.startTime
        })));
      },
      error: () => {}
    });
  }

  /** End time of a class starting at `startTime` and lasting `durationHours` academic hours,
   *  using the academic_hour_duration_minutes global property (see loadGlobalProperties). */
  private endTimeFor(startTime: string, durationHours: number): string {
    return formatMinutes(parseMinutes(startTime) + durationHours * this.academicHourDurationMinutes());
  }

  /**
   * The editable selection for a block, seeded from the server and refreshed only when the server
   * value it was seeded from actually changed.
   *
   * Seeding used to happen inside `buildBlocks`, which is a `computed` — so every reload (after
   * saving one block, say) silently reset every *other* block's in-progress selection, and a
   * computed was writing to state besides. Comparing the stamp keeps unsaved edits across a reload
   * while still picking up a block whose stored entry really did change.
   */
  form(block: Block): BlockForm {
    const existing = this.formState[block.key];
    if (!existing) return (this.formState[block.key] = seedOf(block));
    if (existing.stamp !== stampOf(block)) Object.assign(existing, seedOf(block));
    return existing;
  }

  /** Computed end time for a block's currently-selected class start time, or '' if none selected yet. */
  computedEndTime(block: Block): string {
    const start = this.classStartTimeStarts().get(this.form(block).classStartTimeId);
    return start ? this.endTimeFor(start, block.durationHours) : '';
  }

  private lecturerName(l: LecturerRef): string {
    return [l.lastName, l.firstName, l.middleName].filter(Boolean).join(' ');
  }

  /** Union of a workload's own academic groups and every combined group's member groups (the
   *  students actually attending), deduplicated by id. */
  private academicGroupsFor(w: RawWorkload): GroupRef[] {
    const byId = new Map<string, GroupRef>();
    for (const g of w.academicGroups ?? []) byId.set(g.id, g);
    for (const cg of w.combinedGroups ?? []) {
      for (const g of cg.academicGroups ?? []) byId.set(g.id, g);
    }
    return Array.from(byId.values());
  }

  /** Where a workload's classes may be held: the union of its named rooms and its room groups'
   *  rooms. An empty union is not "nowhere" but "anywhere" — see the backend README. */
  private eligibleRoomsFor(w: RawWorkload): RoomRef[] {
    const byId = new Map<string, RoomRef>();
    for (const r of w.rooms ?? []) byId.set(r.id, r);
    for (const rg of w.roomGroups ?? []) {
      for (const r of rg.rooms ?? []) byId.set(r.id, r);
    }
    return Array.from(byId.values());
  }

  /**
   * The discipline course of a working curriculum item is normally its curriculum item's course.
   * But when that course is an ELECTIVE_GROUP (a group of electives students choose between), the
   * curriculum item's course is just the umbrella group — the actual discipline being taught is
   * the specific elective referenced by working_curriculum_items.course_id.
   */
  private courseRefFor(wci: { course?: { id: string; name: string; semester?: number | null; tags?: CourseTagRef[] | null } | null; curriculumItemHours: { curriculumItem: { course: { id: string; name: string; courseType: string; semester?: number | null; tags?: CourseTagRef[] | null } } } }): CourseRef {
    const ci = wci.curriculumItemHours.curriculumItem;
    const c = ci.course.courseType === 'ELECTIVE_GROUP' && wci.course ? wci.course : ci.course;
    // Both, not one: the label is what every heading on this board shows, the raw name is what
    // `sortBlocks` collates on — folding tags into that would let the tag text drive the ordering
    // and split two same-named disciplines apart.
    return { id: c.id, name: c.name, label: courseLabel(c.name, c.tags, c.semester) };
  }

  private toSource(w: RawWorkload, course: CourseRef, hourType: string, hours: number): WorkloadSource {
    // Sorted before the names and the ids are taken from it: the two are parallel arrays.
    const groups = this.academicGroupsFor(w).sort((a, b) => compareUk(a.name, b.name));
    const rooms = this.eligibleRoomsFor(w);
    return {
      workloadId: w.id,
      courseId: course.id,
      courseName: course.name,
      courseLabel: course.label,
      hourType,
      hours,
      durationHours: w.durationHours,
      classStartTimeSetId: w.classStartTimeSet?.id ?? null,
      classStartTimeSetName: w.classStartTimeSet?.name ?? '',
      academicGroupNames: groups.map((g) => g.name),
      academicGroupIds: groups.map((g) => g.id),
      lecturerNames: (w.lecturers ?? []).map((l) => this.lecturerName(l)),
      lecturerIds: (w.lecturers ?? []).map((l) => l.id),
      roomIds: rooms.map((r) => r.id),
      // The three ways a class can be held are alternatives, and they override each other in this
      // order: an online class is online whatever else the workload names, and an abstract room
      // replaces the rooms rather than joining them (see the V7 migration). `abstractRooms` is a
      // list only because the framework reads a join table as a many-to-many — the primary key on
      // lecturer_workload_abstract_rooms guarantees at most one element.
      abstractRoom: (w.abstractRooms ?? [])[0] ?? null,
      isOnline: !!w.onlineClass,
      onlinePlatform: w.onlineClass?.platform ?? null,
      // A group with no students_count adds 0: an unentered figure is not evidence of a crowd, and
      // treating it as one would reject placements the data does not object to.
      studentsCount: groups.reduce((n, g) => n + (g.studentsCount ?? 0), 0),
      entries: w.timetableEntries ?? []
    };
  }

  private sources(): WorkloadSource[] {
    const out: WorkloadSource[] = [];

    // Already scoped to this faculty and semester parity server-side (see
    // loadWorkingCurriculumItems), no client-side filtering needed.
    for (const wci of this.wciItems()) {
      if ((wci.combinedWorkingCurriculumItems ?? []).length > 0) continue;
      const cih = wci.curriculumItemHours;
      const course = this.courseRefFor(wci);
      for (const w of wci.workloads ?? []) out.push(this.toSource(w, course, cih.hourType, cih.hours));
    }

    // Already scoped to this faculty and semester parity server-side (see loadCombinedItems), no
    // client-side filtering needed.
    for (const c of this.combinedItems()) {
      const first = c.workingCurriculumItems[0];
      if (!first) continue;
      const cih = first.curriculumItemHours;
      const course = this.courseRefFor(first);
      for (const w of c.workloads ?? []) out.push(this.toSource(w, course, cih.hourType, cih.hours));
    }

    return out;
  }

  /**
   * How many classes-per-week a workload's total hours require over a semester of
   * semesterDurationWeeks weeks, where one lesson = durationHours academic hours (e.g. 16 weeks *
   * 2h = 32h ≈ one weekly-recurring class). A remainder of at least half a weekly class becomes one
   * additional class held every other week (biweekly): e.g. 32h → 1 weekly class; 80h → 80/32 = 2.5
   * → 2 weekly classes + 1 biweekly class.
   */
  private classCounts(hours: number, durationHours: number, semesterWeeks: number): { weekly: number; biweekly: boolean } {
    const hoursPerWeeklyClass = semesterWeeks * durationHours;
    const perWeek = hoursPerWeeklyClass > 0 ? hours / hoursPerWeeklyClass : 0;
    const weekly = Math.floor(perWeek + 1e-9);
    const remainder = perWeek - weekly;
    return { weekly, biweekly: remainder >= 0.5 - 1e-9 };
  }

  private buildBlocks(): Block[] {
    const blocks: Block[] = [];
    const semesterWeeks = this.semesterDurationWeeks();

    for (const s of this.sources()) {
      const { weekly, biweekly } = this.classCounts(s.hours, s.durationHours, semesterWeeks);
      const weeklyEntries = s.entries.filter((e) => e.weekParity === 'WEEKLY');
      const biweeklyEntries = s.entries.filter((e) => e.weekParity !== 'WEEKLY');

      const weeklyTotal = Math.max(weekly, weeklyEntries.length);
      for (let i = 0; i < weeklyTotal; i++) blocks.push(this.makeBlock(s, weeklyEntries[i] ?? null, false, i));

      const biweeklyTotal = Math.max(biweekly ? 1 : 0, biweeklyEntries.length);
      for (let i = 0; i < biweeklyTotal; i++) blocks.push(this.makeBlock(s, biweeklyEntries[i] ?? null, true, i));
    }

    return this.sortBlocks(blocks);
  }

  private makeBlock(s: WorkloadSource, entry: RawEntry | null, isBiweekly: boolean, index: number): Block {
    // Position-based key (not entry id) so an unscheduled block keeps its form state stable across
    // the reload that follows scheduling it.
    const key = `${s.workloadId}::${isBiweekly ? 'bi' : 'wk'}::${index}`;
    const block: Block = {
      key,
      workloadId: s.workloadId,
      entryId: entry?.id ?? null,
      courseId: s.courseId,
      courseName: s.courseName,
      courseLabel: s.courseLabel,
      hourType: s.hourType,
      durationHours: s.durationHours,
      academicGroupNames: s.academicGroupNames,
      lecturerNames: s.lecturerNames,
      lecturerIds: s.lecturerIds,
      academicGroupIds: s.academicGroupIds,
      roomIds: s.roomIds,
      abstractRoom: s.abstractRoom,
      isOnline: s.isOnline,
      onlinePlatform: s.onlinePlatform,
      studentsCount: s.studentsCount,
      isBiweekly,
      dayOfWeek: entry?.dayOfWeek ?? null,
      classStartTimeSetId: s.classStartTimeSetId,
      classStartTimeSetName: s.classStartTimeSetName,
      classStartTimeId: entry?.classStartTime?.id ?? null,
      // `room` is nullable on the entry now, not only absent when the entry is: a scheduled
      // abstract-room or online class resolves it to null.
      roomId: entry?.room?.id ?? null,
      weekParity: entry?.weekParity ?? (isBiweekly ? 'NUMERATOR' : 'WEEKLY')
    };
    return block;
  }

  private sortBlocks(blocks: Block[]): Block[] {
    const parityOrder = ['WEEKLY', 'NUMERATOR', 'DENOMINATOR'];
    const scheduled = blocks.filter((b) => b.dayOfWeek != null);
    const unscheduled = blocks.filter((b) => b.dayOfWeek == null);

    unscheduled.sort((a, b) => compareUk(a.courseName, b.courseName));
    scheduled.sort((a, b) =>
      (a.dayOfWeek! - b.dayOfWeek!) ||
      (this.classStartTimeOrdinal(a.classStartTimeId) - this.classStartTimeOrdinal(b.classStartTimeId)) ||
      (parityOrder.indexOf(a.weekParity) - parityOrder.indexOf(b.weekParity)) ||
      compareUk(a.courseName, b.courseName)
    );

    // Unscheduled blocks are displayed from the beginning, ahead of every scheduled one.
    return [...unscheduled, ...scheduled];
  }

  private classStartTimeOrdinal(id: string | null): number {
    return id ? this.classStartTimeOrdinals().get(id) ?? 0 : 0;
  }

  /**
   * The times a block may be scheduled at: only those of the grid its workload runs on. Offering
   * every set's times would let a physical-education class be put on the main bells, which is the
   * very thing the sets exist to prevent — and the ordinals would collide in the dropdown.
   */
  classStartTimeOptionsFor(block: Block): Option[] {
    return this.classStartTimeOptionsBySet().get(block.classStartTimeSetId ?? '') ?? [];
  }

  unscheduledCount(): number {
    return this.blocks().filter((b) => b.dayOfWeek == null).length;
  }

  groupNames(b: Block): string {
    return b.academicGroupNames.join(', ') || '—';
  }

  lecturerNamesLabel(b: Block): string {
    return b.lecturerNames.join(', ') || '—';
  }

  /** Naming the bells helps only where classes run on more than one set of them. */
  severalBells = computed(() => new Set(this.blocks().map((b) => b.classStartTimeSetId)).size > 1);

  roomNumber(id: string): string {
    return this.rooms().get(id)?.number ?? '…';
  }

  /**
   * Whether this class is held in a room of its own — the only one of the three ways that leaves a
   * room to choose. A class in an abstract room shares a place with several others and a class held
   * online has no place at all; both write `timetable_entries.room_id = NULL`.
   */
  isInRoom(block: Block): boolean {
    return !block.isOnline && !block.abstractRoom;
  }

  /**
   * Where a class that is *not* in a room is held, for the read-only field that stands in for the
   * room dropdown. Read-only deliberately: which of the three ways a class is held is a property of
   * the workload, edited on «Призначення аудиторій», not a per-occurrence decision this board makes.
   */
  placeLabel(block: Block): string {
    if (block.isOnline) {
      return block.onlinePlatform
        ? `Онлайн (${onlineClassPlatformLabel(block.onlinePlatform)})`
        : 'Онлайн';
    }
    return block.abstractRoom?.name ?? '';
  }

  canSave(block: Block): boolean {
    const f = this.form(block);
    // Permission first, and separately from the rest: what follows asks whether the selection is a
    // complete placement, which is a different question from whether this account may store one.
    if (!this.canEdit()) return false;
    // A room is required only of a class that is in one: demanding one of an online class would
    // make an entry the generator can write impossible to correct by hand.
    return !!f.dayOfWeek && !!f.classStartTimeId
      && (!this.isInRoom(block) || !!f.roomId)
      && (!block.isBiweekly || !!f.weekParity);
  }

  /**
   * When and where a class currently sits, as a sentence — what a block shows in place of its four
   * pickers to somebody who may read the розклад but not build it. A block nobody has placed yet
   * says so, which is the state the card's red tint is already about.
   */
  scheduledLabel(block: Block): string {
    const stored = this.storedPlacement(block);
    return stored ? this.placementLabel(block, stored) : 'Не заплановано';
  }

  /** The same sentence for a placement that is only proposed. */
  placementLabel(block: Block, p: SolverPlacement): string {
    const start = this.classStartTimeStarts().get(p.classStartTimeId) ?? '';
    const span = start ? `${start}–${this.endTimeFor(start, block.durationHours)}` : '';
    const place = !this.isInRoom(block) ? this.placeLabel(block)
      : p.roomId ? `ауд. ${this.rooms().get(p.roomId)?.number ?? '—'}` : '';
    const parity = block.isBiweekly
      ? this.BIWEEKLY_PARITY_OPTIONS.find((o) => o.id === p.weekParity)?.label.toLowerCase() ?? '' : '';
    return [this.dayLabel(p.dayOfWeek), span, place, parity].filter(Boolean).join(' · ');
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  /** One write at a time: the second click of a double click must not store a second row. */
  busy = signal(false);
  toast = signal<{ text: string; undo: boolean; key: string } | null>(null);
  private toastTimer: ReturnType<typeof setTimeout> | undefined;

  private say(text: string, undo = false, key = '') {
    clearTimeout(this.toastTimer);
    this.toast.set({ text, undo, key });
    this.toastTimer = setTimeout(() => this.toast.set(null), TOAST_MS);
  }

  private async guarded(work: () => Promise<void>): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.actionError.set('');
    try {
      await work();
      return true;
    } catch (e) {
      this.actionError.set(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  save(block: Block): Promise<boolean> {
    const p = this.canSave(block) ? this.draftPlacement(block) : null;
    return p ? this.store(block, p) : Promise.resolve(false);
  }

  /** Stores one class at one placement and says so; the card, the week and the counts follow at once. */
  private store(block: Block, placement: SolverPlacement): Promise<boolean> {
    if (!this.canEdit()) return Promise.resolve(false);
    return this.guarded(async () => {
      const undo: UndoEntry = { label: `«${block.courseName}»`, steps: [] };
      await this.writeRow(block, placement, undo);
      this.remember(undo);
      this.say(`«${block.courseName}» — ${this.placementLabel(block, placement)}`, true, block.key);
    });
  }

  /** Several classes moved as one act, undone as one act. */
  private move(items: { block: Block; placement: SolverPlacement }[], label: string): Promise<boolean> {
    return this.guarded(async () => {
      const undo: UndoEntry = { label, steps: [] };
      try {
        for (const i of items) await this.writeRow(i.block, i.placement, undo);
      } finally {
        this.remember(undo);
      }
      this.say(`Збережено: ${label}`, true);
    });
  }

  /**
   * Creates or updates one `timetable_entries` row and puts the answer into the loaded data. Reading the
   * whole faculty back after every class took longer than placing one did.
   */
  private async writeRow(block: Block, placement: SolverPlacement, undo: UndoEntry) {
    const input = this.entryInput(block, placement);
    const op = block.entryId ? 'updateTimetableEntry' : 'createTimetableEntry';
    const q = block.entryId
      ? `mutation($id: ID!, $input: TimetableEntryInputPayload!) { timetableEntries { ${op}(id: $id, timetableEntry: $input) { isSuccess errorStatus } } }`
      : `mutation($input: TimetableEntryInputPayload!) { timetableEntries { ${op}(timetableEntry: $input) { isSuccess errorStatus data { id } } } }`;
    const d = await this.request(q, block.entryId ? { id: block.entryId, input } : { input });
    const res = d.timetableEntries[op];
    if (!res.isSuccess) throw new Error(mutationError(res.errorStatus, 'Помилка операції'));
    const id = block.entryId ?? res.data.id;
    undo.steps.push({ workloadId: block.workloadId, entryId: id, was: this.storedPlacement(block), deleted: false });
    // A stored class takes the first free position of its workload, which need not be the card it was
    // saved from — the draft has done its work either way, and would otherwise reappear on that card.
    delete this.formState[block.key];
    this.patchRow(block.workloadId, id, placement);
    this.touch();
  }

  private async deleteRow(block: Block, undo: UndoEntry) {
    const was = this.storedPlacement(block);
    await this.deleteById(block.entryId!);
    undo.steps.push({ workloadId: block.workloadId, entryId: block.entryId!, was, deleted: true });
    delete this.formState[block.key];
    this.patchRow(block.workloadId, block.entryId!, null);
    this.touch();
  }

  private async deleteById(id: string) {
    const d = await this.request(`mutation($id: ID!) { timetableEntries { deleteTimetableEntry(id: $id) { isSuccess errorStatus } } }`, { id });
    const res = d.timetableEntries.deleteTimetableEntry;
    if (!res.isSuccess) throw new Error(mutationError(res.errorStatus, 'Помилка видалення'));
  }

  /** Replaces, adds or (with null) removes one stored class in the data the blocks are built from. */
  private patchRow(workloadId: string, entryId: string, p: SolverPlacement | null) {
    const time = p && this.classStartTimes().find((t) => t.id === p.classStartTimeId);
    const entry: RawEntry | null = p && time ? {
      id: entryId, dayOfWeek: p.dayOfWeek, weekParity: p.weekParity,
      classStartTime: { id: time.id, ordinal: time.ordinal, startTime: time.startTime },
      room: p.roomId ? { id: p.roomId, number: this.rooms().get(p.roomId)?.number ?? '' } : null
    } : null;
    const patch = <T extends { workloads: RawWorkload[] }>(items: T[]): T[] => items.map((item) =>
      !item.workloads?.some((w) => w.id === workloadId) ? item : {
        ...item,
        workloads: item.workloads.map((w) => {
          if (w.id !== workloadId) return w;
          const old = w.timetableEntries ?? [];
          const known = old.some((e) => e.id === entryId);
          return {
            ...w,
            timetableEntries: !entry ? old.filter((e) => e.id !== entryId)
              : known ? old.map((e) => (e.id === entryId ? entry : e)) : [...old, entry]
          };
        })
      });
    this.wciItems.update(patch);
    this.combinedItems.update(patch);
  }

  remove(block: Block) {
    if (!block.entryId) return;
    // Taking a class out of the розклад deletes its row rather than blanking it, so it asks for
    // «Повний доступ» — a деканат trusted to move a пара is not thereby trusted to unschedule it.
    if (!this.canDelete()) {
      this.actionError.set('Зняття заняття з розкладу потребує рівня доступу «Повний доступ» до факультету.');
      return;
    }
    void this.guarded(async () => {
      const undo: UndoEntry = { label: `«${block.courseName}»`, steps: [] };
      await this.deleteRow(block, undo);
      this.remember(undo);
      this.say(`«${block.courseName}» знято з розкладу`, true);
    });
  }

  private reloadItems() {
    void this.loadItems();
  }

  // ── Undo ──────────────────────────────────────────────────────────────────

  /** What was done on this page, latest last. It lives as long as the page: another person's edits do not
   *  wait, and a list that outlived a reload would put back things nobody remembers. */
  history = signal<UndoEntry[]>([]);
  lastDone = computed(() => this.history().at(-1) ?? null);
  /** Taking back a class that was not there before deletes its row, which is a level of its own. */
  canUndo = computed(() => !!this.lastDone() && this.canEdit() && (this.canDelete() || this.lastDone()!.steps.every((s) => s.was)));
  /** A deleted row comes back under a new id; anything older that names the old one is led here. */
  private reborn = new Map<string, string>();

  private remember(entry: UndoEntry) {
    if (entry.steps.length) this.history.update((h) => [...h, entry].slice(-50));
  }

  async undo() {
    const last = this.lastDone();
    if (!last || !this.canEdit()) return;
    if (!this.canUndo()) {
      this.actionError.set('Щоб скасувати додавання заняття, потрібен рівень доступу «Повний доступ» до факультету.');
      return;
    }
    await this.guarded(async () => {
      const left = [...last.steps];
      try {
        while (left.length) {
          await this.takeBack(left.at(-1)!);
          left.pop();
        }
      } finally {
        this.history.update((h) => [...h.slice(0, -1), ...(left.length ? [{ ...last, steps: left }] : [])]);
        this.touch();
      }
      this.say(`Скасовано: ${last.label}`);
    });
  }

  private async takeBack(s: UndoStep) {
    const id = this.reborn.get(s.entryId) ?? s.entryId;
    if (!s.was) {
      await this.deleteById(id);
      this.patchRow(s.workloadId, id, null);
      return;
    }
    const input = { ...s.was, workloadId: s.workloadId };
    const op = s.deleted ? 'createTimetableEntry' : 'updateTimetableEntry';
    const d = s.deleted
      ? await this.request(`mutation($input: TimetableEntryInputPayload!) { timetableEntries { createTimetableEntry(timetableEntry: $input) { isSuccess errorStatus data { id } } } }`, { input })
      : await this.request(`mutation($id: ID!, $input: TimetableEntryInputPayload!) { timetableEntries { updateTimetableEntry(id: $id, timetableEntry: $input) { isSuccess errorStatus } } }`, { id, input });
    const res = d.timetableEntries[op];
    if (!res.isSuccess) throw new Error(mutationError(res.errorStatus, 'Помилка операції'));
    if (s.deleted) this.reborn.set(s.entryId, res.data.id);
    this.patchRow(s.workloadId, s.deleted ? res.data.id : id, s.was);
  }

  onKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && this.pickerKey() && !this.busy()) { this.pickerKey.set(null); return; }
    const typing = (e.target as HTMLElement | null)?.closest?.('input, textarea, select');
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.code === 'KeyZ' && !typing && !this.pickerKey() && !this.genOpen()) {
      e.preventDefault();
      void this.undo();
    }
  }

  // ── Automatic generation ──────────────────────────────────────────────────

  private request<T = any>(query: string, variables: Record<string, any> = {}): Promise<T> {
    return firstValueFrom(this.gql.request<T>(query, variables));
  }

  /** Blocks the generator is allowed to move, given the chosen mode. */
  private targetBlocks(mode: GenerationMode): Block[] {
    const all = this.blocks();
    if (mode === 'selected') return all.filter((b) => this.selection().has(b.key));
    return mode === 'all' ? all : all.filter((b) => b.entryId == null);
  }

  generatableCount(): number {
    return this.targetBlocks(this.genMode()).length;
  }

  setMode(mode: GenerationMode) {
    this.genMode.set(mode);
  }

  /** The selection's own run: the ticked classes are moved, the rest of the timetable stands. */
  improveSelected() {
    void this.generate('selected');
  }

  async generate(mode: GenerationMode = this.genMode()) {
    // Without this, closing the modal and starting again would queue a second `solve` behind a
    // still-running first one, and the *old* result would arrive first and be planned against the
    // new block list.
    if (this.genBusy) return;
    // A search that can take two minutes of somebody's CPU, whose single outcome is «Застосувати».
    // Refusing to start it is not a convenience here: running it for an account that may not write
    // the schedule would end at a button that cannot be pressed, which is worse than not offering
    // the search. The panel is not drawn without EDIT either.
    if (!this.canEdit()) return;
    if (this.targetBlocks(mode).length === 0) return;
    this.runMode.set(mode);
    this.genBusy = true;
    this.cancelRequested = false;
    this.genError.set('');
    this.genResult.set(null);
    this.genPlan.set(null);
    this.genImpact.set(null);
    this.genProgress.set(null);
    this.genSnapshot = null;
    this.applyDone.set(0);
    this.applyTotal.set(0);
    this.genStage.set('loading');
    this.genOpen.set(true);

    try {
      const problem = await this.buildProblem();
      if (this.cancelRequested) { this.genOpen.set(false); return; }
      this.genStage.set('solving');
      await this.runSolver(problem);
    } catch (e) {
      this.genBusy = false;
      this.genError.set(e instanceof Error ? e.message : String(e));
      this.genStage.set('error');
    }
  }

  /**
   * Everything the solver needs: the blocks, bells and settings already in memory, and
   * {@link loadSurroundings} — the constraints, the buildings, and the classes other faculties hold with
   * the same people and in the same rooms — read again now, because a run started from an hour-old page
   * would otherwise schedule into what somebody has since taken.
   *
   * Those outside classes are what makes this correct inside a shared university: they are loaded as
   * *immovable*, so the generator schedules around them and never rewrites them.
   */
  private async buildProblem(): Promise<SolverProblem> {
    const mode = this.runMode();
    const all = this.blocks();
    const target = new Set(this.targetBlocks(mode).map((b) => b.key));
    this.pendingBlocks = all;

    this.genLoadingStep.set('Читаємо обмеження та поточний розклад спільних аудиторій, викладачів і груп…');
    const around = await this.readSurroundings();
    this.surroundings.set(around);

    // «Не змінювати аудиторії» narrows a class to the room it is in; one with no room yet still needs any.
    const roomsFor = (b: Block) =>
      mode === 'selected' && this.keepRooms() && target.has(b.key) && b.roomId ? [b.roomId] : b.roomIds;

    // `locked` keeps a class where it is, which says nothing about one that is nowhere: the solver would
    // place it. Outside the selection such a class is simply not part of the problem.
    const taking = all.filter((b) => target.has(b.key) || this.storedPlacement(b));
    const requirements: SolverRequirement[] = taking.map((b) => ({
      key: b.key,
      workloadId: b.workloadId,
      entryId: b.entryId,
      courseName: b.courseLabel,
      hourType: hourTypeLabel(b.hourType),
      durationHours: b.durationHours,
      classStartTimeSetId: b.classStartTimeSetId ?? '',
      lecturerIds: b.lecturerIds,
      groupIds: b.academicGroupIds,
      roomIds: roomsFor(b),
      abstractRoomId: b.abstractRoom?.id ?? null,
      isOnline: b.isOnline,
      studentsCount: b.studentsCount,
      isBiweekly: b.isBiweekly,
      // No `&& b.roomId` any more: a scheduled abstract-room or online class has no room, and
      // requiring one would hide its existing placement from the solver and let the rest of the
      // run schedule into a slot the timetable still occupies.
      current: b.entryId && b.dayOfWeek != null && b.classStartTimeId
        ? {
            dayOfWeek: b.dayOfWeek,
            classStartTimeId: b.classStartTimeId,
            roomId: b.roomId,
            weekParity: (b.weekParity as SolverPlacement['weekParity'])
          }
        : null,
      locked: !target.has(b.key)
    }));

    return {
      requirements,
      fixedEntries: around.external,
      classTimes: this.classStartTimes(),
      rooms: this.facultyRoomIds(),
      academicHourMinutes: this.academicHourDurationMinutes(),
      days: mode === 'selected' && this.spareSaturday() ? WORKING_DAYS.filter((d) => d < 6) : WORKING_DAYS,
      lecturerConstraints: around.lecturerConstraints,
      groupConstraints: around.groupConstraints,
      roomConstraints: around.roomConstraints,
      roomBuilding: around.roomBuilding,
      buildingTravel: around.buildingTravel,
      abstractRooms: around.abstractRooms,
      abstractRoomTravelMinutes: this.abstractRoomTravelMinutes(),
      universityCommuteMinutes: this.universityCommuteMinutes()
    };
  }

  /**
   * What kind of clash this is, in the words the reader entered the data in. The travel kinds are
   * not overlaps at all — the two classes simply sit closer together than the walk between their
   * корпуси allows — so naming them «накладка» without qualification would send someone looking for
   * a double booking that is not there.
   */
  conflictKindLabel(kind: SolverConflict['kind']): string {
    switch (kind) {
      case 'LECTURER':        return 'викладач';
      case 'GROUP':           return 'група';
      case 'ROOM':            return 'аудиторія';
      case 'GROUP_TRAVEL':    return 'група не встигає перейти між корпусами';
      case 'LECTURER_TRAVEL': return 'викладач не встигає перейти між корпусами';
      case 'ABSTRACT_ROOM_CAPACITY': return 'перевищено місткість спільного місця';
    }
  }

  /**
   * How long this run may search. The panel asks; a selection does not, because a handful of classes in a
   * timetable that stands still is a small problem and the right figure follows from its size.
   */
  runBudget(): number {
    if (this.runMode() !== 'selected') return Number(this.genBudget()) || 30_000;
    const n = this.selection().size;
    return n <= 15 ? 3_000 : n <= 60 ? 8_000 : n <= 200 ? 20_000 : 45_000;
  }

  /** Only what the panel decides; everything else comes from the solver's own DEFAULT_OPTIONS. */
  private solverOptions(): Partial<SolverOptions> {
    return { timeLimitMs: this.runBudget() };
  }

  private async runSolver(problem: SolverProblem) {
    const serialized: SerializedProblem = {
      ...problem,
      lecturerConstraints: [...problem.lecturerConstraints.entries()],
      groupConstraints: [...problem.groupConstraints.entries()],
      roomConstraints: [...problem.roomConstraints.entries()],
      roomBuilding: [...problem.roomBuilding.entries()],
      buildingTravel: [...problem.buildingTravel.entries()]
    };
    const options = this.solverOptions();

    if (typeof Worker === 'undefined') {
      // No worker available (a test host, say): run inline, imported on demand so the solver never
      // reaches the initial bundle. The page will not repaint until the budget is spent, which is
      // exactly why the worker exists.
      const { solveTimetable } = await import('./timetable-solver');
      const result = solveTimetable(problem, options, (p) => this.onProgress(p), () => this.cancelRequested);
      this.onSolved(result);
      return;
    }

    this.terminateWorkers();
    this.finished = [];
    this.failures = 0;

    const count = this.workerCount(problem.requirements.length);
    this.fleetSize = count;
    // The loop is synchronous, so no worker's first message can be delivered until every worker has
    // been spawned — a `done` cannot arrive while the fleet is still half-built and finish the run
    // early. `fleetSize` is set before the loop rather than after it for the same reason: it is the
    // value every handler reads.
    for (let i = 0; i < count; i++) {
      // Same problem, same budget, different seed — that is the whole of the portfolio.
      const seeded: Partial<SolverOptions> = { ...options, seed: BASE_SEED + i * 7919 };
      this.workers.push(this.spawnWorker({ type: 'solve', problem: serialized, options: seeded }));
    }
  }

  /**
   * How many searches to run at once. One core is left for the page, and the fleet is capped at
   * four: best-of-k has sharply diminishing returns — the measured spread is between the best and
   * the median, and a fifth seed moves the best very little — while every extra worker copies the
   * whole problem into another heap.
   */
  private workerCount(blocks: number): number {
    const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency : 2;
    let fleet = Math.max(1, Math.min(4, cores - 1));
    // Every worker holds its own copy of the schedule and its indexes. Measured under Node, a
    // 12,800-class instance costs about 250 MB of heap per search, so four of them would ask a
    // browser tab for a gigabyte — a trade worth making at faculty scale and not at university
    // scale. A faculty is a few thousand classes and stays on the full fleet.
    if (blocks > 8000) fleet = Math.min(fleet, 2);
    else if (blocks > 4000) fleet = Math.min(fleet, 3);
    return fleet;
  }

  private spawnWorker(request: SolverRequest): Worker {
    const worker = new Worker(new URL('./timetable-solver.worker', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<SolverResponse>) => {
      if (data.type === 'progress') this.onProgress(data.progress);
      else if (data.type === 'done') this.onWorkerDone(data.result);
      else this.onWorkerFailed(data.message);
    };
    worker.onerror = (e) => this.onWorkerFailed(e.message || 'Помилка обчислення розкладу');
    worker.postMessage(request);
    return worker;
  }

  /**
   * Progress from whichever worker is currently ahead.
   *
   * The modal shows one search, not k, because k progress bars would say nothing a reader can act
   * on. Ties go to the newer message, which keeps the iteration counter moving. A message with a
   * schedule in it is also kept, by the same rule, as what «Зупинити й показати результат» will use.
   */
  private onProgress(p: SolverProgress) {
    const beats = (cur: SolverProgress | null): boolean => {
      // The preparation message describes the timetable as it stood before the run, not a candidate.
      if (!cur || cur.phase === 'PREPARE') return true;
      if (p.phase === 'PREPARE') return false;
      return this.compareOutcomes(p.unplaced, p.hardTotal, p.objective,
                                  cur.unplaced, cur.hardTotal, cur.objective) <= 0;
    };
    if (p.assignments?.length && beats(this.genSnapshot)) this.genSnapshot = p;
    if (beats(this.genProgress())) this.genProgress.set(p);
  }

  /**
   * The order every "is this better" here uses, and the one the solver picks its own incumbent by:
   * fewest classes with no place, then fewest violations, then f(σ). A missing class appears in no Π
   * term, so without the first of those a timetable that dropped one would win on the other two.
   */
  private compareOutcomes(unA: number, hardA: number, fA: number, unB: number, hardB: number, fB: number): number {
    return unA - unB || hardA - hardB || fA - fB;
  }

  /**
   * A worker finished. The run is over when all of them have, and the best answer wins — or at once,
   * when this one is a complete timetable with f(σ) = 0: a small faculty reaches that in a second, no
   * other seed can beat it, and the rest of the fleet would spend the whole budget finding out.
   */
  private onWorkerDone(result: SolverResult) {
    if (!this.genBusy) return;
    if (result.objective === 0 && result.unplaced.length === 0) {
      this.terminateWorkers();
      this.onSolved(result);
      return;
    }
    this.finished.push(result);
    this.finishIfFleetIdle();
  }

  /**
   * The run ends when every worker has either returned or failed, and the best answer wins, by
   * `compareOutcomes`.
   */
  private finishIfFleetIdle() {
    if (this.finished.length + this.failures < this.fleetSize) return;
    if (!this.finished.length) return;   // all failed: onWorkerFailed has already reported it

    let best = this.finished[0];
    for (const r of this.finished) {
      if (this.compareOutcomes(r.unplaced.length, this.hardOf(r.violations), r.objective,
                               best.unplaced.length, this.hardOf(best.violations), best.objective) < 0) best = r;
    }
    this.terminateWorkers();
    this.onSolved(best);
  }

  /**
   * One search failing is not the run failing — the others are still going, and any of them can
   * answer. Only a fleet that has *all* failed is an error the user needs to see.
   */
  private onWorkerFailed(message: string) {
    if (!this.genBusy) return;
    this.failures++;
    if (this.failures >= this.fleetSize) {
      this.genBusy = false;
      this.terminateWorkers();
      this.genError.set(message);
      this.genStage.set('error');
      return;
    }
    this.finishIfFleetIdle();
  }

  private onSolved(result: SolverResult) {
    if (!this.genBusy) return;
    this.genBusy = false;
    this.present(result);
  }

  /** Shows what a run came to, whether it finished or was stopped. */
  private present(result: SolverResult) {
    const board = this.board();
    const plan = this.buildPlan(result);
    if (board) {
      if (this.runMode() === 'selected') this.keepWhatHelps(plan, board);
      const unplacedBefore = this.pendingBlocks.filter((b) => b.dayOfWeek == null).length;
      this.genImpact.set({
        before: board.measure(),
        after: board.with(this.planChanges(plan)).measure(),
        unplacedBefore,
        unplacedAfter: unplacedBefore - plan.creates.length
      });
    }
    this.genResult.set(result);
    this.genPlan.set(plan);
    this.genStage.set('preview');
  }

  private planChanges(plan: Plan): Map<string, BoardPlacement | null> {
    return new Map([...plan.creates, ...plan.updates].map((c) => [c.block.key, this.toBoardPlacement(c.placement)]));
  }

  /**
   * Drops every move the result does not need.
   *
   * The search is indifferent to where a class was, so asked to improve ten it will happily move all ten
   * to gain what moving two gains. Somebody who ticked ten classes did not ask for that: each move here is
   * taken back in turn, and stays back unless the timetable is worse for it. If what remains is no better
   * than the timetable as it stands, nothing is proposed at all.
   */
  private keepWhatHelps(plan: Plan, board: TimetableBoard) {
    const cost = (b: TimetableBoard) => {
      const m = b.measure();
      return 1000 * this.hardTotal(m) + 6 * m.mixedOnlineDays + 4 * m.groupWindows + m.lecturerWindows;
    };
    const changes = this.planChanges(plan);
    let best = cost(board.with(changes));
    // Each trial weighs the whole faculty again, about ten milliseconds of it. A few hundred moves would
    // hold the page for seconds, and by then nobody is counting which of them were strictly needed.
    const until = Date.now() + 1500;
    for (let pass = 0, moved = true; moved && pass < 4; pass++) {
      moved = false;
      for (const u of [...plan.updates]) {
        if (Date.now() > until) break;
        const without = new Map(changes);
        without.delete(u.block.key);
        const c = cost(board.with(without));
        if (c > best) continue;
        best = c;
        changes.delete(u.block.key);
        plan.updates = plan.updates.filter((x) => x !== u);
        plan.unchanged++;
        moved = true;
      }
    }
    if (!plan.creates.length && plan.updates.length && best >= cost(board)) {
      plan.unchanged += plan.updates.length;
      plan.updates = [];
    }
  }

  /** The plan's worth as lines a person can compare: what is wrong now, and what will be. */
  impactLines(im: PlanImpact): { label: string; before: number; after: number }[] {
    const { before: a, after: b } = im;
    return [
      { label: 'Не заплановано занять', before: im.unplacedBefore, after: im.unplacedAfter },
      { label: 'Накладки викладачів, груп та аудиторій', before: a.lecturerConflicts + a.groupConflicts + a.roomConflicts,
        after: b.lecturerConflicts + b.groupConflicts + b.roomConflicts },
      { label: 'Інші порушення: переходи, місткість, обмеження',
        before: a.groupTravel + a.lecturerTravel + a.abstractRoomOverflow + a.brokenRules,
        after: b.groupTravel + b.lecturerTravel + b.abstractRoomOverflow + b.brokenRules },
      { label: 'Вікна груп', before: a.groupWindows, after: b.groupWindows },
      { label: 'Вікна викладачів', before: a.lecturerWindows, after: b.lecturerWindows },
      { label: 'Дні, де змішані онлайн та аудиторія', before: a.mixedOnlineDays, after: b.mixedOnlineDays }
    ].filter((l) => l.before || l.after);
  }

  /** What makes a timetable impossible to follow, summed — the solver's six terms and the broken rules. */
  hardTotal(m: BoardMeasure): number {
    return m.lecturerConflicts + m.groupConflicts + m.roomConflicts + m.groupTravel + m.lecturerTravel
      + m.abstractRoomOverflow + m.brokenRules;
  }

  /** Turns the solver's assignments into the exact set of writes they imply. */
  private buildPlan(result: SolverResult): Plan {
    const byKey = new Map(this.pendingBlocks.map((b) => [b.key, b]));
    const plan: Plan = { creates: [], updates: [], unchanged: 0, kept: 0, unresolved: [] };
    const touched = new Set<string>();

    for (const a of result.assignments) {
      const block = byKey.get(a.key);
      if (!block) continue;
      touched.add(a.key);
      if (!a.placement) {
        if (block.entryId) plan.unresolved.push(block);
        continue;
      }
      if (!block.entryId) {
        plan.creates.push({ block, placement: a.placement });
        continue;
      }
      // Both sides of the room comparison are `string | null` since V7: an abstract-room or online
      // class stores no room, so `null === null` is exactly the "unchanged" it should be, and a
      // class that gained or lost a room compares unequal and is written. No `??` needed — the two
      // are read from the same nullable column.
      const same = block.dayOfWeek === a.placement.dayOfWeek
        && block.classStartTimeId === a.placement.classStartTimeId
        && block.roomId === a.placement.roomId
        && block.weekParity === a.placement.weekParity;
      if (same) plan.unchanged++;
      else plan.updates.push({ block, placement: a.placement });
    }
    plan.kept = this.pendingBlocks.filter((b) => !touched.has(b.key)).length;
    return plan;
  }

  planChangeCount(): number {
    const p = this.genPlan();
    if (!p) return 0;
    return p.creates.length + p.updates.length;
  }

  /**
   * Stops the search.
   *
   * The solver is one synchronous loop, so the worker cannot read a `cancel` message until it has
   * finished — posting one would do nothing for up to two minutes. Terminating is the only thing
   * that actually stops it, which is why a progress message carries the best schedule so far about
   * once a second: «Зупинити» keeps the last of those and drops the worker.
   */
  private stopSolver() {
    this.cancelRequested = true;
    this.genBusy = false;
    const request: SolverRequest = { type: 'cancel' };
    for (const w of this.workers) {
      w.postMessage(request);   // honoured by an inline (non-worker) run
      w.terminate();
    }
    this.workers = [];
  }

  /** Stop early and plan the best timetable any progress message has carried so far. */
  stopAndShow() {
    const p = this.genSnapshot;
    this.stopSolver();
    if (!p?.assignments?.length) {
      this.genOpen.set(false);
      return;
    }
    const missing = new Set(p.assignments.filter((a) => !a.placement).map((a) => a.key));
    const partial: SolverResult = {
      assignments: p.assignments,
      objective: p.objective,
      violations: p.violations,
      // The snapshot says which classes it has no place for; the solver would have said why. An empty list
      // here read as "everything was placed", which is the one thing a stopped run may not imply.
      unplaced: this.pendingBlocks
        .filter((b) => missing.has(b.key))
        .map((b) => ({
          key: b.key,
          courseName: b.courseName,
          hourType: b.hourType,
          reason: 'пошук зупинено раніше, ніж для заняття знайшлося місце'
        })),
      conflicts: [],
      iterations: p.iteration,
      elapsedMs: p.elapsedMs,
      history: []
    };
    this.present(partial);
  }

  closeGeneration() {
    if (this.genStage() === 'applying') return;
    this.stopSolver();
    this.genOpen.set(false);
  }

  /** Writes the plan: updates, then creates, batched into aliased documents. Nothing is deleted. */
  async applyPlan() {
    const plan = this.genPlan();
    if (!plan) return;
    // The heaviest write in the application: an entire faculty's розклад, batched into aliased
    // documents and sent in one go. Creates and updates only — nothing here is deleted — so EDIT is
    // the level it asks for, checked once before the first batch rather than per entry.
    if (!this.canEdit()) {
      this.genError.set('Застосування розкладу потребує рівня доступу «Редагування» до факультету.');
      this.genStage.set('error');
      return;
    }
    const total = this.planChangeCount();
    if (total === 0) { this.genStage.set('done'); return; }

    this.applyTotal.set(total);
    this.applyDone.set(0);
    this.genStage.set('applying');
    this.genError.set('');
    // Filled as rows are written, so a run that fails half-way can still be taken back.
    const undo: UndoEntry = {
      label: `${this.runMode() === 'selected' ? 'покращення вибраних' : 'згенерований розклад'} (${total})`, steps: []
    };

    try {
      // Moves before additions: an update frees the slot it leaves, so a class created into that
      // slot never briefly shares it with the class being moved out of it.
      await this.applyUpdates(plan.updates, undo);
      await this.applyCreates(plan.creates, undo);
      this.genStage.set('done');
      if (this.runMode() === 'selected') this.selection.set(new Set());
      this.reloadItems();
    } catch (e) {
      this.genError.set(e instanceof Error ? e.message : String(e));
      this.genStage.set('error');
      this.reloadItems();
    } finally {
      this.remember(undo);
    }
  }

  /**
   * One `timetable_entries` row's input payload. `roomId` may legitimately be null since V7 — a
   * class held in an abstract room has nothing to allocate and one held online has nowhere to be,
   * and *which* of the two it is is read from the workload rather than copied onto the entry.
   */
  private entryInput(block: Block, p: SolverPlacement) {
    return {
      dayOfWeek: p.dayOfWeek,
      weekParity: block.isBiweekly ? p.weekParity : 'WEEKLY',
      workloadId: block.workloadId,
      classStartTimeId: p.classStartTimeId,
      // The solver already returns null for a class held in an abstract room or online; asking the
      // block the same question here keeps the invariant beside the write instead of two files away.
      roomId: this.isInRoom(block) ? p.roomId : null
    };
  }

  private async applyCreates(items: { block: Block; placement: SolverPlacement }[], undo: UndoEntry) {
    for (let from = 0; from < items.length; from += APPLY_BATCH) {
      const chunk = items.slice(from, from + APPLY_BATCH);
      const args = chunk.map((_, i) => `$i${i}: TimetableEntryInputPayload!`).join(', ');
      const fields = chunk.map((_, i) => `m${i}: createTimetableEntry(timetableEntry: $i${i}) { isSuccess errorStatus data { id } }`).join('\n');
      const vars: Record<string, any> = {};
      chunk.forEach((c, i) => { vars[`i${i}`] = this.entryInput(c.block, c.placement); });
      const d = await this.request(`mutation(${args}) { timetableEntries { ${fields} } }`, vars);
      chunk.forEach((c, i) => {
        const id = d.timetableEntries[`m${i}`]?.data?.id;
        if (id) undo.steps.push({ workloadId: c.block.workloadId, entryId: id, was: null, deleted: false });
      });
      this.checkBatch(d.timetableEntries, chunk.length, 'створення');
      this.applyDone.update((n) => n + chunk.length);
    }
  }

  private async applyUpdates(items: { block: Block; placement: SolverPlacement }[], undo: UndoEntry) {
    for (let from = 0; from < items.length; from += APPLY_BATCH) {
      const chunk = items.slice(from, from + APPLY_BATCH);
      const args = chunk.map((_, i) => `$id${i}: ID!, $i${i}: TimetableEntryInputPayload!`).join(', ');
      const fields = chunk.map((_, i) => `m${i}: updateTimetableEntry(id: $id${i}, timetableEntry: $i${i}) { isSuccess errorStatus }`).join('\n');
      const vars: Record<string, any> = {};
      chunk.forEach((c, i) => {
        vars[`id${i}`] = c.block.entryId;
        vars[`i${i}`] = this.entryInput(c.block, c.placement);
      });
      const d = await this.request(`mutation(${args}) { timetableEntries { ${fields} } }`, vars);
      chunk.forEach((c, i) => {
        if (!d.timetableEntries[`m${i}`]?.isSuccess) return;
        undo.steps.push({
          workloadId: c.block.workloadId, entryId: c.block.entryId!, was: this.storedPlacement(c.block), deleted: false
        });
      });
      this.checkBatch(d.timetableEntries, chunk.length, 'оновлення');
      this.applyDone.update((n) => n + chunk.length);
    }
  }

  private checkBatch(payload: Record<string, { isSuccess: boolean; errorStatus?: string }>, size: number, what: string) {
    for (let i = 0; i < size; i++) {
      const res = payload[`m${i}`];
      if (res && !res.isSuccess) throw new Error(`Помилка ${what} запису розкладу: ${mutationError(res.errorStatus, 'невідома помилка')}`);
    }
  }

  // ── Progress modal helpers ────────────────────────────────────────────────

  phaseLabel(): string {
    const p = this.genProgress();
    return p ? PHASE_LABELS[p.phase] ?? p.phase : 'Підготовка даних';
  }

  /** How full the progress bar is: whichever of the two budgets is further along. */
  progressPercent(): number {
    const p = this.genProgress();
    if (!p) return 0;
    const byTime = p.elapsedMs / Math.max(1, this.runBudget());
    return Math.min(100, Math.round(byTime * 100));
  }

  applyPercent(): number {
    const total = this.applyTotal();
    return total === 0 ? 0 : Math.round((this.applyDone() / total) * 100);
  }

  objectiveLabel(): string {
    const p = this.genProgress();
    if (!p) return '—';
    return p.objective.toLocaleString('uk-UA');
  }

  elapsedLabel(): string {
    const p = this.genProgress();
    if (!p) return '0.0 с';
    return `${(p.elapsedMs / 1000).toFixed(1)} с`;
  }

  dayLabel(day: number): string {
    return DAY_OF_WEEK_OPTIONS.find((o) => Number(o.value) === day)?.label ?? String(day);
  }
}

/** The workload fields both item queries need — kept in one place so they cannot drift apart. */
const WORKLOAD_SELECTION = `
  id
  durationHours
  classStartTimeSet { id name }
  lecturers { id firstName middleName lastName }
  academicGroups { id name studentsCount }
  combinedGroups { id academicGroups { id name studentsCount } }
  rooms { id number name }
  roomGroups { id name rooms { id number name } }
  abstractRooms { id name capacity building { id } }
  onlineClass { platform }
  timetableEntries {
    id dayOfWeek weekParity
    classStartTime { id ordinal startTime }
    room { id number }
  }`;

const NO_FILTERS: Record<string, null> = { groups: null, lecturers: null, rooms: null, show: null, q: null };

/** «Коркуна Андрій Михайлович» → «Коркуна А. М.» — a message has room for a name, not for a full one. */
function shortName(full: string): string {
  const [last, ...rest] = full.split(' ').filter(Boolean);
  return [last, ...rest.map((n) => `${n[0]}.`)].join(' ');
}

/** The server state a form was seeded from. */
function stampOf(b: Block): string {
  return [b.entryId ?? '', b.dayOfWeek ?? '', b.classStartTimeId ?? '', b.roomId ?? '', b.weekParity].join('|');
}

function seedOf(b: Block): BlockForm {
  return {
    dayOfWeek: b.dayOfWeek != null ? String(b.dayOfWeek) : '', classStartTimeId: b.classStartTimeId ?? '',
    roomId: b.roomId ?? '', weekParity: b.weekParity, stamp: stampOf(b)
  };
}

function sameChoice(a: BlockForm, b: BlockForm): boolean {
  return a.dayOfWeek === b.dayOfWeek && a.classStartTimeId === b.classStartTimeId
    && a.roomId === b.roomId && a.weekParity === b.weekParity;
}
