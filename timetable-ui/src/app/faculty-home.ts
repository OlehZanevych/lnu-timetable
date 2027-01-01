import { Component, computed, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { GraphqlService } from './graphql.service';
import { SearchSelect, Option } from './search-select';
import { AuthService } from './auth.service';
import { AccessLevel, allows, maxLevel } from './access-level';
import { mutationError } from './wording';
import { Avatar } from './avatar';
import { ImageRef } from './images';
import { FormFields, formInput } from './form-input';

interface Faculty {
  id: string;
  name: string;
  abbreviation: string;
  building?: { id?: string; address?: string };
  phone: string;
  email: string;
  website: string;
  profileImage?: ImageRef | null;
}

const FIELDS: FormFields = { required: { name: 'Назва' }, optional: ['abbreviation', 'email', 'phone', 'website', 'buildingId'] };

@Component({
  selector: 'app-faculty-home',
  templateUrl: './faculty-home.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [RouterLink, FormsModule, SearchSelect, Avatar]
})
export class FacultyHome {
  private gql = inject(GraphqlService);
  private auth = inject(AuthService);
  private faculties = signal<Faculty[]>([]);
  error = signal('');

  /** This account's level on each факультет it can reach; absent means none. */
  private levels = signal<ReadonlyMap<string, AccessLevel>>(new Map());

  /**
   * A факультет hangs off a корпус, so creating one needs EDIT over some корпус — in practice a
   * university-wide grant, since корпуси are only reachable that way. The same question the service
   * asks of `createFaculty`, asked before the form is offered rather than after it is filled in.
   */
  canCreate(): boolean {
    return this.auth.canCreateType('FACULTY');
  }

  canEdit(f: Faculty): boolean {
    return allows(maxLevel(this.auth.globalLevel(), this.levels().get(String(f.id))), 'EDIT');
  }

  private loadPermissions(ids: string[]) {
    if (this.auth.globalLevel() === 'MANAGE' || !ids.length) return;
    this.auth.accessLevels('FACULTY', ids).subscribe((levels) => this.levels.set(levels));
  }

  /** What the search box holds. A signal, because `visibleFaculties` is a computed over it. */
  filter = signal('');

  /**
   * The list after the search box.
   *
   * Client-side, and deliberately so: `facultyConnection` is fetched once with `limit: 100` and a
   * university has a few dozen faculties, so every candidate is already in hand — a server round
   * trip per keystroke would be slower than the filter it replaces, and `facultyConnection` has no
   * name filter to send anyway.
   *
   * Matches the abbreviation as well as the name, because the abbreviation is what the tiles show
   * and what people usually type: «ФЕІ» finds «Факультет електроніки та комп'ютерних технологій».
   * Case-folded with the Ukrainian locale so «фЕі» finds it too.
   */
  visibleFaculties = computed(() => {
    const q = this.filter().trim().toLocaleLowerCase('uk');
    if (!q) return this.faculties();
    return this.faculties().filter((f) =>
      (f.name ?? '').toLocaleLowerCase('uk').includes(q)
      || (f.abbreviation ?? '').toLocaleLowerCase('uk').includes(q));
  });

  /** Whether the search box, rather than an empty database, is why nothing is listed. */
  filteredToNothing = computed(() =>
    this.faculties().length > 0 && this.visibleFaculties().length === 0);

  totalFaculties = computed(() => this.faculties().length);

  // Create form
  showForm = signal(false);
  formError = signal('');
  buildingOptions = signal<Option[]>([]);
  form: Record<string, any> = {};

  // Edit form
  editingFaculty = signal<Faculty | null>(null);
  editError = signal('');
  editForm: Record<string, any> = {};

  constructor() {
    this.loadFaculties();
    this.loadBuildings();
  }

  private loadFaculties() {
    const q = `query($limit: Int!, $size: Int) { faculties { facultyConnection(limit: $limit) { nodes {
      id name abbreviation building { id address } phone email website profileImage { id url(size: $size) }
    } } } }`;
    this.gql.request(q, { limit: 100, size: 192 }).subscribe({
      next: (d: any) => {
        const list = d.faculties.facultyConnection.nodes;
        this.faculties.set(list);
        this.loadPermissions(list.map((f: Faculty) => String(f.id)));
      },
      error: (e) => this.error.set(e.message)
    });
  }

  private loadBuildings() {
    const q = `query($limit: Int!) { buildings { buildingConnection(limit: $limit) { nodes { id name } } } }`;
    this.gql.request(q, { limit: 100 }).subscribe({
      next: (d: any) => {
        const opts: Option[] = d.buildings.buildingConnection.nodes.map((b: any) => ({ id: b.id, label: b.name }));
        this.buildingOptions.set(opts);
      },
      error: () => {}
    });
  }

  // ── Create ────────────────────────────────────────────────────────────────

  openCreate() {
    this.form = {};
    this.formError.set('');
    this.showForm.set(true);
  }

  reset() {
    this.showForm.set(false);
    this.form = {};
    this.formError.set('');
  }

  save() {
    const { input, problem } = formInput(this.form, FIELDS, false);
    if (problem) { this.formError.set(problem); return; }
    const q = `mutation($input: FacultyInputPayload!) { faculties { createFaculty(faculty: $input) { isSuccess errorStatus } } }`;
    this.gql.request(q, { input }).subscribe({
      next: (d: any) => {
        const res = d.faculties.createFaculty;
        if (res.isSuccess) { this.reset(); this.loadFaculties(); }
        else this.formError.set(mutationError(res.errorStatus, 'Помилка операції'));
      },
      error: (e) => this.formError.set(e.message)
    });
  }

  // ── Edit ─────────────────────────────────────────────────────────────────

  openEdit(f: Faculty) {
    this.editForm = {
      name:         f.name           ?? '',
      abbreviation: f.abbreviation   ?? '',
      email:        f.email          ?? '',
      phone:        f.phone          ?? '',
      website:      f.website        ?? '',
      buildingId:   f.building?.id   ?? '',
    };
    this.editError.set('');
    this.editingFaculty.set(f);
  }

  closeEdit() {
    this.editingFaculty.set(null);
    this.editError.set('');
  }

  saveEdit() {
    const f = this.editingFaculty();
    if (!f) return;
    const { input, problem } = formInput(this.editForm, FIELDS, true);
    if (problem) { this.editError.set(problem); return; }
    const q = `mutation($id: ID!, $input: FacultyInputPayload!) { faculties { updateFaculty(id: $id, faculty: $input) { isSuccess errorStatus } } }`;
    this.gql.request(q, { id: f.id, input }).subscribe({
      next: (d: any) => {
        const res = d.faculties.updateFaculty;
        if (res.isSuccess) { this.closeEdit(); this.loadFaculties(); }
        else this.editError.set(mutationError(res.errorStatus, 'Помилка операції'));
      },
      error: (e) => this.editError.set(e.message)
    });
  }
}
