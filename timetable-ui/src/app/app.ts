import { Component, inject, ChangeDetectionStrategy } from '@angular/core';
import { Router, RouterOutlet, RouterLink, RouterLinkActive } from '@angular/router';
import { AuthService } from './auth.service';
import { Avatar } from './avatar';
import { ConfirmDialog } from './confirm-dialog';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, ConfirmDialog, Avatar],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './app.css'
})
export class App {
  /** Where the mouse button last went down — what the constructor's click guard compares with. */
  private pressed: EventTarget | null = null;

  auth = inject(AuthService);
  private router = inject(Router);

  constructor() {
    // Every form closes on a click outside it. Selecting text and letting go past the edge is such a
    // click as far as the browser is concerned — it lands on the backdrop — and used to throw away
    // everything typed. Only a press that *began* on the backdrop counts.
    document.addEventListener('mousedown', (e) => { this.pressed = e.target; }, true);
    document.addEventListener('click', (e) => {
      const onBackdrop = (e.target as Element | null)?.classList?.contains('modal-backdrop');
      if (onBackdrop && this.pressed !== e.target) e.stopPropagation();
    }, true);
  }

  logout() {
    this.auth.logout();
    this.router.navigateByUrl('/login');
  }
}
