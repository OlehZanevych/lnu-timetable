import { AfterViewInit, Component, ElementRef, computed, inject, input, linkedSignal, output, signal,
         ChangeDetectionStrategy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Option, SearchSelect } from './search-select';
import { DAY_OF_WEEK_OPTIONS } from './entities';
import { BoardPlacement, Issue, SlotOption, TimetableBoard, formatMinutes, worstOf } from './timetable-board';
import { PARITY_DENOMINATOR, PARITY_NUMERATOR } from './timetable-rules';

/** The room choice that means "whichever allowed one is free at that hour". */
const ANY_ROOM = 'any';

/** How many free rooms are offered by name before the rest are only counted. */
const ROOM_CHIPS = 14;

/**
 * «Час заняття» — every start time a class could have, a block per day, each saying what it would cost.
 *
 * Green breaks nothing, yellow names the inconveniences, red names what makes it impossible *and* the
 * inconveniences. The judgement is `TimetableBoard.consider`, so it counts what the class leaves behind
 * as well as what it meets.
 *
 * The room matters as much as the hour: by default the class keeps the one it has, and an hour at which
 * that room is taken is red — with the rooms that are free then a click away. Choosing «будь-яка вільна»
 * instead judges every hour in its best free room.
 */
@Component({
  selector: 'app-slot-picker',
  templateUrl: './slot-picker.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, SearchSelect]
})
export class SlotPicker implements AfterViewInit {
  private host = inject<ElementRef<HTMLElement>>(ElementRef);

  board = input.required<TimetableBoard>();
  classKey = input.required<string>();
  heading = input.required<string>();
  /** Groups and lecturers — who the choice is being made for. */
  people = input('');
  /** What the card holds now, saved or not. The picker opens on it. */
  draft = input<{ day: number | null; start: number | null; roomId: string | null; parity: number }>(
    { day: null, start: null, roomId: null, parity: 0 });
  saving = input(false);
  /** Why the last attempt to save failed — the page's own message is behind this window. */
  error = input('');

  chosen = output<BoardPlacement>();
  closed = output<void>();

  readonly formatMinutes = formatMinutes;
  readonly PARITIES = [
    { code: PARITY_NUMERATOR, label: 'Чисельник' },
    { code: PARITY_DENOMINATOR, label: 'Знаменник' }
  ];

  parity = linkedSignal(() => this.draft().parity);
  roomChoice = linkedSignal(() => this.draft().roomId ?? ANY_ROOM);
  onlyClean = signal(false);
  private picked = linkedSignal<{ day: number; start: number } | null>(() => {
    const d = this.draft();
    return d.day != null && d.start != null ? { day: d.day, start: d.start } : null;
  });
  /** A room chosen for the picked hour alone, off the list of free ones. */
  private pickedRoom = signal<string | null>(null);

  cls = computed(() => this.board().get(this.classKey())!);
  inRoom = computed(() => this.board().isInRoom(this.cls()));

  roomOptions = computed<Option[]>(() => {
    const c = this.cls();
    const ids = [...this.board().allowedRooms(c)];
    for (const id of [this.draft().roomId, c.placement?.roomId]) if (id && !ids.includes(id)) ids.unshift(id);
    return [{ id: ANY_ROOM, label: 'будь-яка вільна з дозволених' },
            ...ids.map((id) => ({ id, label: this.roomName(id) }))];
  });

  private slots = computed(() => this.board().slots(
    this.classKey(), this.parity(), this.roomChoice() === ANY_ROOM ? null : this.roomChoice()));

  days = computed(() => {
    const slots = this.slots();
    return this.board().context.days.map((day) => ({
      day,
      label: DAY_OF_WEEK_OPTIONS.find((o) => Number(o.value) === day)?.label ?? String(day),
      slots: slots.filter((s) => s.day === day).map((s) => ({
        ...s, lines: this.board().briefly(this.cls(), s.issues), roomTaken: s.issues.some((i) => i.subjectKind === 'room')
      }))
    }));
  });
  rowCount = computed(() => Math.max(1, ...this.days().map((d) => d.slots.length)));
  counts = computed(() => {
    const s = this.slots();
    return {
      clean: s.filter((x) => !x.severity).length,
      soft: s.filter((x) => x.severity === 'soft').length,
      hard: s.filter((x) => x.severity === 'hard').length
    };
  });

  suggestions = computed(() => this.board().suggest(this.classKey(), 4).filter((s) => s.severity !== 'hard').slice(0, 3));

  /** The hour the footer is about, with the room it would be held in. */
  selection = computed<{ slot: SlotOption; placement: BoardPlacement; issues: Issue[] } | null>(() => {
    const at = this.picked();
    const slot = at && this.slots().find((s) => s.day === at.day && s.start === at.start);
    if (!slot) return null;
    const room = this.pickedRoom();
    if (!room) return { slot, placement: slot.placement, issues: slot.issues };
    const placement = { ...slot.placement, roomId: room };
    return { slot, placement, issues: this.board().consider(this.classKey(), placement) };
  });
  severity = computed(() => { const s = this.selection(); return s ? worstOf(s.issues) : null; });
  freeChips = computed(() => this.selection()?.slot.freeRoomIds.slice(0, ROOM_CHIPS) ?? []);
  moreRooms = computed(() => Math.max(0, (this.selection()?.slot.freeRoomIds.length ?? 0) - ROOM_CHIPS));

  /** Nothing to save when the footer describes exactly what is stored already. */
  unchanged = computed(() => {
    const p = this.selection()?.placement, was = this.cls().placement;
    return !!p && !!was && p.day === was.day && p.start === was.start && p.roomId === was.roomId && p.parity === was.parity;
  });

  /** Opens on the hour in question rather than on Monday morning. */
  ngAfterViewInit() {
    this.showPicked();
  }

  private showPicked() {
    const slot = this.host.nativeElement.querySelector<HTMLElement>('.sp-slot.picked, .sp-slot.current')
      ?? this.host.nativeElement.querySelector<HTMLElement>('.sp-slot');
    slot?.scrollIntoView({ block: 'center' });
    slot?.focus({ preventScroll: true });
  }

  roomName(id: string | null): string {
    return id ? this.board().context.names.room.get(id) ?? '—' : '—';
  }

  dayName(day: number): string {
    return DAY_OF_WEEK_OPTIONS.find((o) => Number(o.value) === day)?.label ?? '';
  }

  parityLabel(code: number): string {
    return this.PARITIES.find((p) => p.code === code)?.label.toLowerCase() ?? '';
  }

  pick(s: SlotOption) {
    this.picked.set({ day: s.day, start: s.start });
    this.pickedRoom.set(null);
  }

  isPicked(s: SlotOption): boolean {
    const p = this.picked();
    return !!p && p.day === s.day && p.start === s.start;
  }

  setRoom(id: string) {
    this.roomChoice.set(id || ANY_ROOM);
    this.pickedRoom.set(null);
  }

  setParity(code: number) {
    this.parity.set(code);
    this.pickedRoom.set(null);
  }

  pickRoom(id: string) {
    this.pickedRoom.set(id);
  }

  take(s: SlotOption) {
    if (this.cls().isBiweekly) this.parity.set(s.placement.parity);
    this.pick(s);
    this.pickedRoom.set(s.placement.roomId);
    setTimeout(() => this.showPicked());
  }

  save() {
    const s = this.selection();
    if (s && !this.saving() && !this.unchanged()) this.chosen.emit(s.placement);
  }
}
