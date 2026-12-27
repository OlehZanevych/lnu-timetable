import { ChangeDetectionStrategy, Component, ElementRef, computed, forwardRef, input, signal, viewChild } from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { DropdownList } from './dropdown';
import { Option } from './search-select';

/**
 * A checkbox-list dropdown for selecting several options at once (e.g. academic groups).
 * Works with [(ngModel)] bound to a string[] of selected ids. Reuses the same `.ss*` classes
 * as app-search-select for a consistent look, with its own tag/checkbox styling on top.
 */
@Component({
  selector: 'app-multi-select',
  template: `
    <div class="ss ms" [class.open]="list.open()">
      <div class="ss-control ms-control" tabindex="0" role="combobox" [attr.aria-expanded]="list.open()"
           (click)="show()" (keydown)="onControlKey($event)">
        <div class="ms-tags">
          @if (selectedLabels().length) {
            @for (label of selectedLabels(); track label) {
              <span class="ms-tag">{{ label }}</span>
            }
          } @else {
            <span class="ms-placeholder">{{ placeholder() }}</span>
          }
        </div>
        <span class="ss-arrow">▾</span>
      </div>
      @if (list.open()) {
        <div class="ss-menu ms-menu">
          <input #box
            class="ss-input ms-search"
            [value]="list.search()"
            (input)="list.type($event)"
            (keydown)="list.key($event, take)"
            placeholder="Пошук..."
            autocomplete="off" />
          <ul class="ms-list">
            @for (o of list.drawn(); track o.id; let i = $index) {
              <li [class.sel]="isSelected(o.id)" [class.active]="i === list.active()" (click)="toggle(o.id)">
                <input type="checkbox" tabindex="-1" [checked]="isSelected(o.id)" (click)="$event.preventDefault()" />
                <span>{{ o.label }}</span>
              </li>
            } @empty {
              <li class="ss-empty">Нічого не знайдено</li>
            }
            @if (list.hidden()) { <li class="ss-empty">…і ще {{ list.hidden() }}. Уточніть пошук.</li> }
          </ul>
        </div>
      }
    </div>
  `,
  styles: [`
    .ms-control { flex-wrap: wrap; min-height: 38px; cursor: pointer; padding: 4px 6px; gap: 4px; }
    .ms-tags { flex: 1; display: flex; flex-wrap: wrap; gap: 4px; }
    .ms-tag { background: #eef2f9; color: var(--navy, #1d4f91); font-size: 12px; padding: 2px 8px; border-radius: 10px; }
    .ms-placeholder { color: #9aa5b1; font-size: 13px; padding: 4px 2px; }
    .ms-menu { padding: 6px; }
    .ms-search { border: 1px solid var(--line, #d8dee5); border-radius: 6px; margin-bottom: 4px; width: 100%; box-sizing: border-box; }
    .ms-list { list-style: none; margin: 0; padding: 0; max-height: 180px; overflow-y: auto; }
    .ms-list li { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 4px; cursor: pointer; font-size: 13px; }
    .ms-list li:hover { background: #eef2f9; }
    .ms-list li.sel { background: #f3f7fd; }
  `],
  changeDetection: ChangeDetectionStrategy.Eager,
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => MultiSelect), multi: true }]
})
export class MultiSelect implements ControlValueAccessor {
  options = input<Option[]>([]);
  placeholder = input('— оберіть —');

  value = signal<string[]>([]);
  readonly list = new DropdownList(this.options, () => this.value()[0]);
  readonly take = (o: Option) => this.toggle(o.id);
  private box = viewChild<ElementRef<HTMLInputElement>>('box');

  private onChange: (v: any) => void = () => {};
  private onTouched: () => void = () => {};

  selectedLabels = computed(() => {
    const ids = new Set(this.value());
    return this.options().filter((o) => ids.has(o.id)).map((o) => o.label);
  });

  isSelected(id: string): boolean {
    return this.value().includes(id);
  }

  writeValue(v: any) {
    this.value.set(Array.isArray(v) ? v.map((x) => String(x)) : []);
  }

  registerOnChange(fn: any) { this.onChange = fn; }
  registerOnTouched(fn: any) { this.onTouched = fn; }

  /** Opening puts the cursor in the search box, so the next thing typed looks for an option. */
  show() {
    this.list.show();
    setTimeout(() => this.box()?.nativeElement.focus());
  }

  onControlKey(e: KeyboardEvent) {
    if (e.key === 'Escape') { this.list.key(e, this.take); return; }
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    this.show();
  }

  toggle(id: string) {
    const cur = this.value();
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    this.value.set(next);
    this.onChange(next);
    this.onTouched();
  }
}
