/**
 * The words the pages share: counts in correct Ukrainian, and what a refused save says.
 *
 * Pure — no Angular, no I/O.
 */

/** Ukrainian counts: 1 заняття, 2 заняття, 5 занять. */
export function pluralUk(n: number, one: string, few: string, many: string): string {
  const d = Math.abs(n) % 10;
  const h = Math.abs(n) % 100;
  if (!Number.isInteger(n)) return few; // «2,5 години» — a fraction always takes this form
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
}

/** «5 записів» — the number and its noun together. */
export const countUk = (n: number, one: string, few: string, many: string): string =>
  `${n} ${pluralUk(n, one, few, many)}`;

/** «1 запис», «3 записи», «12 записів» — the line under every list's heading. */
export const recordsUk = (n: number): string => countUk(n, 'запис', 'записи', 'записів');

const STATUS_TEXT: Record<string, string> = {
  DUPLICATED_KEY: 'Такий запис уже існує — змініть назву, номер або код.',
  RELATED_NOT_FOUND: 'Пов’язаного запису вже немає. Оновіть сторінку й виберіть інший.',
  INVALID_VALUE: 'Одне зі значень не підходить: перевірте числа та обов’язкові поля.',
  IN_USE: 'Цей запис використовується в інших місцях, тому видалити його не можна.',
  INTERNAL_SERVER_ERROR: 'На сервері сталася помилка. Спробуйте ще раз трохи згодом.'
};

/**
 * What a mutation's `errorStatus` means to the person who pressed the button.
 *
 * The service answers with a code («ROOM_NOT_FOUND»), and the pages used to print it as it came.
 * A code nobody listed here falls back to `fallback` with the code in brackets: worse to read, but
 * still something that can be quoted to whoever maintains the system.
 */
export function mutationError(status: string | null | undefined, fallback: string): string {
  if (!status) return fallback;
  if (STATUS_TEXT[status]) return STATUS_TEXT[status];
  if (status.endsWith('_NOT_FOUND')) return 'Цього запису вже немає — можливо, його щойно видалили. Оновіть сторінку.';
  return `${fallback} (${status})`;
}
