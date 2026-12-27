import { Pipe, PipeTransform } from '@angular/core';
import { countUk } from './wording';

/** `{{ rows.length | count: 'запис' : 'записи' : 'записів' }}` → «3 записи». */
@Pipe({ name: 'count' })
export class CountPipe implements PipeTransform {
  transform(n: number | null | undefined, one: string, few: string, many: string): string {
    return countUk(n ?? 0, one, few, many);
  }
}
