import { ChangeDetectionStrategy, Component, computed, input, linkedSignal } from '@angular/core';
import { ImageRef } from './images';

/**
 * A picture in a circle, or the initials of whoever has none.
 *
 * `size` is in CSS pixels. Ask GraphQL for twice that (`url(size: 2×)`), which is what a dense screen
 * draws it with.
 */
@Component({
  selector: 'app-avatar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'avatar', '[class.avatar-emblem]': 'emblem()', '[class.avatar-empty]': '!shown()',
    '[style.width.px]': 'size()', '[style.height.px]': 'size()', '[style.fontSize.px]': 'size() * (emblem() ? 0.24 : 0.36)'
  },
  template: `
    @if (shown(); as image) {
      <img [src]="image.url" alt="" loading="lazy" decoding="async" (error)="shown.set(null)" />
    } @else {
      <span aria-hidden="true">{{ initials() }}</span>
    }
  `
})
export class Avatar {
  image = input<ImageRef | null | undefined>(null);
  name = input('');
  size = input(40);
  /** An emblem is shown whole; a portrait fills its circle. */
  emblem = input(false);

  /** Falls back to the initials when the address no longer works, until a fresh one is bound. */
  shown = linkedSignal(() => this.image() ?? null);

  /** «Іваненко Іван» → «ІІ»; an abbreviation is its own initials. */
  initials = computed(() => {
    const words = this.name().trim().split(/\s+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '').slice(0, this.emblem() ? 5 : 1)).toLocaleUpperCase('uk');
  });
}
