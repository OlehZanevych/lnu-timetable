import { ChangeDetectionStrategy, Component, ElementRef, Injectable, effect, inject, signal, viewChild } from '@angular/core';

export interface ConfirmRequest {
  /** The heading: «Видалення аудиторії». */
  title: string;
  /** The question itself: «Видалити аудиторію?». */
  question: string;
  /** Which one — shown in bold under the question, so the wrong row is noticed before it is gone. */
  subject?: string;
  /** What goes with it, when anything does. */
  warning?: string;
  /** Defaults to «Так, видалити». */
  confirmLabel?: string;
  /** Says the action cannot be undone; on unless switched off. */
  irreversible?: boolean;
}

/**
 * One question asked in one place, for every action that destroys something.
 *
 * ```ts
 * if (!await this.confirm.ask({ title: 'Видалення аудиторії', question: 'Видалити аудиторію?', subject: name })) return;
 * ```
 *
 * The dialog itself sits once in `app.html`. A second question asked while one is open answers the
 * first with «ні» — nobody can have agreed to a question that is no longer on the screen.
 */
@Injectable({ providedIn: 'root' })
export class ConfirmService {
  readonly current = signal<ConfirmRequest | null>(null);
  private settle: ((yes: boolean) => void) | null = null;

  ask(request: ConfirmRequest): Promise<boolean> {
    this.answer(false);
    this.current.set(request);
    return new Promise((resolve) => { this.settle = resolve; });
  }

  answer(yes: boolean) {
    const settle = this.settle;
    this.settle = null;
    this.current.set(null);
    settle?.(yes);
  }
}

@Component({
  selector: 'app-confirm-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'confirm.answer(false)' },
  template: `
    @if (confirm.current(); as c) {
      <div class="modal-backdrop confirm-backdrop" (click)="confirm.answer(false)">
        <div class="modal modal-confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"
             (click)="$event.stopPropagation()">
          <div class="modal-header">
            <h3 id="confirm-title">{{ c.title }}</h3>
            <button type="button" class="close" aria-label="Закрити" (click)="confirm.answer(false)">&#x2715;</button>
          </div>
          <p class="confirm-text">
            {{ c.question }}
            @if (c.subject) { <br><strong>{{ c.subject }}</strong> }
          </p>
          @if (c.warning) { <p class="confirm-text error">{{ c.warning }}</p> }
          @if (c.irreversible !== false) {
            <p class="confirm-text"><span class="muted">Цю дію неможливо скасувати.</span></p>
          }
          <div class="actions">
            <button type="button" class="danger" (click)="confirm.answer(true)">{{ c.confirmLabel ?? 'Так, видалити' }}</button>
            <button #cancel type="button" class="ghost" (click)="confirm.answer(false)">Скасувати</button>
          </div>
        </div>
      </div>
    }
  `
})
export class ConfirmDialog {
  readonly confirm = inject(ConfirmService);
  private cancel = viewChild<ElementRef<HTMLButtonElement>>('cancel');

  constructor() {
    // «Скасувати» takes the focus, so an Enter pressed out of habit keeps the row.
    effect(() => this.cancel()?.nativeElement.focus());
  }
}
