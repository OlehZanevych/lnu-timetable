import { DestroyRef, Directive, ElementRef, Signal, computed, inject, output, signal } from '@angular/core';

/** Says when its element is about to scroll into view — how a long list asks for its next page. */
@Directive({ selector: '[appWhenVisible]' })
export class WhenVisible {
  appWhenVisible = output<void>();

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) this.appWhenVisible.emit(); },
      { rootMargin: '800px' });
    observer.observe(host);
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }
}

/** What {@link portions} hands a template: the part drawn so far, and how to ask for more. */
export interface Portions<T> {
  drawn: Signal<T[]>;
  hasMore: Signal<boolean>;
  more(): void;
}

/**
 * Draws a long list a portion at a time. All of it is loaded and searched; only the drawing waits,
 * because it is several hundred cards of pickers in the document, not the data, that makes a page slow.
 *
 * ```html
 * @for (x of rows.drawn(); track x.id) { … }
 * @if (rows.hasMore()) { <p class="muted" (appWhenVisible)="rows.more()">…</p> }
 * ```
 *
 * The count never shrinks by itself: a reload after saving must not throw the reader back to the top.
 */
export function portions<T>(all: Signal<T[]>, size: number): Portions<T> {
  const shown = signal(size);
  return {
    drawn: computed(() => all().slice(0, shown())),
    hasMore: computed(() => shown() < all().length),
    more: () => shown.update((n) => n + size)
  };
}
