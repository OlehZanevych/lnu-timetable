import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpEventType } from '@angular/common/http';
import { Observable, catchError, filter, from, map, switchMap, throwError } from 'rxjs';
import { GraphqlService } from './graphql.service';
import { mutationError } from './wording';

/** What a picture can belong to — the service's `ImageEntityType`. */
export type ImageEntityType = 'FACULTY' | 'LECTURER' | 'STUDENT' | 'USER';

/** `profileImage { id url(size: …) }` — the two things showing a picture takes. */
export interface ImageRef { id: string; url: string; }

/** What the service says it stored. */
export interface UploadedImage extends ImageRef { width: number; height: number; sizeBytes: number; }

/** An upload on its way: `percent` is null once the file has arrived and the service is working on it. */
export type UploadProgress = { done: false; percent: number | null } | { done: true; image: UploadedImage };

/** The refusals of `POST /media/images`, in words. */
const UPLOAD_ERRORS: Record<string, string> = {
  NO_FILE: 'Файл порожній — виберіть інший.',
  FILE_TOO_LARGE: 'Файл завеликий. Зменште зображення або збережіть його у форматі JPEG.',
  UNSUPPORTED_FORMAT: 'Не вдалося прочитати цей файл як зображення. Підходять JPEG, PNG, GIF, WebP та SVG.',
  TOO_MANY_PIXELS: 'У зображенні забагато пікселів. Зменште його й спробуйте ще раз.',
  CORRUPTED_IMAGE: 'Файл пошкоджений: відкрити його до кінця не вдалося.',
  TOO_MANY_UNUSED_IMAGES: 'У вас забагато завантажених зображень, які ніде не використовуються. Видаліть зайві в розділі «Мій профіль».',
  BUSY: 'Зараз обробляється забагато зображень. Спробуйте ще раз за хвилину.',
  UNAUTHENTICATED: 'Сеанс завершився — увійдіть знову.'
};

/** The most pixels every browser will draw on one canvas; Safari's is the lowest. */
const CANVAS_PIXELS = 16_000_000;
/** How large an SVG, which has no size of its own, is drawn. */
const SVG_SIDE = 2000;

/**
 * Uploading a picture and putting it on something.
 *
 * Two steps, because they are two things: the file goes to `/media/images` over plain HTTP and comes
 * back as an id, and the id is linked to a факультет, a person or an account in GraphQL, where the
 * permission to do that is checked.
 */
@Injectable({ providedIn: 'root' })
export class ImageService {
  private http = inject(HttpClient);
  private gql = inject(GraphqlService);

  /**
   * Sends the file as it is, and if the service cannot read its format, converts it here and sends
   * that. The browser opens WebP, AVIF, SVG and — on a Mac or an iPhone — HEIC, and the service
   * opens none of them; trying the original first keeps the full resolution and quality whenever it can.
   */
  upload(file: File): Observable<UploadProgress> {
    return this.send(file, file.name).pipe(
      catchError((e) => {
        if (statusOf(e) !== 'UNSUPPORTED_FORMAT') return throwError(() => e);
        return from(convert(file)).pipe(
          catchError(() => throwError(() => e)),
          switchMap((converted) => this.send(converted, file.name))
        );
      }),
      catchError((e) => throwError(() => new Error(uploadError(e))))
    );
  }

  private send(body: Blob, name: string): Observable<UploadProgress> {
    const form = new FormData();
    form.append('file', body, name);
    return this.http.post<UploadedImage>('/media/images', form, { observe: 'events', reportProgress: true }).pipe(
      map((event): UploadProgress | null => {
        if (event.type === HttpEventType.Response) return { done: true, image: event.body! };
        if (event.type !== HttpEventType.UploadProgress) return null;
        const percent = event.total ? Math.round((100 * event.loaded) / event.total) : null;
        return { done: false, percent: percent === 100 ? null : percent };
      }),
      filter((p): p is UploadProgress => p !== null)
    );
  }

  /** Makes an uploaded image *the* picture of something, in place of the one it had. */
  setProfile(imageId: string, entityType: ImageEntityType, entityId: string): Observable<void> {
    const q = `mutation($imageId: ID!, $entityType: ImageEntityType!, $entityId: ID!) {
      linkImage(imageId: $imageId, entityType: $entityType, entityId: $entityId) { isSuccess errorStatus }
    }`;
    return this.gql.request(q, { imageId, entityType, entityId })
      .pipe(map((d: any) => succeed(d.linkImage, 'Не вдалося встановити зображення')));
  }

  /** Takes the picture off; the image itself stays among its uploader's. */
  removeProfile(imageId: string, entityType: ImageEntityType, entityId: string): Observable<void> {
    const q = `mutation($imageId: ID!, $entityType: ImageEntityType!, $entityId: ID!) {
      unlinkImage(imageId: $imageId, entityType: $entityType, entityId: $entityId) { isSuccess errorStatus }
    }`;
    return this.gql.request(q, { imageId, entityType, entityId })
      .pipe(map((d: any) => succeed(d.unlinkImage, 'Не вдалося прибрати зображення')));
  }
}

function succeed(result: { isSuccess: boolean; errorStatus?: string }, fallback: string): void {
  if (!result.isSuccess) throw new Error(mutationError(result.errorStatus, fallback));
}

function statusOf(e: unknown): string | null {
  return e instanceof HttpErrorResponse ? (e.error?.errorStatus ?? null) : null;
}

function uploadError(e: unknown): string {
  const known = UPLOAD_ERRORS[statusOf(e) ?? ''];
  if (known) return known;
  if (!(e instanceof HttpErrorResponse)) return 'Не вдалося завантажити зображення.';
  if (e.status === 0) return 'Немає зв’язку із сервером. Перевірте інтернет і спробуйте ще раз.';
  // A proxy in front of the service has a limit of its own and answers with a page, not with a status.
  if (e.status === 413) return UPLOAD_ERRORS['FILE_TOO_LARGE'];
  return `Не вдалося завантажити зображення (код ${e.status}). Спробуйте ще раз за хвилину.`;
}

/**
 * Redraws a picture the browser can open as one the service can. Through an `<img>` rather than
 * `createImageBitmap`, which refuses SVG — and an SVG inside an `<img>` cannot run anything.
 */
async function convert(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    let width = img.naturalWidth || SVG_SIDE;
    let height = img.naturalHeight || SVG_SIDE;
    const scale = file.type === 'image/svg+xml'
      ? SVG_SIDE / Math.max(width, height)
      : Math.min(1, Math.sqrt(CANVAS_PIXELS / (width * height)));
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')!.drawImage(img, 0, 0, width, height);
    // A photo from a camera has nothing transparent in it and would be enormous as PNG; anything
    // else might have, and the service makes the final choice of format anyway.
    const photo = /hei[cf]|jpe?g/i.test(file.type) || /\.(hei[cf]|jpe?g)$/i.test(file.name);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('canvas'))), photo ? 'image/jpeg' : 'image/png', 0.95));
  } finally {
    URL.revokeObjectURL(url);
  }
}
