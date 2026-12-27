import { DestroyRef, ElementRef, Signal, computed, inject, signal } from '@angular/core';

type Option = { id: string; label: string };

/** Options drawn at once. A list of 2000 викладачі is searched, not scrolled, and drawing it all took a visible moment. */
const DRAWN = 200;

/**
 * What `app-search-select` and `app-multi-select` share: finding an option by typing, moving through
 * the list with the arrows, and closing on Escape, on a click elsewhere and on leaving with Tab.
 *
 * Built in a field initialiser — it needs an injection context.
 */
export class DropdownList {
  private host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  readonly open = signal(false);
  readonly search = signal('');
  /** Which drawn option Enter would take. */
  readonly active = signal(0);

  /** Every word typed must be in the label, in any order: «петренко іван» finds «Петренко Оксана Іванівна» too. */
  readonly filtered: Signal<Option[]> = computed(() => {
    const words = this.search().toLocaleLowerCase('uk').split(/\s+/).filter(Boolean);
    return words.length
      ? this.options().filter((o) => { const l = o.label.toLocaleLowerCase('uk'); return words.every((w) => l.includes(w)); })
      : this.options();
  });
  readonly drawn = computed(() => this.filtered().slice(0, DRAWN));
  readonly hidden = computed(() => this.filtered().length - this.drawn().length);

  constructor(private options: Signal<Option[]>, private current: () => string | undefined) {
    // `document` in the CAPTURE phase: a modal's content wrapper stops the click from bubbling, so a
    // bubble-phase listener would never see it and the list would stay open.
    const onDocClick = (e: MouseEvent) => { if (!this.host.contains(e.target as Node)) this.close(); };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget && !this.host.contains(e.relatedTarget as Node)) this.close();
    };
    document.addEventListener('click', onDocClick, true);
    this.host.addEventListener('focusout', onFocusOut);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('click', onDocClick, true);
      this.host.removeEventListener('focusout', onFocusOut);
    });
  }

  show() {
    if (this.open()) return;
    this.open.set(true);
    this.active.set(Math.max(0, this.drawn().findIndex((o) => o.id === this.current())));
    this.reveal();
  }

  close() {
    if (!this.open()) return;
    this.open.set(false);
    this.search.set('');
  }

  type(e: Event) {
    this.show();
    this.search.set((e.target as HTMLInputElement).value);
    this.active.set(0);
  }

  key(e: KeyboardEvent, take: (o: Option) => void) {
    if (e.key === 'Escape') {
      if (this.open()) { e.stopPropagation(); this.close(); }
      return;
    }
    if (e.key === 'Enter') {
      // Never the form's own submit: the reader is choosing from a list, not finishing the form.
      e.preventDefault();
      if (!this.open()) { this.show(); return; }
      const o = this.drawn()[this.active()];
      if (o) take(o);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!this.open()) { this.show(); return; }
    const n = this.drawn().length;
    if (n) this.active.set((this.active() + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    this.reveal();
  }

  private reveal() {
    setTimeout(() => this.host.querySelector('.ss-menu li.active')?.scrollIntoView({ block: 'nearest' }));
  }
}
