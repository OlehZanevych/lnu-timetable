import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { AccessLevel, allows, maxLevel } from './access-level';
import { AuthService } from './auth.service';
import { ConfirmService } from './confirm-dialog';
import { GraphqlService } from './graphql.service';
import { ImageEntityType } from './images';
import { ResourceAccessPanel } from './resource-access';
import { countUk, mutationError } from './wording';

interface ImageLink { entityType: ImageEntityType; entityId: string; entityName: string | null; }

interface LibraryImage {
  id: string;
  url: string;
  originalName: string | null;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: string;
  ownerId: string | null;
  ownerName: string | null;
  isUsed: boolean;
  links: ImageLink[];
}

const PAGE = 48;
const LINK_LABEL: Record<ImageEntityType, string> = {
  FACULTY: 'Факультет', LECTURER: 'Викладач', STUDENT: 'Студент', USER: 'Обліковий запис'
};
/** The two entity types of the four that have a page to go to. */
const LINK_ROUTE: Partial<Record<ImageEntityType, string>> = { FACULTY: '/faculty', LECTURER: '/lecturer' };

const imagesUk = (n: number) => countUk(n, 'зображення', 'зображення', 'зображень');

/**
 * Uploaded images as a grid: where each is used, deleting one that is not, and sharing one with
 * somebody else. With `scope="ALL"` it is the administrator's, and adds the clean-up.
 */
@Component({
  selector: 'app-image-library',
  imports: [FormsModule, RouterLink, ResourceAccessPanel],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './image-library.html'
})
export class ImageLibrary implements OnInit {
  private gql = inject(GraphqlService);
  private confirm = inject(ConfirmService);
  private auth = inject(AuthService);

  scope = input<'MINE' | 'ALL'>('MINE');

  images = signal<LibraryImage[]>([]);
  total = signal(0);
  loaded = signal(false);
  error = signal('');
  notice = signal('');
  unusedOnly = signal(false);
  sharing = signal<LibraryImage | null>(null);

  /** Hours; what the clean-up spares. Three is long enough for anybody to finish what they are doing. */
  olderThanHours = 3;

  readonly imagesUk = imagesUk;
  hasMore = computed(() => this.images().length < this.total());

  ngOnInit() { this.load(); }

  load(more = false) {
    const q = `query($scope: ImageScope!, $unused: Boolean, $limit: Int!, $offset: Int!, $size: Int) {
      images(scope: $scope, unused: $unused, limit: $limit, offset: $offset) {
        pageInfo { total }
        nodes { id url(size: $size) originalName width height sizeBytes createdAt ownerId ownerName isUsed
                links { entityType entityId entityName } }
      }
    }`;
    this.gql.request(q, {
      scope: this.scope(), unused: this.unusedOnly() ? true : null, limit: PAGE, size: 384,
      offset: more ? this.images().length : 0
    }).subscribe({
      next: (d: any) => {
        this.images.update((old) => (more ? [...old, ...d.images.nodes] : d.images.nodes));
        this.total.set(d.images.pageInfo.total);
        this.loaded.set(true);
        this.auth.accessLevels('IMAGE', this.images().map((i) => i.id)).subscribe((levels) => this.levels.set(levels));
      },
      error: (e) => { this.error.set(e.message); this.loaded.set(true); }
    });
  }

  setUnusedOnly(on: boolean) { this.unusedOnly.set(on); this.load(); }

  /** Per image, because what was shared with this account was shared at some level. */
  private levels = signal<ReadonlyMap<string, AccessLevel>>(new Map());

  may(image: LibraryImage, required: AccessLevel): boolean {
    return allows(maxLevel(this.auth.globalLevel(), this.levels().get(image.id)), required);
  }

  isMine(image: LibraryImage): boolean { return image.ownerId === this.auth.currentUser()?.id; }

  linkLabel(link: ImageLink): string { return `${LINK_LABEL[link.entityType]}: ${link.entityName ?? '—'}`; }
  linkRoute(link: ImageLink): string[] | null {
    const route = LINK_ROUTE[link.entityType];
    return route ? [route, link.entityId] : null;
  }

  describe(image: LibraryImage): string {
    const size = image.sizeBytes < 1_000_000
      ? `${Math.max(1, Math.round(image.sizeBytes / 1000))} КБ` : `${(image.sizeBytes / 1_000_000).toFixed(1).replace('.', ',')} МБ`;
    return `${image.width} × ${image.height}, ${size}`;
  }

  date(image: LibraryImage): string {
    return new Date(image.createdAt).toLocaleString('uk', { dateStyle: 'medium', timeStyle: 'short' });
  }

  async remove(image: LibraryImage) {
    if (!await this.confirm.ask({
      title: 'Видалення зображення', question: 'Видалити зображення?', subject: image.originalName ?? undefined
    })) return;
    this.begin();
    const q = `mutation($id: ID!) { deleteImage(id: $id) { isSuccess errorStatus } }`;
    this.gql.request(q, { id: image.id }).subscribe({
      next: (d: any) => {
        if (d.deleteImage.isSuccess) this.load();
        else this.error.set(mutationError(d.deleteImage.errorStatus, 'Помилка видалення'));
      },
      error: (e) => this.error.set(e.message)
    });
  }

  /** Asks the service what would go before asking the administrator whether it should. */
  cleanUp() {
    this.begin();
    const hours = Number(this.olderThanHours);
    if (!Number.isFinite(hours) || hours < 0) { this.error.set('Вкажіть кількість годин: 0 або більше.'); return; }
    const olderThanMinutes = Math.round(hours * 60);
    const q = `query($scope: ImageScope!, $unused: Boolean, $olderThanMinutes: Int, $limit: Int!) {
      images(scope: $scope, unused: $unused, olderThanMinutes: $olderThanMinutes, limit: $limit) { pageInfo { total } }
    }`;
    this.gql.request(q, { scope: 'ALL', unused: true, olderThanMinutes, limit: 1 }).subscribe({
      next: async (d: any) => {
        const count = d.images.pageInfo.total;
        if (!count) { this.notice.set('Таких зображень немає — видаляти нічого.'); return; }
        if (await this.confirm.ask({
          title: 'Невикористані зображення', question: 'Видалити всі зображення, які ніде не використовуються?',
          subject: imagesUk(count)
        })) this.deleteUnused(olderThanMinutes);
      },
      error: (e) => this.error.set(e.message)
    });
  }

  private deleteUnused(olderThanMinutes: number) {
    const q = `mutation($olderThanMinutes: Int) {
      deleteUnusedImages(olderThanMinutes: $olderThanMinutes) { isSuccess errorStatus deletedImages freedBytes }
    }`;
    this.gql.request(q, { olderThanMinutes }).subscribe({
      next: (d: any) => {
        const res = d.deleteUnusedImages;
        if (!res.isSuccess) { this.error.set(mutationError(res.errorStatus, 'Помилка видалення')); return; }
        this.notice.set(`Видалено ${imagesUk(res.deletedImages)}, звільнено ${(res.freedBytes / 1_000_000).toFixed(1).replace('.', ',')} МБ.`);
        this.load();
      },
      error: (e) => this.error.set(e.message)
    });
  }

  private begin() { this.error.set(''); this.notice.set(''); }
}
