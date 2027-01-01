import { ChangeDetectionStrategy, Component, computed, inject, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from './auth.service';
import { ImageLibrary } from './image-library';
import { ProfileImageEditor } from './profile-image';

/**
 * «Мій профіль»: the account itself — its photo, and every image it has uploaded. Not «Мій кабінет»,
 * which is the викладач or the студент the account belongs to and is empty for one that belongs to
 * nobody; anybody who can sign in has this page.
 */
@Component({
  selector: 'app-profile-page',
  imports: [RouterLink, ProfileImageEditor, ImageLibrary],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (auth.currentUser(); as u) {
      <div class="page-header"><div><h2>Мій профіль</h2><p class="muted">{{ name() }} &middot; {{ u.email }}</p></div></div>

      <div class="card profile-card">
        <app-profile-image entityType="USER" [entityId]="u.id" [image]="u.profileImage" [name]="name()"
                           [canEdit]="true" (changed)="onPhotoChanged()" />
      </div>
      <p class="muted">
        Це фото облікового запису: його видно поруч з вашим іменем у цій системі. Фото викладача чи
        студента змінює той, хто веде їхні дані. <a class="ent-link" routerLink="/change-password">Змінити пароль</a>
      </p>

      <h3 class="hours-title profile-library">Мої зображення</h3>
      <app-image-library />
    }
  `
})
export class ProfilePage {
  auth = inject(AuthService);
  private library = viewChild(ImageLibrary);

  onPhotoChanged() {
    this.auth.refreshMe().subscribe();
    this.library()?.load();
  }

  name = computed(() => {
    const u = this.auth.currentUser();
    return u ? `${u.lastName} ${u.firstName}` : '';
  });
}
