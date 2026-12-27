import { ChangeDetectionStrategy, Component, computed, forwardRef, input, signal } from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { DropdownList } from './dropdown';

export type Option = { id: string; label: string };

/**
 * A select2-like dropdown: type to filter options, or move with the arrows and press Enter. Works with
 * [(ngModel)].
 *
 * The options swallow their own mouse events because the control nearly always sits in a `<label>`,
 * which answers a click on its contents by focusing the input — and focusing is what opens the list,
 * so it would come straight back after every choice.
 */
@Component({
  selector: 'app-search-select',
  template: `
    <div class="ss" [class.open]="list.open()">
      <div class="ss-control">
        <input
          class="ss-input"
          role="combobox" [attr.aria-expanded]="list.open()"
          [value]="list.open() ? list.search() : display()"
          [placeholder]="list.open() && display() ? display() : placeholder()"
          (input)="list.type($event)"
          (focus)="list.show()"
          (mousedown)="list.show()"
          (keydown)="list.key($event, take)"
          autocomplete="off" />
        @if (value() && !list.open() && clearable()) {
          <button type="button" class="ss-clear" aria-label="Очистити" (click)="clear($event)">✕</button>
        }
        <span class="ss-arrow">▾</span>
      </div>
      @if (list.open()) {
        <ul class="ss-menu">
          @for (o of list.drawn(); track o.id; let i = $index) {
            <li [class.sel]="o.id === value()" [class.active]="i === list.active()"
                (mousedown)="$event.preventDefault()" (click)="$event.preventDefault(); pick(o)">{{ o.label }}</li>
          } @empty {
            <li class="ss-empty">Нічого не знайдено</li>
          }
          @if (list.hidden()) { <li class="ss-empty">…і ще {{ list.hidden() }}. Уточніть пошук.</li> }
        </ul>
      }
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => SearchSelect), multi: true }]
})
export class SearchSelect implements ControlValueAccessor {
  options = input<Option[]>([]);
  placeholder = input('— оберіть —');
  /**
   * Whether the ✕ that empties the control is offered. Set `false` where `''` is not a value the
   * field can hold — the семестр picker above a timetable, say: the empty string is not "no filter"
   * there, it is a value the backend's parity filter matches no row with, so clearing would empty
   * the grid and blame the data. Where `''` *is* a meaning the screen has — «Мій кабінет»'s tables
   * read it as the whole year — the ✕ is offered and the host decides what an empty value does.
   */
  clearable = input(true);

  value = signal('');
  readonly list = new DropdownList(this.options, () => this.value());
  readonly take = (o: Option) => this.pick(o);

  private onChange: (v: any) => void = () => {};
  private onTouched: () => void = () => {};

  display = computed(() => this.options().find((o) => o.id === this.value())?.label ?? '');

  writeValue(v: any) { this.value.set(v == null ? '' : String(v)); }
  registerOnChange(fn: any) { this.onChange = fn; }
  registerOnTouched(fn: any) { this.onTouched = fn; }

  pick(o: Option) {
    this.value.set(o.id);
    this.onChange(o.id);
    this.onTouched();
    this.list.close();
  }

  clear(e: Event) {
    e.stopPropagation();
    this.value.set('');
    this.onChange('');
  }
}
