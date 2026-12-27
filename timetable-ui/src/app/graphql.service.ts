import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Observable, catchError, map, throwError } from 'rxjs';

/**
 * A document's variables, collected while the document is being assembled.
 *
 * Most queries in this app are fixed text with a fixed set of variables, and say so inline —
 * `` `query($facultyId: ID, $limit: Int!) { … }` ``. A handful are not: which filters apply, or how
 * many aliased sub-queries there are, is decided in the browser. «Академічні групи» filters by
 * специальність, by факультет, by both or by neither; the student loader asks for one aliased
 * `studentConnection` per group. Those documents are built by concatenation, and the values they
 * filter by would have to be concatenated in with them — which is exactly what this class exists to
 * prevent.
 *
 * `arg` records a value, returns `name: $name` for the document, and keeps the value on the side;
 * `declaration()` returns the operation header naming everything recorded. The value never touches
 * the query text, however the query text is put together.
 *
 * ```ts
 * const v = new GqlVars();
 * const args = [v.arg('limit', 'Int!', 500),
 *               v.optionalArg('facultyId', 'ID', this.facultyId)].filter(Boolean);
 * const q = `${v.declaration()}{ academicGroups { academicGroupConnection(${args.join(', ')}) { … } } }`;
 * this.gql.request(q, v.values);
 * ```
 */
export class GqlVars {
  private readonly declarations: string[] = [];

  /** What to send alongside the document — pass straight to `GraphqlService.request`. */
  readonly values: Record<string, unknown> = {};

  /**
   * Declare `$name` of `type`, bound to `value`, and return the reference `$name`.
   *
   * A name already taken is reused when it carries the same value and given a numbered sibling when
   * it does not — two declarations of one name is a document GraphQL rejects outright, and the
   * callers that assemble a document from parts cannot always know what the other parts declared
   * (`BaseEntity` names its filters after metadata, so one host page's two filters can collide).
   */
  ref(name: string, type: string, value: unknown): string {
    let n = name;
    for (let i = 2; n in this.values && JSON.stringify(this.values[n]) !== JSON.stringify(value); i++) {
      n = name + i;
    }
    if (!(n in this.values)) {
      this.declarations.push(`$${n}: ${type}`);
      this.values[n] = value;
    }
    return `$${n}`;
  }

  /** `name: $name`, ready to drop into an argument list. */
  arg(name: string, type: string, value: unknown): string {
    return `${name}: ${this.ref(name, type, value)}`;
  }

  /**
   * The same, or `''` when there is nothing to filter by — so an unused filter is *absent* from the
   * document rather than present and null, which is the shape the server has always been sent.
   */
  optionalArg(name: string, type: string, value: unknown): string {
    const empty = value === null || value === undefined || value === ''
      || (Array.isArray(value) && value.length === 0);
    return empty ? '' : this.arg(name, type, value);
  }

  /** `query($a: ID!, $b: Int!) `, or `''` when nothing was recorded. */
  declaration(operation: 'query' | 'mutation' = 'query'): string {
    return this.declarations.length ? `${operation}(${this.declarations.join(', ')}) ` : '';
  }
}

/**
 * A refusal or a crash, in the reader's language. The service writes both in English — «You must be
 * signed in to do this.», «INTERNAL_ERROR for 4f1c…» — and marks the first with a code. Anything else
 * is a malformed query, which only a developer ever sees, so it is passed on as it came.
 */
function readable(e: { message: string; extensions?: { code?: string } }): string {
  if (e.extensions?.code === 'FORBIDDEN') return 'Для цієї дії бракує прав доступу.';
  if (e.extensions?.code === 'UNAUTHENTICATED') return 'Сеанс завершився — увійдіть знову.';
  const crash = /^INTERNAL_ERROR for (\S+)/.exec(e.message);
  return crash ? `На сервері сталася помилка (${crash[1]}). Спробуйте ще раз трохи згодом.` : e.message;
}

function connectionError(status: number): string {
  if (status === 0) return 'Немає зв’язку із сервером. Перевірте інтернет і спробуйте ще раз.';
  if (status === 401) return 'Сеанс завершився — увійдіть знову.';
  return `Сервер зараз не відповідає (код ${status}). Спробуйте ще раз за хвилину.`;
}

/** Minimal GraphQL-over-HTTP client. */
@Injectable({ providedIn: 'root' })
export class GraphqlService {
  private http = inject(HttpClient);

  request<T = any>(query: string, variables: Record<string, any> = {}): Observable<T> {
    return this.http
      .post<{ data: T; errors?: { message: string; extensions?: { code?: string } }[] }>('/graphql', { query, variables })
      .pipe(
        map((res) => {
          if (res.errors?.length) {
            throw new Error([...new Set(res.errors.map(readable))].join(' '));
          }
          return res.data;
        }),
        // Every page prints `e.message`, and Angular's own is «Http failure response for /graphql:
        // 0 Unknown Error» — English, and no help in deciding whether to wait or to call somebody.
        catchError((e) => throwError(() => (e instanceof HttpErrorResponse ? new Error(connectionError(e.status)) : e)))
      );
  }
}
