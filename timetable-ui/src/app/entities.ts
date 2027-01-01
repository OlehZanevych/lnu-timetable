/** Client-side metadata mirroring the backend's config-driven GraphQL schema. */

import type { ImageEntityType } from './images';

export interface FieldMeta {
  name: string;            // scalar field name, or FK input field (e.g. "facultyId") for refs
  label: string;
  type: 'text' | 'number' | 'boolean' | 'textarea' | 'ref' | 'enum' | 'multiref' | 'tags' | 'time';
  required?: boolean;
  /**
   * number-only: the range the column actually accepts. Declared where a `CHECK` constraint backs
   * it, so the form can name the field and its bounds — the server's `INVALID_VALUE` says only that
   * some value was refused. A bare `min` on the input is not enough: Angular puts `novalidate` on every form it manages, and native constraint validation
   * never runs. `BaseEntity#validate` is what enforces these.
   */
  min?: number;
  max?: number;
  // time-only: hour dropdown bounds and the minute dropdown's step, in minutes
  minHour?: number;
  maxHour?: number;
  minuteStep?: number;
  // enum-only:
  enumOptions?: { value: string; label: string }[];
  // ref/multiref-only:
  ref?: string;            // referenced entity key (single name), used to load options
  relation?: string;       // relation field name in GraphQL (e.g. "faculty"/"degreePrograms"/"tags")
  refLabel?: string;       // scalar field on the referenced entity used as a label
  // optional parent filter (e.g. filter departments by faculty when selecting for lecturer)
  parentFilter?: { namespace: string; list: string; label: string };
  // tags-only: scalar field on each nested row holding the tag text (e.g. "tag")
  tagField?: string;
}

const multiref = (name: string, label: string, ref: string, relation: string, refLabel: string): FieldMeta =>
  ({ name, label, type: 'multiref', ref, relation, refLabel });

const tags = (name: string, label: string, relation: string, tagField: string): FieldMeta =>
  ({ name, label, type: 'tags', relation, tagField });

/** An "HH:mm" string edited through an hour + minute dropdown pair (see app-time-select). */
const time = (name: string, label: string, required = false, minHour = 6, maxHour = 21, minuteStep = 5): FieldMeta =>
  ({ name, label, type: 'time', required, minHour, maxHour, minuteStep });

export interface EntityMeta {
  name: string;            // GraphQL type name, e.g. "Faculty"
  label: string;           // menu label
  one: string;             // one of them, for a form's or a dialog's heading: «Аудиторія»
  /** What the database deletes, or empties, together with a row — every foreign key onto the table. */
  deleteWarning?: string;
  /** Two fields a row may not both have, because a CHECK forbids it; said on the form before saving. */
  exclusive?: [string, string];
  single: string;          // query field + create/update arg name, e.g. "faculty"
  namespace: string;       // grouping field, e.g. "faculties"
  list: string;            // connection query field, e.g. "facultyConnection"
  fields: FieldMeta[];
  filterParam?: string;    // GraphQL arg name for optional scoping (e.g. "facultyId", "departmentId")
  /**
   * Router path of this entity's own detail page, when it has one (e.g. 'course' → /course/:id).
   * Set it and every generic table of that entity — wherever it is embedded — grows an
   * «Відкрити →» link, so the drill-down pages are reachable from the places the entity is listed
   * rather than only by typing a URL.
   */
  detailRoute?: string;
  /** Set for the entities that have a picture: a column of them in the table, and its editor on the form. */
  image?: ImageEntityType;
}

const ref = (name: string, label: string, ref: string, relation: string, refLabel: string, required = false): FieldMeta =>
  ({ name, label, type: 'ref', ref, relation, refLabel, required });

/** Adapts a `{ value, label }` enum options list (this file's convention) to app-search-select's `{ id, label }` Option shape. */
export const toOptions = (opts: { value: string; label: string }[]): { id: string; label: string }[] =>
  opts.map((o) => ({ id: o.value, label: o.label }));

export const DEGREE_OPTIONS = [
  { value: 'JUNIOR_BACHELOR', label: 'Молодший бакалавр' },
  { value: 'BACHELOR',        label: 'Бакалавр' },
  { value: 'MASTER',          label: 'Магістр' },
  { value: 'PHD',             label: 'Доктор філософії' },
  { value: 'DOCTOR_OF_SCIENCE', label: 'Доктор наук' }
];

/** lecturers.position — the academic posts a lecturer can hold, lowest first. */
export const POSITION_OPTIONS = [
  { value: 'ASSISTANT',          label: 'Асистент' },
  { value: 'TEACHER',            label: 'Викладач' },
  { value: 'SENIOR_LECTURER',    label: 'Старший викладач' },
  { value: 'DOCENT',             label: 'Доцент' },
  { value: 'PROFESSOR',          label: 'Професор' },
  { value: 'HEAD_OF_DEPARTMENT', label: 'Завідувач кафедри' }
];

/** Ukrainian label for a lecturers.position value; falls back to the raw value if ever unknown. */
export const positionLabel = (v: string): string =>
  POSITION_OPTIONS.find((o) => o.value === v)?.label ?? v;

export const COURSE_TYPE_OPTIONS = [
  { value: 'MANDATORY',          label: "Обов'язкова" },
  { value: 'ELECTIVE_GROUP',     label: 'Група вибіркових' },
  { value: 'ELECTIVE',           label: 'Вибіркова' },
  { value: 'OPTIONAL',           label: 'Факультатив' },
  { value: 'INTERNSHIP',         label: 'Практика' },
  { value: 'COURSE_PROJECT',     label: 'Курсовий проєкт' },
  { value: 'COURSE_WORK',        label: 'Курсова робота' },
  { value: 'QUALIFICATION_WORK', label: 'Кваліфікаційна робота' }
];

/** Ukrainian label for a courses.course_type value; falls back to the raw value if ever unknown. */
export const courseTypeLabel = (v: string): string =>
  COURSE_TYPE_OPTIONS.find((o) => o.value === v)?.label ?? v;

// ── Academic terms ──────────────────────────────────────────────────────────
//
// curriculum_items.semester counts semesters across the whole programme (1..11 in real data).
// People read that as a course year plus a half of it, so the UI shows "3 курс — друге півріччя"
// rather than "семестр 6". The stored value is unchanged; only its presentation is.

/** Course year a programme-wide semester falls in: semesters 1-2 → year 1, 3-4 → year 2, … */
export const courseYearOf = (semester: number): number => Math.ceil(semester / 2);

/** 1 for the first half-year of that course year (odd semesters), 2 for the second (even). */
export const halfYearOf = (semester: number): 1 | 2 => (semester % 2 === 1 ? 1 : 2);

/** Lower case, for use inside a phrase: "3 курс — друге півріччя". */
export const HALF_YEAR_LABELS: Record<number, string> = {
  1: 'перше півріччя',
  2: 'друге півріччя'
};

/** Capitalised, for use as a heading in its own right. */
export const HALF_YEAR_TITLES: Record<number, string> = {
  1: 'Перше півріччя',
  2: 'Друге півріччя'
};

/** The two halves of an academic year, in the order they are taught. */
export const HALF_YEARS: readonly (1 | 2)[] = [1, 2];

/** "3 курс — друге півріччя". */
export const termLabel = (semester: number): string =>
  `${courseYearOf(semester)} курс — ${HALF_YEAR_LABELS[halfYearOf(semester)]}`;

/** "3 курс, 2 півріччя" — the compact form, for table cells. */
export const termLabelShort = (semester: number): string =>
  `${courseYearOf(semester)} курс, ${halfYearOf(semester)} півр.`;

export const CONTROL_FORM_OPTIONS = [
  { value: 'EXAM',          label: 'Екзамен' },
  { value: 'CREDIT',        label: 'Залік' },
  { value: 'GRADED_CREDIT', label: 'Диф. залік' }
];

/** Order matches the hour_type enum in schema.sql, which is also the DB sort order. */
export const HOUR_TYPE_OPTIONS = [
  { value: 'LECTURE',          label: 'Лекції' },
  { value: 'PRACTICAL',        label: 'Практичні' },
  { value: 'LAB',              label: 'Лабораторні' },
  { value: 'CONSULTATION',     label: 'Консультації' },
  { value: 'ASSESSMENT',       label: 'Контрольні заходи' },
  { value: 'INDEPENDENT_WORK', label: 'Самостійна робота' }
];

export const hourTypeLabel = (v: string): string =>
  HOUR_TYPE_OPTIONS.find((o) => o.value === v)?.label ?? v;

/**
 * The two halves of the academic year, matching the parity of `curriculum_items.semester`
 * (1,3,5… vs 2,4,6…). Every screen that offers a choice of half-year offers exactly these two —
 * the timetable views, the schedule builder, «Призначення аудиторій», «Мій кабінет», and the
 * `current_semester_parity` global property editor — so they are declared once.
 *
 * There is deliberately no "whole year": a grid holding both halves overlays classes that never
 * coexist and shows rooms and lecturers as double-booked when they are not.
 *
 * One screen lets its picker be **cleared** instead, and an empty picker is the whole year: «Мій
 * кабінет», on its two *table* tabs. That is not a third entry here — an empty value is the absence
 * of a choice, not another half-year — and every other picker built from this list, «Мій кабінет»'s
 * own grid tab included, passes `[clearable]="false"`.
 */
// Typed by inference rather than annotated: `entities.ts` has no Angular or component imports, and
// naming search-select's `Option` here would be the first. The literal is structurally identical.
export const SEMESTER_PARITY_OPTIONS = [
  { id: 'ODD', label: 'Перший (непарний)' },
  { id: 'EVEN', label: 'Другий (парний)' }
];

export const TEACHING_FORMAT_OPTIONS = [
  { value: 'TOGETHER',     label: 'Разом' },
  { value: 'SEPARATELY',   label: 'Окремо' },
  { value: 'INDIVIDUALLY', label: 'Індивідуально з кожним студентом' }
];

export const STUDY_FORM_OPTIONS = [
  { value: 'FULL_TIME', label: 'Денна' },
  { value: 'PART_TIME', label: 'Заочна' }
];

export const ROOM_KIND_OPTIONS = [
  { value: 'LECTURE_HALL', label: 'Лекційна аудиторія' },
  { value: 'COMPUTER_LAB', label: "Комп'ютерний клас" },
  { value: 'SEMINAR_ROOM', label: 'Семінарська аудиторія' }
];

/**
 * `lecturer_workload_online_classes.platform` — where an online class is actually held. Almost
 * every value is a product name and stays in Latin script; only «Інша» is translated, and it is the
 * value the row's нотатка exists to explain.
 *
 * The platform is optional: a class whose online row names none is still online, because it is the
 * row's presence and not its columns that says so.
 */
export const ONLINE_CLASS_PLATFORM_OPTIONS = [
  { value: 'ZOOM',            label: 'Zoom' },
  { value: 'MICROSOFT_TEAMS', label: 'Microsoft Teams' },
  { value: 'GOOGLE_MEET',     label: 'Google Meet' },
  { value: 'MOODLE',          label: 'Moodle' },
  { value: 'SKYPE',           label: 'Skype' },
  { value: 'WEBEX',           label: 'Webex' },
  { value: 'BIGBLUEBUTTON',   label: 'BigBlueButton' },
  { value: 'OTHER',           label: 'Інша' }
];

/** Ukrainian label for an online class platform; falls back to the raw value if ever unknown. */
export const onlineClassPlatformLabel = (v: string): string =>
  ONLINE_CLASS_PLATFORM_OPTIONS.find((o) => o.value === v)?.label ?? v;

export const WEEK_PARITY_OPTIONS = [
  { value: 'WEEKLY',      label: 'Щотижня' },
  { value: 'NUMERATOR',   label: 'Чисельник' },
  { value: 'DENOMINATOR', label: 'Знаменник' }
];

/** Day of week values match timetable_entries.day_of_week: 1 = Monday .. 6 = Saturday. */
export const DAY_OF_WEEK_OPTIONS = [
  { value: '1', label: 'Понеділок' },
  { value: '2', label: 'Вівторок' },
  { value: '3', label: 'Середа' },
  { value: '4', label: 'Четвер' },
  { value: '5', label: "П'ятниця" },
  { value: '6', label: 'Субота' }
];

/** Duration of a class, in academic hours. Matches lecturer_workloads.duration_hours (1-4). */
export const DURATION_HOURS_OPTIONS = [
  { value: '1', label: '1 год.' },
  { value: '2', label: '2 год.' },
  { value: '3', label: '3 год.' },
  { value: '4', label: '4 год.' }
];

export const ENTITIES: EntityMeta[] = [
  {
    name: 'Building', label: 'Корпуси', one: 'Корпус',
    deleteWarning: 'Аудиторії корпусу залишаться, але без прив’язки до нього. Час переходу до інших корпусів буде видалено.',
    single: 'building', namespace: 'buildings', list: 'buildingConnection', detailRoute: 'building',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'address', label: 'Адреса', type: 'text' },
      { name: 'city', label: 'Місто', type: 'text' },
      { name: 'postalCode', label: 'Поштовий індекс', type: 'text' }
    ]
  },
  {
    name: 'Faculty', label: 'Факультети', one: 'Факультет',
    deleteWarning: 'Разом із факультетом зникнуть його кафедри, викладачі, дисципліни, освітні програми, групи та розклад.',
    single: 'faculty', namespace: 'faculties', list: 'facultyConnection', detailRoute: 'faculty', image: 'FACULTY',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'abbreviation', label: 'Абревіатура', type: 'text' },
      { name: 'website', label: 'Веб-сайт', type: 'text' },
      { name: 'email', label: 'Ел. пошта', type: 'text' },
      { name: 'phone', label: 'Телефон', type: 'text' },
      ref('buildingId', 'Корпус', 'building', 'building', 'name')
    ]
  },
  {
    name: 'Department', label: 'Кафедри', one: 'Кафедра',
    deleteWarning: 'Разом із кафедрою зникнуть її викладачі, дисципліни, навантаження та заняття в розкладі.',
    single: 'department', namespace: 'departments', list: 'departmentConnection', filterParam: 'facultyId', detailRoute: 'department',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'abbreviation', label: 'Абревіатура', type: 'text' },
      { name: 'email', label: 'Ел. пошта', type: 'text' },
      { name: 'phone', label: 'Телефон', type: 'text' },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name', true)
    ]
  },
  {
    name: 'DegreeProgram', label: 'Освітні програми', one: 'Освітня програма',
    deleteWarning: 'Разом із нею зникнуть академічні групи, студенти, навчальний план, навантаження та заняття в розкладі.',
    single: 'degreeProgram', namespace: 'degreePrograms', list: 'degreeProgramConnection', filterParam: 'facultyId', detailRoute: 'degree-program',
    fields: [
      { name: 'code', label: 'Код', type: 'text', required: true },
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'degree', label: 'Ступінь', type: 'enum', required: true, enumOptions: DEGREE_OPTIONS },
      // NOT NULL in the database and non-null in the input payload, so the form has to collect it:
      // a programme has a length, and it is what «Тривалість семестрів» lists the semesters of.
      { name: 'durationSemesters', label: 'Семестрів', type: 'number', required: true, min: 1 },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name', true)
    ]
  },
  {
    name: 'Course', label: 'Дисципліни', one: 'Дисципліна',
    deleteWarning: 'Дисципліна зникне з усіх навчальних планів разом із навантаженням і заняттями в розкладі. Якщо це група вибіркових, буде видалено й дисципліни в ній.',
    single: 'course', namespace: 'courses', list: 'courseConnection', filterParam: 'departmentId', detailRoute: 'course',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'courseType', label: 'Тип', type: 'enum', required: true, enumOptions: COURSE_TYPE_OPTIONS },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name'),
      ref('departmentId', 'Кафедра', 'department', 'department', 'name'),
      ref('parentCourseId', 'Група вибіркових', 'course', 'parentCourse', 'name'),
      // Optional, and null on almost every course: set it only when the discipline belongs to one
      // particular semester and to no other — which is what a «Група вибіркових» normally is. The
      // two curriculum screens then offer that semester and nothing else, and every list that names
      // the course prints it before the tags. `min` mirrors `courses_semester_check`.
      { name: 'semester', label: 'Семестр', type: 'number', min: 1 },
      multiref('degreeProgramIds', 'Освітні програми', 'degreeProgram', 'degreePrograms', 'name'),
      tags('tags', 'Теги', 'tags', 'tag')
    ]
  },
  {
    name: 'AcademicDegree', label: 'Наукові ступені', one: 'Науковий ступінь',
    deleteWarning: 'У викладачів, які мають цей ступінь, поле «Наук. ступінь» стане порожнім.',
    single: 'academicDegree', namespace: 'academicDegrees', list: 'academicDegreeConnection',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'abbreviation', label: 'Абревіатура', type: 'text' },
      { name: 'level', label: 'Рівень', type: 'number', required: true }
    ]
  },
  {
    name: 'Lecturer', label: 'Викладачі', one: 'Викладач',
    deleteWarning: 'Викладача буде вилучено з усіх навантажень, а його обмеження й побажання — видалено.',
    single: 'lecturer', namespace: 'lecturers', list: 'lecturerConnection', filterParam: 'departmentId', detailRoute: 'lecturer', image: 'LECTURER',
    fields: [
      { name: 'lastName', label: 'Прізвище', type: 'text', required: true },
      { name: 'firstName', label: "Ім'я", type: 'text', required: true },
      { name: 'middleName', label: 'По батькові', type: 'text' },
      { name: 'email', label: 'Ел. пошта', type: 'text' },
      { name: 'position', label: 'Посада', type: 'enum', enumOptions: POSITION_OPTIONS },
      ref('academicDegreeId', 'Наук. ступінь', 'academicDegree', 'academicDegree', 'name'),
      { name: 'departmentId', label: 'Кафедра', type: 'ref', ref: 'department', relation: 'department', refLabel: 'name', required: true,
        parentFilter: { namespace: 'faculties', list: 'facultyConnection', label: 'Факультет' } }
    ]
  },
  {
    name: 'Student', label: 'Студенти', one: 'Студент',
    deleteWarning: 'Студента буде вилучено зі списків індивідуальної роботи викладачів.',
    single: 'student', namespace: 'students', list: 'studentConnection', filterParam: 'academicGroupId', image: 'STUDENT',
    fields: [
      // Surname first, matching how students are listed on paper (and how studentConnection
      // already sorts them). Field order here drives both the table columns and the form.
      { name: 'lastName', label: 'Прізвище', type: 'text', required: true },
      { name: 'firstName', label: "Ім'я", type: 'text', required: true },
      { name: 'middleName', label: 'По батькові', type: 'text' },
      { name: 'email', label: 'Ел. пошта', type: 'text' },
      { name: 'recordBookNumber', label: '№ залік. книжки', type: 'text' },
      ref('academicGroupId', 'Академічна група', 'academicGroup', 'academicGroup', 'name', true)
    ]
  },
  {
    name: 'AcademicGroup', label: 'Академічні групи', one: 'Академічна група',
    deleteWarning: 'Разом із групою зникнуть її студенти, а сама вона — з робочих планів і навантажень.',
    single: 'academicGroup', namespace: 'academicGroups', list: 'academicGroupConnection', filterParam: 'degreeProgramId', detailRoute: 'academic-group',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'courseYear', label: 'Курс', type: 'number', required: true },
      { name: 'studyForm', label: 'Форма навчання', type: 'enum', required: true, enumOptions: STUDY_FORM_OPTIONS },
      { name: 'studentsCount', label: 'Студентів', type: 'number' },
      ref('degreeProgramId', 'Освітня програма', 'degreeProgram', 'degreeProgram', 'name', true)
    ]
  },
  {
    name: 'CombinedGroup', label: "Об'єднані групи", one: 'Об’єднана група',
    deleteWarning: 'Групу буде вилучено з навантажень, у яких її вибрано. Академічні групи залишаться.',
    single: 'combinedGroup', namespace: 'combinedGroups', list: 'combinedGroupConnection',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'purpose', label: 'Призначення', type: 'text' }
    ]
  },
  {
    name: 'Room', label: 'Аудиторії', one: 'Аудиторія',
    deleteWarning: 'Усі заняття, призначені в цю аудиторію, зникнуть із розкладу разом із нею.',
    single: 'room', namespace: 'rooms', list: 'roomConnection', filterParam: 'facultyId', detailRoute: 'room',
    fields: [
      { name: 'number', label: 'Номер', type: 'text', required: true },
      { name: 'name', label: 'Назва', type: 'text' },
      { name: 'capacity', label: 'Місткість', type: 'number', min: 1 },
      { name: 'kind', label: 'Тип', type: 'enum', enumOptions: ROOM_KIND_OPTIONS },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name'),
      ref('buildingId', 'Корпус', 'building', 'building', 'name')
    ]
  },
  {
    // A reusable set of rooms a lecturer workload can point at instead of naming rooms one by one.
    // faculty and department scope who may use the group and are mutually exclusive — the database
    // rejects a row that sets both (room_groups_scope_check), so a form that does fails on save.
    name: 'RoomGroup', label: 'Групи аудиторій', one: 'Група аудиторій',
    deleteWarning: 'Групу буде вилучено з навантажень, у яких її вибрано. Самі аудиторії залишаться.',
    single: 'roomGroup', namespace: 'roomGroups', list: 'roomGroupConnection', filterParam: 'facultyId', exclusive: ['facultyId', 'departmentId'],
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'purpose', label: 'Призначення', type: 'text' },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name'),
      { name: 'departmentId', label: 'Кафедра', type: 'ref', ref: 'department', relation: 'department', refLabel: 'name',
        parentFilter: { namespace: 'faculties', list: 'facultyConnection', label: 'Факультет' } },
      multiref('roomIds', 'Аудиторії', 'room', 'rooms', 'number')
    ]
  },
  {
    // A place several classes legitimately share in one slot — «Спортивні зали», «Дистанційно з
    // кафедри». Deliberately not a `Room`, because everything that reasons about rooms is built on
    // one room holding one class at a time, and recording a sports complex as a room would be a
    // clash the solver spends its search avoiding. A null факультет means the place is
    // university-wide, which such a place usually is — so, exactly as for a room group, the
    // факультет filter above the table matches the column and returns one faculty's entries
    // *without* the shared ones a reader normally also wants. `min` mirrors the CHECK on the column.
    name: 'AbstractRoom', label: 'Абстрактні аудиторії', one: 'Абстрактна аудиторія',
    deleteWarning: 'Її буде вилучено з навантажень, у яких її вибрано.',
    single: 'abstractRoom', namespace: 'abstractRooms', list: 'abstractRoomConnection', filterParam: 'facultyId',
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'purpose', label: 'Призначення', type: 'text' },
      { name: 'capacity', label: 'Місткість', type: 'number', min: 1 },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name'),
      ref('buildingId', 'Корпус', 'building', 'building', 'name')
    ]
  },
  {
    // A named grid of bells. Exactly one set is the default (the one a new workload starts on), and
    // a set scoped to a faculty may never be the default — both rules are enforced by the database
    // (class_start_time_sets_single_default / class_start_time_sets_default_scope_check), so a form
    // that breaks them fails on save rather than being prevented here.
    name: 'ClassStartTimeSet', label: 'Набори часів початку занять', one: 'Набір часів занять',
    deleteWarning: 'Разом із набором зникнуть усі його часи початку. Набір, який використовується в навантаженнях, видалити не вдасться.',
    single: 'classStartTimeSet', namespace: 'classStartTimeSets', list: 'classStartTimeSetConnection', filterParam: 'facultyId', exclusive: ['isDefault', 'facultyId'],
    fields: [
      { name: 'name', label: 'Назва', type: 'text', required: true },
      { name: 'isDefault', label: 'Типовий', type: 'boolean' },
      ref('facultyId', 'Факультет', 'faculty', 'faculty', 'name')
    ]
  },
  {
    name: 'ClassStartTime', label: 'Часи початку занять', one: 'Час початку заняття',
    deleteWarning: 'Усі заняття, призначені на цей час, зникнуть із розкладу.',
    single: 'classStartTime', namespace: 'classStartTimes', list: 'classStartTimeConnection', filterParam: 'classStartTimeSetId',
    fields: [
      ref('classStartTimeSetId', 'Набір', 'classStartTimeSet', 'classStartTimeSet', 'name', true),
      { name: 'ordinal', label: 'Порядковий №', type: 'number', required: true },
      time('startTime', 'Початок', true)
    ]
  },
  {
    name: 'TimetableEntry', label: 'Записи розкладу', one: 'Запис розкладу', single: 'timetableEntry', namespace: 'timetableEntries', list: 'timetableEntryConnection',
    fields: [
      { name: 'dayOfWeek', label: 'День (1-6)', type: 'number', required: true, min: 1, max: 6 },
      { name: 'weekParity', label: 'Тиждень', type: 'enum', required: true, enumOptions: WEEK_PARITY_OPTIONS },
      ref('workloadId', 'Навантаження', 'workload', 'workload', 'id', true),
      ref('classStartTimeId', 'Час початку', 'classStartTime', 'classStartTime', 'startTime', true),
      ref('roomId', 'Аудиторія', 'room', 'room', 'number', true)
    ]
  }
];

export const entityBySingle = (key: string): EntityMeta | undefined =>
  ENTITIES.find((e) => e.single === key);
