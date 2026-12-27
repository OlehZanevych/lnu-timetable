import { Component, computed, input, output, signal, ChangeDetectionStrategy } from '@angular/core';
import { DAY_OF_WEEK_OPTIONS } from './entities';
import { BoardClass, BoardPlacement, Issue, Severity, SlotOption, SubjectKind, TimetableBoard, formatMinutes,
         worstOf } from './timetable-board';
import { PARITY_DENOMINATOR, PARITY_NUMERATOR, PARITY_WEEKLY } from './timetable-rules';

export interface WeekSubject {
  kind: SubjectKind;
  id: string;
  label: string;
}

interface WeekCell {
  day: number;
  start: number;
  classes: BoardClass[];
  /** A bell this group or lecturer waits through — in one of the two weeks or in both. */
  gap: boolean;
}

/**
 * One group's, lecturer's or room's week on one small grid: what the cards below cannot show, because a
 * вікно is a thing between two classes and not a property of either.
 *
 * It is a place to edit from as well as to look at. A class can be dragged to another hour — every cell
 * turns green, yellow or red the moment it is lifted, from the same judgement the start-time window
 * gives — and clicking one opens that window. A drop on red is not refused: it opens the window with the
 * hour chosen and the reasons listed.
 */
@Component({
  selector: 'app-timetable-week',
  templateUrl: './timetable-week.html',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class TimetableWeek {
  board = input.required<TimetableBoard>();
  subject = input.required<WeekSubject>();
  issues = input.required<Map<string, Issue[]>>();
  selected = input<ReadonlySet<string>>(new Set());
  editable = input(false);

  opened = output<string>();
  toggled = output<string>();
  dropped = output<{ key: string; placement: BoardPlacement; severity: Severity | null }>();

  readonly formatMinutes = formatMinutes;

  dragging = signal<string | null>(null);
  over = signal<string | null>(null);

  days = computed(() => this.board().context.days.map((day) => ({
    day, label: DAY_OF_WEEK_OPTIONS.find((o) => Number(o.value) === day)?.label ?? String(day)
  })));

  private mine = computed(() => {
    const { kind, id } = this.subject();
    const has = (c: BoardClass) => kind === 'group' ? c.groupIds.includes(id)
      : kind === 'lecturer' ? c.lecturerIds.includes(id)
      : c.placement ? c.placement.roomId === id : c.roomIds.includes(id);
    return this.board().classes.filter(has);
  });

  waiting = computed(() => this.mine().filter((c) => !c.placement));

  rows = computed(() => {
    const sets = new Set(this.mine().map((c) => c.setId).filter(Boolean));
    const starts = new Set<number>();
    for (const b of this.board().context.bells) if (sets.has(b.setId)) starts.add(b.start);
    for (const c of this.mine()) if (c.placement) starts.add(c.placement.start);
    const sorted = [...starts].sort((a, b) => a - b);
    const cells = new Map<number, WeekCell[]>();
    for (const start of sorted) cells.set(start, []);
    for (const { day } of this.days()) {
      const today = this.board().dayOf(this.subject().kind, this.subject().id, day);
      for (const start of sorted) {
        cells.get(start)!.push({
          day, start,
          classes: today.filter((c) => c.placement!.start === start),
          gap: this.subject().kind !== 'room' && this.isGap(today, start)
        });
      }
    }
    return sorted.map((start) => ({ start, cells: cells.get(start)! }));
  });

  /** Judgements of every hour for the class in hand. */
  private targets = computed(() => {
    const key = this.dragging();
    const c = key ? this.board().get(key) : null;
    const map = new Map<string, SlotOption>();
    if (!key || !c) return map;
    const parity = c.placement?.parity ?? (c.isBiweekly ? PARITY_NUMERATOR : PARITY_WEEKLY);
    for (const s of this.board().slots(key, parity, c.placement?.roomId ?? null)) map.set(`${s.day}:${s.start}`, s);
    return map;
  });

  hint = computed(() => {
    const at = this.over();
    const s = at ? this.targets().get(at) : null;
    if (!s) return null;
    const day = this.days().find((d) => d.day === s.day)?.label ?? '';
    return { when: `${day}, ${formatMinutes(s.start)}–${formatMinutes(s.end)}`, lines: this.board().briefly(this.board().get(this.dragging()!)!, s.issues), severity: s.severity };
  });

  private isGap(today: BoardClass[], start: number): boolean {
    return [PARITY_NUMERATOR, PARITY_DENOMINATOR].some((week) => {
      const inWeek = today.filter((c) => c.placement!.parity === PARITY_WEEKLY || c.placement!.parity === week);
      return inWeek.some((c) => c.placement!.start < start)
        && inWeek.some((c) => c.placement!.start > start)
        && !inWeek.some((c) => c.placement!.start <= start && c.placement!.start + c.durationMinutes > start);
    });
  }

  severityOf(c: BoardClass): Severity | null {
    return worstOf(this.issues().get(c.key) ?? []);
  }

  target(cell: WeekCell): SlotOption | undefined {
    return this.targets().get(`${cell.day}:${cell.start}`);
  }

  names(kind: SubjectKind, ids: string[]): string {
    return ids.map((id) => this.board().context.names[kind].get(id) ?? '—').join(', ');
  }

  /** The two of group, lecturer and room that are not what this grid is about. */
  details(c: BoardClass): string {
    const kind = this.subject().kind;
    const place = c.isOnline ? 'онлайн' : c.abstractRoomId ? this.board().context.abstractRooms.find((a) => a.id === c.abstractRoomId)?.name ?? ''
      : c.placement?.roomId ? `ауд. ${this.names('room', [c.placement.roomId])}` : '';
    // The first name and a count: a lecture for seven groups would leave no space for anything else.
    const some = (of: SubjectKind, ids: string[]) =>
      ids.length > 2 ? `${this.names(of, ids.slice(0, 1))} +${ids.length - 1}` : this.names(of, ids);
    return [kind === 'room' ? '' : place, kind === 'group' ? '' : some('group', c.groupIds),
            kind === 'lecturer' ? '' : some('lecturer', c.lecturerIds)].filter(Boolean).join(' · ');
  }

  /** «лек.», «лаб.» — two classes of one discipline are told apart by nothing else. */
  typeMark(c: BoardClass): string {
    return c.hourType ? `${c.hourType.slice(0, 3).toLowerCase()}.` : '';
  }

  parityMark(c: BoardClass): string {
    const p = c.placement?.parity;
    return p === PARITY_NUMERATOR ? 'чис.' : p === PARITY_DENOMINATOR ? 'знам.' : '';
  }

  tooltip(c: BoardClass): string {
    const head = `${c.title} (${c.hourType.toLowerCase()})\n${this.names('group', c.groupIds)}\n${this.names('lecturer', c.lecturerIds)}`;
    if (c.external) return `${head} — заняття іншого факультету, змінити його тут не можна`;
    return [head, ...(this.issues().get(c.key) ?? []).map((i) => `• ${i.who} ${i.text}`.replace('•  ', '• '))].filter(Boolean).join('\n');
  }

  click(e: MouseEvent, c: BoardClass) {
    if (c.external || !this.editable()) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) this.toggled.emit(c.key);
    else this.opened.emit(c.key);
  }

  dragStart(e: DragEvent, c: BoardClass) {
    e.dataTransfer?.setData('text/plain', c.key);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    // Recolouring the grid in the same task as `dragstart` makes Chrome cancel the drag.
    setTimeout(() => this.dragging.set(c.key));
  }

  dragOver(e: DragEvent, cell: WeekCell) {
    if (!this.target(cell)) return;
    e.preventDefault();
    this.over.set(`${cell.day}:${cell.start}`);
  }

  drop(e: DragEvent, cell: WeekCell) {
    e.preventDefault();
    const key = this.dragging();
    const s = this.target(cell);
    this.dragEnd();
    if (key && s && !s.isCurrent) this.dropped.emit({ key, placement: s.placement, severity: s.severity });
  }

  dragEnd() {
    this.dragging.set(null);
    this.over.set(null);
  }
}
