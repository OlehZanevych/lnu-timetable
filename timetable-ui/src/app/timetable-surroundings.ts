/**
 * What surrounds one faculty's timetable: the scheduling constraints of everybody in it, the buildings
 * and the walks between them, and the classes other faculties already hold with the same people and in
 * the same rooms.
 *
 * Both halves of «Формування розкладу» stand on this. The generator schedules around it, and the page
 * tells a person what a class of theirs collides with — so they are given one answer, loaded once, by one
 * function. No Angular here: the caller passes the function that sends a request.
 */

import { GqlVars } from './graphql.service';
import type { BoardAbstractRoom } from './timetable-board';
import type { SolverFixedEntry } from './timetable-solver';
import type { SolverConstraint } from './timetable-rules';
import { hourTypeLabel } from './entities';

export type SendQuery = <T = any>(query: string, variables: Record<string, any>) => Promise<T>;

/** One `abstract_rooms` row, as a workload names it. */
export interface AbstractRoomRef {
  id: string;
  name: string;
  capacity?: number | null;
  building?: { id: string } | null;
}

export interface RoomRef {
  id: string;
  number: string;
  name?: string | null;
}

/** Another faculty's class, with enough of it to be named in a sentence. */
export interface ExternalClass extends SolverFixedEntry {
  title: string;
  hourType: string;
  groupNames: string[];
  roomNumber: string | null;
}

export interface Surroundings {
  lecturerConstraints: Map<string, SolverConstraint[]>;
  groupConstraints: Map<string, SolverConstraint[]>;
  roomConstraints: Map<string, SolverConstraint[]>;
  /** A room with no building is simply absent, which every reader takes to mean "no journey". */
  roomBuilding: Map<string, string>;
  buildingTravel: Map<string, number>;
  abstractRooms: BoardAbstractRoom[];
  external: ExternalClass[];
  /** Rooms met on the way that the caller may not know the numbers of. */
  rooms: RoomRef[];
}

export interface SurroundingsRequest {
  facultyId: string;
  semesterParity: string;
  lecturerIds: Set<string>;
  groupIds: Set<string>;
  roomIds: Set<string>;
  /** Our own workloads: their entries are the timetable being edited, not an obstacle to it. */
  workloadIds: Set<string>;
  /** The shared places our own classes are held in. */
  abstractRooms: AbstractRoomRef[];
}

/** Somebody or something a workload reaches outside the faculty for. */
interface Stranger {
  of: 'lecturer' | 'academicGroup' | 'room';
  id: string;
}

/** How many of those are asked about in one document. */
const LOOKUPS_AT_ONCE = 10;

const RULES = 'timetableConstraints { constraintType dayOfWeek constraintValue }';

const COURSE_OF_ITEM = `
  course { name }
  curriculumItemHours { hourType curriculumItem { course { name courseType } } }`;

/** Selection shared by the three "current timetable around this faculty" queries. */
const EXTERNAL_ENTRY_SELECTION = `nodes {
  id dayOfWeek weekParity
  classStartTime { id startTime }
  room { id number name }
  workload {
    id durationHours
    lecturers { id }
    academicGroups { id name studentsCount }
    combinedGroups { academicGroups { id name studentsCount } }
    abstractRooms { id name capacity building { id } }
    onlineClass { platform }
    workingCurriculumItem { ${COURSE_OF_ITEM} }
    combinedWorkingCurriculumItem { workingCurriculumItems { ${COURSE_OF_ITEM} } }
  }
}`;

/**
 * Two requests at once, then as many small ones as the third part needs:
 *
 *  1. the constraints of every lecturer, academic group and room of this faculty, and the travel times;
 *  2. the current timetable of the rooms, lecturers and groups involved, whoever owns the classes;
 *  3. the constraints of the handful of lecturers, groups and rooms a workload reaches outside the faculty —
 *     a lecturer of another department teaching for us, a room belonging to somebody else.
 *
 * The third is needed only when there are any, and only the first two can say.
 */
export async function loadSurroundings(send: SendQuery, input: SurroundingsRequest): Promise<Surroundings> {
  const out: Surroundings = {
    lecturerConstraints: new Map(), groupConstraints: new Map(), roomConstraints: new Map(),
    roomBuilding: new Map(), buildingTravel: new Map(), abstractRooms: [], external: [], rooms: []
  };
  const abstractRooms = new Map<string, BoardAbstractRoom>();
  const noteAbstractRoom = (a: AbstractRoomRef | null | undefined) => {
    if (!a?.id || abstractRooms.has(a.id)) return;
    abstractRooms.set(a.id, {
      id: a.id, name: a.name ?? '', capacity: a.capacity ?? null, buildingId: a.building?.id ?? null
    });
  };
  input.abstractRooms.forEach(noteAbstractRoom);

  const [scoped, shared] = await Promise.all([
    send(`query($facultyId: ID, $limit: Int!, $travelLimit: Int!, $offset: Int!) {
      lecturers { lecturerConnection(limit: $limit, facultyId: $facultyId) { nodes { id ${RULES} } } }
      academicGroups { academicGroupConnection(limit: $limit, facultyId: $facultyId) { nodes { id ${RULES} } } }
      rooms { roomConnection(limit: $limit, facultyId: $facultyId) { nodes { id number name building { id } ${RULES} } } }
      buildingTravelTimes { buildingTravelTimeConnection(limit: $travelLimit, offset: $offset) { nodes {
        minutes fromBuilding { id } toBuilding { id } } } }
    }`, { facultyId: input.facultyId, limit: 2000, travelLimit: 5000, offset: 0 }),
    send(`query($parity: String, $roomIds: [ID!], $lecturerIds: [ID!], $groupIds: [ID!], $limit: Int!) {
      timetableEntries {
        byRoom: timetableEntryConnection(limit: $limit, semesterParity: $parity, roomIds: $roomIds) { ${EXTERNAL_ENTRY_SELECTION} }
        byLecturer: timetableEntryConnection(limit: $limit, semesterParity: $parity, lecturerIds: $lecturerIds) { ${EXTERNAL_ENTRY_SELECTION} }
        byGroup: timetableEntryConnection(limit: $limit, semesterParity: $parity, academicGroupIds: $groupIds) { ${EXTERNAL_ENTRY_SELECTION} }
      }
    }`, {
      limit: 5000, parity: input.semesterParity,
      roomIds: [...input.roomIds], lecturerIds: [...input.lecturerIds], groupIds: [...input.groupIds]
    })
  ]);

  for (const t of scoped.buildingTravelTimes?.buildingTravelTimeConnection?.nodes ?? []) {
    const from = t.fromBuilding?.id, to = t.toBuilding?.id;
    if (from && to && t.minutes != null) out.buildingTravel.set(`${from}>${to}`, t.minutes);
  }
  const noteRoom = (n: any) => {
    out.roomConstraints.set(n.id, toConstraints(n.timetableConstraints));
    if (n.building?.id) out.roomBuilding.set(String(n.id), String(n.building.id));
    out.rooms.push({ id: n.id, number: n.number, name: n.name });
  };
  for (const n of scoped.lecturers.lecturerConnection.nodes) {
    out.lecturerConstraints.set(n.id, toConstraints(n.timetableConstraints));
  }
  for (const n of scoped.academicGroups.academicGroupConnection.nodes) {
    out.groupConstraints.set(n.id, toConstraints(n.timetableConstraints));
  }
  for (const n of scoped.rooms.roomConnection.nodes) noteRoom(n);

  const seen = new Set<string>();
  for (const slice of ['byRoom', 'byLecturer', 'byGroup']) {
    for (const n of shared.timetableEntries[slice].nodes as any[]) {
      if (seen.has(n.id) || input.workloadIds.has(n.workload?.id)) continue;
      seen.add(n.id);
      noteAbstractRoom(n.workload?.abstractRooms?.[0]);
      out.external.push(toExternal(n));
    }
  }

  // Another faculty's class may also sit in a room neither of us has mentioned — our lecturer teaching
  // across town. Its building is what decides whether they can be here ten minutes later.
  const roomIds = new Set([...input.roomIds, ...out.external.map((e) => e.roomId).filter((id): id is string => !!id)]);
  const strangers: Stranger[] = [
    ...[...input.lecturerIds].filter((id) => !out.lecturerConstraints.has(id)).map((id): Stranger => ({ of: 'lecturer', id })),
    ...[...input.groupIds].filter((id) => !out.groupConstraints.has(id)).map((id): Stranger => ({ of: 'academicGroup', id })),
    ...[...roomIds].filter((id) => !out.roomConstraints.has(id)).map((id): Stranger => ({ of: 'room', id }))
  ];
  // The service resolves the fields of one document at once, each on a connection of its own — so sixty of
  // them in a document is sixty connections, for a page that anybody may open at any moment.
  for (let from = 0; from < strangers.length; from += LOOKUPS_AT_ONCE) {
    const chunk = strangers.slice(from, from + LOOKUPS_AT_ONCE);
    const v = new GqlVars();
    const section = (of: Stranger['of'], fields: string) => {
      const mine = chunk.map((s, i) => ({ s, i })).filter(({ s }) => s.of === of);
      return mine.length
        ? `${of}s { ${mine.map(({ s, i }) => `x${i}: ${of}(id: ${v.ref(`${of}${i}`, 'ID!', s.id)}) { id ${fields} }`).join('\n')} }` : '';
    };
    const sections = [section('lecturer', RULES), section('academicGroup', RULES),
                      section('room', `number name building { id } ${RULES}`)].filter(Boolean).join('\n');
    const answer = await send(`${v.declaration()}{ ${sections} }`, v.values);
    chunk.forEach((s, i) => {
      const n = answer[`${s.of}s`]?.[`x${i}`];
      if (!n) return;
      if (s.of === 'lecturer') out.lecturerConstraints.set(s.id, toConstraints(n.timetableConstraints));
      else if (s.of === 'academicGroup') out.groupConstraints.set(s.id, toConstraints(n.timetableConstraints));
      else noteRoom(n);
    });
  }

  out.abstractRooms = [...abstractRooms.values()];
  return out;
}

function toExternal(n: any): ExternalClass {
  const w = n.workload ?? {};
  // A map rather than a list: a combined group repeating one of the workload's own groups must not count
  // its students twice.
  const groups = new Map<string, { name: string; students: number }>();
  const note = (g: any) => groups.set(g.id, { name: g.name, students: g.studentsCount ?? 0 });
  (w.academicGroups ?? []).forEach(note);
  for (const cg of w.combinedGroups ?? []) (cg.academicGroups ?? []).forEach(note);

  const item = w.workingCurriculumItem ?? w.combinedWorkingCurriculumItem?.workingCurriculumItems?.[0] ?? null;
  const planned = item?.curriculumItemHours?.curriculumItem?.course;
  // The umbrella of an elective block is not what is taught; the elective chosen for it is.
  const course = planned?.courseType === 'ELECTIVE_GROUP' && item?.course ? item.course : planned;

  return {
    id: n.id,
    dayOfWeek: n.dayOfWeek,
    weekParity: n.weekParity,
    startTime: n.classStartTime?.startTime ?? '',
    durationHours: w.durationHours ?? 2,
    lecturerIds: (w.lecturers ?? []).map((l: any) => l.id),
    groupIds: [...groups.keys()],
    roomId: n.room?.id ?? null,
    abstractRoomId: w.abstractRooms?.[0]?.id ?? null,
    isOnline: !!w.onlineClass,
    studentsCount: [...groups.values()].reduce((a, g) => a + g.students, 0),
    title: course?.name ?? 'заняття',
    hourType: item?.curriculumItemHours?.hourType ? hourTypeLabel(item.curriculumItemHours.hourType) : '',
    groupNames: [...groups.values()].map((g) => g.name),
    roomNumber: n.room?.number ?? null
  };
}

/** GraphQL constraint rows → the shape the rules are resolved from. */
function toConstraints(rows: any[] | null | undefined): SolverConstraint[] {
  return (rows ?? []).map((c) => ({
    type: c.constraintType, dayOfWeek: c.dayOfWeek ?? null, value: c.constraintValue ?? ''
  }));
}
