import { Component, DestroyRef, ElementRef, computed, inject, input, output, signal, viewChild,
         ChangeDetectionStrategy } from '@angular/core';

/** One value a filter can take, with what choosing it would show. */
export interface FilterOption {
  id: string;
  label: string;
  /** Classes it has under the other filters in force; 0 puts it below the line. */
  count: number;
  hard: number;
  soft: number;
}

export interface FilterChange {
  ids: string[];
  /** The value has nothing under the *other* filters, so choosing it means leaving them. */
  leaveOthers: boolean;
}

/**
 * A filter meant for moving about rather than for filling in: which група, викладач or аудиторія is on
 * screen.
 *
 * Clicking a name shows that one alone and closes the list; the checkbox beside it adds to the choice
 * instead. The arrows either side step to the previous and the next name without opening anything, which
 * is how a деканат reads a timetable — group after group. Each name carries how many classes it has and
 * how many of them have a problem, so the list answers "where should I look?" before it is asked.
 *
 * A name with no classes under the other filters is not hidden: it is listed below a line, and choosing it
 * drops those filters. Hiding it would make switching from a group to somebody who does not teach it a
 * matter of first working out which filter is in the way.
 */
@Component({
  selector: 'app-filter-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <span class="fp-label">{{ label() }}</span>
    <div class="fp-row">
      <button type="button" class="fp-step" (click)="step(-1)" [disabled]="reachable().length === 0"
              [title]="'Попередній: ' + label().toLowerCase()" [attr.aria-label]="'Попередній: ' + label()">‹</button>
      <button type="button" class="fp-main" [class.on]="selected().length" (click)="toggleOpen()"
              [attr.aria-expanded]="open()" [title]="summary()">
        <span class="fp-value">{{ summary() }}</span>
        <span class="fp-caret">▾</span>
      </button>
      @if (selected().length) {
        <button type="button" class="fp-clear" (click)="emit([])" title="Прибрати фільтр"
                [attr.aria-label]="'Прибрати фільтр: ' + label()">✕</button>
      }
      <button type="button" class="fp-step" (click)="step(1)" [disabled]="reachable().length === 0"
              [title]="'Наступний: ' + label().toLowerCase()" [attr.aria-label]="'Наступний: ' + label()">›</button>
    </div>
    @if (open()) {
      <div class="fp-panel">
        <input #box class="fp-search" type="text" placeholder="Пошук…" autocomplete="off"
               [value]="search()" (input)="onSearch($event)" (keydown)="onKey($event)" />
        <ul class="fp-list">
          @for (o of shown(); track o.id; let i = $index) {
            @if (o.count === 0 && (i === 0 || shown()[i - 1].count > 0) && othersActive()) {
              <li class="fp-divider">Поза іншими фільтрами — вибір їх зніме</li>
            }
            <li [class.sel]="isSelected(o.id)" [class.active]="i === active()" [class.empty]="o.count === 0">
              <input type="checkbox" [checked]="isSelected(o.id)" (change)="toggle(o)"
                     [attr.aria-label]="'Додати до вибору: ' + o.label" title="Додати до вибору" />
              <button type="button" class="fp-pick" (click)="only(o)">
                <span class="fp-name">{{ o.label }}</span>
                @if (o.hard) { <span class="fp-badge hard" title="Занять із порушеннями">{{ o.hard }}</span> }
                @if (o.soft) { <span class="fp-badge soft" title="Занять із зауваженнями">{{ o.soft }}</span> }
                <span class="fp-count" title="Усього занять">{{ o.count }}</span>
              </button>
            </li>
          } @empty {
            <li class="fp-divider">Нічого не знайдено</li>
          }
        </ul>
      </div>
    }
  `
})
export class FilterPicker {
  label = input.required<string>();
  /** What the control says when nothing is chosen — «Усі групи». */
  allLabel = input.required<string>();
  /** In reading order. */
  options = input<FilterOption[]>([]);
  selected = input<string[]>([]);
  /** Whether any *other* filter is in force — only then is the line in the list worth explaining. */
  othersActive = input(false);
  changed = output<FilterChange>();

  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private box = viewChild<ElementRef<HTMLInputElement>>('box');

  open = signal(false);
  search = signal('');
  active = signal(0);

  /** What the arrows step through: only what the other filters leave something of. */
  reachable = computed(() => this.options().filter((o) => o.count > 0));

  shown = computed(() => {
    const q = this.search().trim().toLowerCase();
    const list = q ? this.options().filter((o) => o.label.toLowerCase().includes(q)) : this.options();
    return [...list.filter((o) => o.count > 0), ...list.filter((o) => o.count === 0)];
  });

  summary = computed(() => {
    const ids = this.selected();
    if (!ids.length) return this.allLabel();
    const names = ids.map((id) => this.options().find((o) => o.id === id)?.label ?? '…');
    return names.length <= 2 ? names.join(', ') : `${names[0]} та ще ${names.length - 1}`;
  });

  isSelected(id: string): boolean {
    return this.selected().includes(id);
  }

  toggleOpen() {
    this.open.set(!this.open());
    if (!this.open()) return;
    this.search.set('');
    this.active.set(Math.max(0, this.shown().findIndex((o) => this.isSelected(o.id))));
    setTimeout(() => {
      this.box()?.nativeElement.focus();
      this.host.nativeElement.querySelector('.fp-list li.active')?.scrollIntoView({ block: 'nearest' });
    });
  }

  onSearch(e: Event) {
    this.search.set((e.target as HTMLInputElement).value);
    this.active.set(0);
  }

  onKey(e: KeyboardEvent) {
    const n = this.shown().length;
    if (e.key === 'Escape') { this.open.set(false); e.stopPropagation(); return; }
    if (e.key === 'Enter') { const o = this.shown()[this.active()]; if (o) this.only(o); e.preventDefault(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!n) return;
    this.active.set((this.active() + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    setTimeout(() => this.host.nativeElement.querySelector('.fp-list li.active')?.scrollIntoView({ block: 'nearest' }));
  }

  only(o: FilterOption) {
    this.open.set(false);
    this.changed.emit({ ids: [o.id], leaveOthers: o.count === 0 });
  }

  toggle(o: FilterOption) {
    const cur = this.selected();
    const adding = !cur.includes(o.id);
    this.changed.emit({
      ids: adding ? [...cur, o.id] : cur.filter((id) => id !== o.id),
      leaveOthers: adding && o.count === 0
    });
  }

  emit(ids: string[]) {
    this.changed.emit({ ids, leaveOthers: false });
  }

  /** From nothing, forward means the first name and back means the last. */
  step(by: 1 | -1) {
    const list = this.reachable();
    if (!list.length) return;
    const at = list.findIndex((o) => o.id === this.selected()[0]);
    const next = at < 0 ? (by > 0 ? 0 : list.length - 1) : (at + by + list.length) % list.length;
    this.emit([list[next].id]);
  }

  constructor() {
    const onDocClick = (e: MouseEvent) => {
      if (this.open() && !this.host.nativeElement.contains(e.target as Node)) this.open.set(false);
    };
    document.addEventListener('click', onDocClick, true);
    inject(DestroyRef).onDestroy(() => document.removeEventListener('click', onDocClick, true));
  }
}
