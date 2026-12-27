# The printable class timetable (PDF)

The **«Завантажити PDF»** button on six tabs — "Розклад факультету" (`/faculty/{id}`), "Розклад
кафедри" (`/department/{id}`), "Розклад" on the lecturer page (`/lecturer/{id}`), "Розклад" on the
room page (`/room/{id}`), "Розклад" on the academic group page (`/academic-group/{id}`) and "Мій
розклад" on «Мій кабінет» (`/me`) — produces the class timetable of the subject in question.

The document is built **entirely on the client**. The code is `pdf-writer.ts` (the engine),
`timetable-grid.ts` (the grid), `timetable-report.ts` (the document itself) and `pdf-fonts.ts` (fonts
and file delivery).

> Ukrainian is kept throughout this document for anything that is *printed* on the sheet, for UI
> labels, and for the names of laws and orders. Those strings are literals, not descriptions.
> Everything that explains or argues is in English.

---

## 1. Legal basis

### The class timetable has no legal existence

This is the least regulated document in the system — less regulated even than the [working
curriculum](WORKING-CURRICULUM-PDF.md), which was at least defined once, by an order that has since
been repealed.

| Source | What it says about the class timetable |
| --- | --- |
| **Закон України «Про вищу освіту» № 1556-VII** | Does **not contain the word «розклад» at all**. Ст. 62 (rights of students) does not mention it; ст. 79 (openness) is a general norm with no enumeration |
| **Закон України «Про освіту» № 2145-VIII, ст. 30** | Ч. 2 gives a **closed list** of what an institution must publish on its website: statute, licences, structure, staff, educational programmes, licensed intake, language, vacancies, facilities, dormitories, quality monitoring, annual report, admission rules, fees. **The timetable is not on the list** |
| **Ліцензійні умови, ПКМУ № 1187** | Do not contain the word «розклад»; п. 29 refers back to ст. 30 of the Law «Про освіту» — a closed loop |
| **Наказ МО України № 161 від 02.06.1993** | The source of every "canonical" figure: п. 3.2 — kinds of classes; п. 4.1 — the academic hour is «як правило, 45 хвилин», the teaching day is at most 9 academic hours and the week at most 54; п. 4.2 — «навчальні заняття тривають дві академічні години … і проводяться за розкладом». **Repealed** by наказ МОН № 1310 від 13.11.2014 |

> **No law obliges an institution to publish its timetable at all.** Since 2022 a number of
> institutions have gone the other way and withdrawn theirs from public view «з міркувань безпеки»
> (ЦНТУ among them), and that is legally possible precisely because no such obligation exists.

### There is no sanitary regulation for higher education

ДСанПіН 5.5.2.008-01 and the Санітарний регламент (наказ МОЗ № 2205 від 25.09.2020) apply to
**general secondary education**. Higher education has no equivalent. So the length of a class, the
breaks, the number of classes per day and a student's weekly contact hours are **100 % institutional
norms**, and the spread is real:

| What | Spread | Examples |
| --- | --- | --- |
| Academic hour | 40 or 45 min | ЛНУ, ЗНУ — 40; КПІ, Грінченка, ХАІ, ДБТУ — 45 |
| Length of one class («пара») | 70–95 min | ОНУ — 80 with no break; ЛНУ, НУБіП — 80; КПІ — 95 |
| Classes per day | at most 3…4 | ОНУ — at most 6 contact hours (3 classes); КПІ — «до 4, але можливі винятки» |
| Weekly contact hours (bachelor / master) | 16–30 / at most 18 | ЗНУ — 24–26 / 16–18; ОНУ — 16–24 / at most 16; НУБіП — 24–30 by year |
| Publication deadline | 3 or 10 days before the semester | ЗНУ, ДБТУ — 3; КПІ, ЧНУ — 10 |

Which is why the one number this document actually needs — **the length of the academic hour** — is
read from `global_properties` rather than assumed.

## 2. One sheet is approved, four are not

This is the central decision in the document, and it rests on a single predicate, `isOfficial(kind)`.

| Sheet | Formal apparatus | Why |
| --- | --- | --- |
| **Faculty** | «ЗАТВЕРДЖУЮ» approval block · letterhead МОН → institution → faculty · «ПОГОДЖЕНО» countersignature · signature block | The timetable by academic group is the one institutions publish and approve |
| **Department** | none | Institutions deliver lecturer timetables as a web service rather than as a sheet: at ЛНУ that is «ПС-Розклад» and the faculty pages, at КПІ it is schedule.kpi.ua |
| **Lecturer** | none | the same |
| **Room** | none | The room timetable is an internal instrument of the dispatch office and the academic affairs unit; КПІ does not even offer a filter by room |
| **Academic group** | none | The same rows as the faculty sheet, cut to one group and printed from that group's page, or by a student of it from «Мій кабінет». What the institution approves and publishes is the faculty sheet as a whole; a slice of it taken by its reader is not separately approved, and its note says which of the two governs if they disagree |

The reference sheets carry the line **«Довідковий документ. Затвердженню не підлягає»** instead,
plus a note pointing at the faculty timetable as the one that is approved. Printing an approval block
on a sheet nobody approves is not a harmless decoration — it is an assertion that an approval
happened when it did not.

### Who approves the faculty sheet

The dominant signatory is the **проректор з науково-педагогічної роботи** (ЗНУ п. 5.4.2, ОНУ п. 5.4,
ДБТУ п. 7.9, ХНУ ім. Каразіна, ЛНМУ). The dean is not the approver but the compiler-signatory. The
countersignature is by the **начальник навчального відділу** — that is how ХНУ ім. Каразіна prints
it. Countersignature by a trade union or a student council appears in **none** of the regulations
examined and in no real PDF.

## 3. Layout

What is reproduced is what ЛНУ ім. І. Франка **actually publishes** — checked against current sheets
from the faculty of applied mathematics and informatics and from the economics and philosophy
faculties.

### Grid (faculty, department)

Rows are **day of week → class slot** (a Roman numeral plus a time range); columns are **academic
groups** (faculty) or **lecturers** (department). One sheet per course year, not per group.

A cell reads in the order ЛНУ uses:

```
DISCIPLINE (in capitals)
kind of class, room
position and surname of the lecturer
```

A biweekly class is marked `[Чисельник]` / `[Знаменник]` at the start, because two of them share one
cell. The order inside the cell is fixed: чисельник before знаменник, so that a reader comparing two
weeks always finds them the same way round.

An empty day is not printed at all; neither is an empty slot, so a five-class day does not produce
eight rows of dashes. Columns beyond what landscape A4 will hold move to the next sheet: a timetable
squeezed down to six-point type is not a document anyone reads.

### List (lecturer, room, academic group)

A sheet about a **single** subject is set as a list rather than as one tall column:

| День | Пара | Час | Тиждень | Навчальна дисципліна | Вид заняття | Аудиторія | Академічні групи |
| --- | --- | --- | --- | --- | --- | --- | --- |

The last column names **the other side**: on a lecturer's sheet those are the groups, on a room's
sheet the lecturer and the groups, on an academic group's sheet the lecturer. Someone reading a
personal timetable wants "when and where" in order, not a grid with one column filled in.

### Bell schedule and room legend

ЛНУ embeds the time in the «Пара» column, and so does this sheet — but a compact list is added below
the grid, `I — 08:30–09:50 · II — …`: a reader checking one class should not have to scan the whole
table. The room legend is printed whenever there is more than one room: at ЛНУ it is indispensable,
because a room number on its own does not say which building it is in.

### Presentation

The same as on the other three sheets: landscape A4, margins 30/10/20/20 mm, Liberation Serif, page
numbering from the second sheet, and the signature form «Власне ім'я ПРІЗВИЩЕ» (ДСТУ 4163:2020). ЛНУ
is inconsistent here itself — the ПМІ faculty already writes «Іван ДИЯК» while economics still writes
«(Р.В. Михайлишин)»; the standard's form was taken.

The caveat about whether ДСТУ 4163:2020 applies at all is stronger here than in any of the other
three documents: the standard governs organisational and administrative documentation, and a
timetable is neither organisational, nor administrative, nor informational-analytical. It is used as
a stylistic reference for the layout elements, and no more than that.

## 4. Abbreviations

There is no unified standard — three institutions checked give three systems:

| Kind | ЛНУ | ХНУ ім. Каразіна | КПІ |
| --- | --- | --- | --- |
| Lecture | `лекція` | `(Л)` | `Лек` |
| Practical | `практ.` | `(Пр)` | `Прак` |
| Lab | `лаб.` | — | `Лаб` |
| Seminar | `сем.` | `(Сем)` | — |

The ЛНУ forms are used (`HOUR_TYPE_SHORT` in `timetable-grid.ts`), because it is ЛНУ's system.
Positions are abbreviated the way ЛНУ timetables abbreviate them: `проф.`, `доц.`, `ст. викл.`,
`викл.`, `ас.` (`POSITION_SHORT`).

## 5. What was deliberately left out

- **Two shifts.** ЛП and КПІ allow a second shift (slots 5–8 after 14:50); the model knows only a set
  of start times, and a shift cannot be derived from that.
- **Different bell schedules for different buildings**, as МНАУ has. `ClassStartTimeSet` is attached
  to a faculty, not to a building.
- **A reference to the order** that brought the timetable into force — ХНУ ім. Каразіна prints
  «наказ 0401-483 від 24.09.2024» — and a **qualified electronic signature**. Both are fields the
  model does not have.
- **Subgroups.** At ЛП «чисельник/знаменник» denotes subgroups rather than weeks — a semantic trap.
  Here it always means week parity, as `timetable_entries.week_parity` does.

## 6. Technical decisions

### One grid for six screens and the document

`timetable-grid.ts` is a pure function,
`buildTimetableGrid(entries, { columnMode, academicHourMinutes })`. `columnMode` decides what runs
along the horizontal, and with it which of the five documents this is: `group` — the timetable a
faculty publishes; `lecturer` — the departmental one; `room` — the room one; `single` — a single
subject, which is what the lecturer, room and academic-group sheets use. The
same object feeds both `TimetableView` on screen and `timetable-report.ts` in the PDF, so a timetable
rendered six ways is not six opportunities to disagree.

The layout follows the **column count, not the kind**: one column prints as a list (day · пара · time
· week · discipline · kind of class · room · the other party), several as a grid. That is why the
academic-group sheet needed nothing but a title and a note — one group's timetable is one column
by construction, and the far column names the викладач rather than the groups, since a sheet about
one group need not be told which group it is.

A class lands in **every column it belongs to**: a lecture given to three groups occupies three cells
of the group grid. That is what makes the printed sheet readable down a group's column — and it is
how the published ones look.

### Discipline names are printed bare

On screen a discipline is named with its `course_tags` in parentheses — «Іноземна мова
(англійською)» — because two rows of a table can otherwise carry the same name and mean different
courses. **This sheet prints the bare `courses.name`.**

The split is deliberate and is enforced at the source, not here: the row objects these documents are
built from carry both forms, and the printing code reads the bare one. A tag is a disambiguator for
someone scanning a list, not part of what the discipline is called; a printed form is read one line
at a time, its column widths are measured for the stored name, and the tag text would push against
them for no reader who needs it. See *Naming a discipline* in
[`timetable-ui/README.md`](./README.md) for the rule and `course-label.ts` for the one function that
applies it.

### Semester

`timetable_entries` **has no semester of its own** — it sits two joins away, on the curriculum item.
So each of the six screens filters by `semesterParity` (a relational filter on the backend), with
the default taken from `current_semester_parity`. Without it autumn and spring overlap and rooms look
doubly booked — which is exactly why the older, unfiltered and unscoped `/timetable` page was removed
rather than repaired. On «Мій кабінет» the filter is the page's own: `TimetableView` hides its picker
when `externalSemesterParity` is bound, so the plan and the timetable beside it cannot end up showing
different half-years.

**There is no "whole year" sheet, and there cannot be.** The picker offers one half-year or the
other and nothing else: a grid holding both at once overlays classes that never coexist, and a
document is worse than a screen here, because the reader cannot clear a filter to check. The
subtitle follows — every sheet is headed «І семестр {рік} навчального року» or «ІІ семестр …», and
the older «{рік} навчальний рік» form is gone along with the state that produced it. The value is
never empty: `TimetableView` seeds it from `current_semester_parity`, falls back to `ODD` when that
property cannot be read, and passes `[clearable]="false"` to the picker — the ✕ would otherwise emit
`''`, which the backend's parity filter matches no row with, emptying the timetable and blaming the
data.

### The faculty sheet can be narrowed, and then it is not the faculty's

«Розклад факультету» filters its grid by семестр, курс, освітня програма and академічна група. All four
narrow the academic-group ids the page passes down, which *is* the scope — a faculty timetable is the
timetable of its groups, `timetableEntryConnection` having no `facultyId` filter of its own. Two
consequences reach the document.

**The subject names the scope.** An export carries the faculty plus whichever of курс / освітня програма
/ група is active, so a sheet holding a subset cannot present itself as the whole faculty's. ЛНУ
prints one sheet per курс in any case; what the filter adds is that the sheet says which.

**Narrowing to a single group changes the `kind`, and with it whether the document is official.**
One group is one column, and `isOfficial` — the predicate §2 calls the central decision in this
document — is `kind === 'FACULTY'`. A single-column faculty sheet would print the гриф, the МОН
letterhead, ПОГОДЖЕНО and the dean's signature block over one group's week, and would name that group
in the far column of a list layout that exists to name *the other party*. So the export switches to
`ACADEMIC_GROUP`, which is the kind that shape belongs to: a reference sheet, no approval apparatus,
the group named once in the subject rather than on every line.

### Testing

`timetable-grid.ts` and `timetable-report.ts` are free of Angular and the DOM, so they render under
Node. They were checked against five sets: a faculty (6 groups), a department (4 lecturers), a
lecturer, a room, and an empty timetable. Beyond the layout, the invariants checked are:

- every class lands in the grid exactly once per column it belongs to — or is reported as unplaced,
  but never disappears silently;
- a shared lecture appears in the column of every group it is taught to;
- the end time follows the academic-hour setting (40 min → 09:50, 45 min → 10:00);
- changing `columnMode` does not change the number of classes, only how they are grouped;
- чисельник is listed before знаменник in a shared cell.

The output is validated with `qpdf --check`; `pdftotext` confirms that the Cyrillic extracts
correctly.
