import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { Avatar } from './avatar';
import { ConfirmService } from './confirm-dialog';
import { ImageEntityType, ImageRef, ImageService } from './images';

/**
 * The picture of a факультет, a person or an account, with the buttons that change it.
 *
 * Nothing is saved by any form around it: choosing a file uploads and sets it at once. It is not one
 * of the form's fields — the picture has its own permission check and its own two requests — so
 * «Скасувати» would be promising to undo something it cannot.
 */
@Component({
  selector: 'app-profile-image',
  imports: [Avatar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'profile-image', '[class.dropping]': 'dropping()',
    '(dragover)': 'onDrag($event)', '(dragleave)': 'dropping.set(false)', '(drop)': 'onDrop($event)'
  },
  template: `
    <app-avatar [image]="image()" [name]="name()" [size]="size()" [emblem]="emblem()" />
    @if (canEdit()) {
      <div class="profile-image-side">
        <div class="profile-image-buttons">
          <input #file type="file" accept="image/*" hidden (change)="onChosen()" />
          <button type="button" class="ghost" [disabled]="busy()" (click)="file.click()">
            {{ image() ? 'Змінити ' + what() : 'Додати ' + what() }}
          </button>
          @if (image() && !busy()) {
            <button type="button" class="ghost danger" (click)="remove()">Прибрати</button>
          }
        </div>
        <p class="muted" aria-live="polite">{{ status() || 'JPEG, PNG, WebP або SVG. Можна перетягнути файл сюди.' }}</p>
        @if (error()) { <p class="error" role="alert">{{ error() }}</p> }
      </div>
    }
  `
})
export class ProfileImageEditor {
  private images = inject(ImageService);
  private confirm = inject(ConfirmService);

  entityType = input.required<ImageEntityType>();
  entityId = input.required<string>();
  image = input<ImageRef | null | undefined>(null);
  name = input('');
  canEdit = input(false);
  size = input(96);

  /** The picture was set or removed: load the entity again, which is where a fresh address comes from. */
  changed = output<void>();

  emblem = computed(() => this.entityType() === 'FACULTY');
  what = computed(() => (this.emblem() ? 'емблему' : 'фото'));

  busy = signal(false);
  status = signal('');
  error = signal('');
  dropping = signal(false);
  private file = viewChild<ElementRef<HTMLInputElement>>('file');

  onChosen() {
    const input = this.file()!.nativeElement;
    const chosen = input.files?.[0];
    input.value = ''; // so that choosing the same file again, after an error, is still a change
    if (chosen) this.upload(chosen);
  }

  onDrag(e: DragEvent) {
    if (!this.canEdit() || !e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    this.dropping.set(true);
  }

  onDrop(e: DragEvent) {
    if (!this.canEdit()) return;
    e.preventDefault();
    this.dropping.set(false);
    const dropped = e.dataTransfer?.files[0];
    if (dropped && !this.busy()) this.upload(dropped);
  }

  private upload(file: File) {
    this.error.set('');
    this.busy.set(true);
    this.status.set('Завантаження…');
    this.images.upload(file).subscribe({
      next: (p) => {
        if (p.done) this.save(p.image.id);
        else this.status.set(p.percent === null ? 'Обробка зображення…' : `Завантаження… ${p.percent} %`);
      },
      error: (e) => this.finish(e.message)
    });
  }

  private save(imageId: string) {
    this.images.setProfile(imageId, this.entityType(), this.entityId()).subscribe({
      next: () => { this.finish(); this.changed.emit(); },
      error: (e) => this.finish(e.message)
    });
  }

  async remove() {
    const image = this.image();
    if (!image || !await this.confirm.ask({
      title: this.emblem() ? 'Емблема' : 'Фото', question: `Прибрати ${this.what()}?`, subject: this.name(),
      confirmLabel: 'Так, прибрати', irreversible: false
    })) return;
    this.error.set('');
    this.busy.set(true);
    this.images.removeProfile(image.id, this.entityType(), this.entityId()).subscribe({
      next: () => { this.finish(); this.changed.emit(); },
      error: (e) => this.finish(e.message)
    });
  }

  private finish(error = '') {
    this.busy.set(false);
    this.status.set('');
    this.error.set(error);
  }
}
