import { DestroyRef, Injectable, inject } from '@angular/core';
import { CanDeactivateFn } from '@angular/router';
import { AuthService } from './auth.service';
import { ConfirmService } from './confirm-dialog';

/** The editors on screen that can hold unsaved work, each as a question: «is there any now?». */
@Injectable({ providedIn: 'root' })
export class UnsavedWork {
  private checks = new Set<() => boolean>();

  add(check: () => boolean): () => void {
    this.checks.add(check);
    return () => this.checks.delete(check);
  }

  any(): boolean { return [...this.checks].some((check) => check()); }
}

/**
 * Asks before unsaved work is lost, whichever way the reader leaves: closing or reloading the browser
 * tab here, and moving inside the application through {@link unsavedGuard} on the page's route. Call it
 * from a constructor.
 */
export function warnBeforeLosing(hasUnsaved: () => boolean): void {
  const forget = inject(UnsavedWork).add(hasUnsaved);
  const onUnload = (e: BeforeUnloadEvent) => { if (hasUnsaved()) e.preventDefault(); };
  window.addEventListener('beforeunload', onUnload);
  inject(DestroyRef).onDestroy(() => {
    forget();
    window.removeEventListener('beforeunload', onUnload);
  });
}

/**
 * The router runs it on a change of tab as well, because the tab is a path parameter, and leaves it out
 * when only the query string changes — so filtering the timetable never asks. A session that has ended
 * is let through: nothing could be saved any more, and the way to /login must not be blocked.
 */
export const unsavedGuard: CanDeactivateFn<unknown> = () => {
  if (!inject(UnsavedWork).any() || !inject(AuthService).isAuthenticated()) return true;
  return inject(ConfirmService).ask({
    title: 'Незбережені зміни', question: 'Піти зі сторінки без збереження?',
    warning: 'Незбережені зміни буде втрачено.', confirmLabel: 'Піти без збереження', irreversible: false
  });
};
