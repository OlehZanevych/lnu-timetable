import { Component, Input, OnChanges, OnInit, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { GraphqlService } from './graphql.service';
import { AuthService } from './auth.service';
import { AccessLevel, allows, maxLevel } from './access-level';
import { SearchSelect } from './search-select';
import { DEGREE_OPTIONS, toOptions } from './entities';
import { mutationError } from './wording';
import { FormFields, formInput } from './form-input';
import { CountPipe } from './count-pipe';

interface DegreeProgram {
  id: string;
  code: string;
  name: string;
  degree: string;
  /** How long the programme runs, in semesters — NOT NULL in the database, so always present. */
  durationSemesters: number;
}

const FIELDS: FormFields = { required: { code: 'Код', name: 'Назва', degree: 'Ступінь' } };

@Component({
  selector: 'app-degree-program-list',
  templateUrl: './degree-program-list.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [FormsModule, RouterLink, SearchSelect, CountPipe]
})
export class DegreeProgramList implements OnInit, OnChanges {
  private gql = inject(GraphqlService);
  private auth = inject(AuthService);

  @Input() facultyId!: string;

  readonly degreeOptions = toOptions(DEGREE_OPTIONS);

  degreePrograms = signal<DegreeProgram[]>([]);
  error = signal('');

  canCreate = signal(false);
  /** This user's access level per row; absent means they cannot touch that row at all. */
  accessById = signal<Map<string, AccessLevel>>(new Map());

  showCreateForm = signal(false);
  createError = signal('');
  createForm: Record<string, any> = {};

  editingProg = signal<DegreeProgram | null>(null);
  editError = signal('');
  editForm: Record<string, any> = {};

  ngOnInit() { this.load(); this.loadPermissions(); }
  ngOnChanges() { this.load(); this.loadPermissions(); }

  canEdit(s: DegreeProgram): boolean {
    return allows(maxLevel(this.auth.globalLevel(), this.accessById().get(String(s.id))), 'EDIT');
  }

  private loadPermissions() {
    if (!this.facultyId) return;
    if (this.auth.globalLevel() === 'MANAGE') {
      this.canCreate.set(true);
      return;
    }
    // Creating a child needs EDIT on the parent it is attached to — the same rule the server applies.
    this.auth.accessLevel('FACULTY', this.facultyId)
      .subscribe((level) => this.canCreate.set(allows(maxLevel(this.auth.globalLevel(), level), 'EDIT')));
  }

  load() {
    if (!this.facultyId) return;
    const q = `query($facultyId: ID, $limit: Int!) { degreePrograms { degreeProgramConnection(limit: $limit, facultyId: $facultyId) { nodes { id code name degree durationSemesters } } } }`;
    this.gql.request(q, { facultyId: this.facultyId, limit: 200 }).subscribe({
      next: (d: any) => {
        const nodes = d.degreePrograms.degreeProgramConnection.nodes;
        this.degreePrograms.set(nodes);
        if (this.auth.globalLevel() !== 'MANAGE' && nodes.length) {
          this.auth.accessLevels('DEGREE_PROGRAM', nodes.map((n: DegreeProgram) => String(n.id)))
            .subscribe((levels) => this.accessById.set(levels));
        }
      },
      error: (e) => this.error.set(e.message)
    });
  }

  /**
   * The programme's length in semesters, or null after reporting why it is not usable.
   *
   * The column is NOT NULL and the input payload says so, so an empty box would be refused by the
   * service in English and about a variable, and a zero comes back as `INVALID_VALUE`, which does not
   * name the field. One sentence here is worth more than that round trip.
   */
  private readDuration(form: Record<string, any>, report: { set: (m: string) => void }): number | null {
    const value = Number(form['durationSemesters']);
    if (!Number.isInteger(value) || value <= 0) {
      report.set('«Тривалість навчання»: ціле число семестрів, більше за нуль.');
      return null;
    }
    return value;
  }

  degreeLabel(v: string): string {
    return this.degreeOptions.find((o) => o.id === v)?.label ?? v;
  }

  // ── Create ────────────────────────────────────────────────────────────────

  openCreate() { this.createForm = {}; this.createError.set(''); this.showCreateForm.set(true); }
  closeCreate() { this.showCreateForm.set(false); this.createError.set(''); }

  saveCreate() {
    const { input, problem } = formInput(this.createForm, FIELDS, false);
    if (problem) { this.createError.set(problem); return; }
    input['facultyId'] = this.facultyId;
    const duration = this.readDuration(this.createForm, this.createError);
    if (duration === null) return;
    input['durationSemesters'] = duration;
    const q = `mutation($input: DegreeProgramInputPayload!) { degreePrograms { createDegreeProgram(degreeProgram: $input) { isSuccess errorStatus } } }`;
    this.gql.request(q, { input }).subscribe({
      next: (d: any) => {
        const res = d.degreePrograms.createDegreeProgram;
        if (res.isSuccess) { this.closeCreate(); this.load(); }
        else this.createError.set(mutationError(res.errorStatus, 'Помилка операції'));
      },
      error: (e) => this.createError.set(e.message)
    });
  }

  // ── Edit ─────────────────────────────────────────────────────────────────

  openEdit(prog: DegreeProgram) {
    this.editForm = {
      code: prog.code ?? '',
      name: prog.name ?? '',
      degree: prog.degree ?? '',
      durationSemesters: prog.durationSemesters ?? '',
    };
    this.editError.set('');
    this.editingProg.set(prog);
  }

  closeEdit() { this.editingProg.set(null); this.editError.set(''); }

  saveEdit() {
    const prog = this.editingProg();
    if (!prog) return;
    const { input, problem } = formInput(this.editForm, FIELDS, true);
    if (problem) { this.editError.set(problem); return; }
    input['facultyId'] = this.facultyId;
    const duration = this.readDuration(this.editForm, this.editError);
    if (duration === null) return;
    input['durationSemesters'] = duration;
    const q = `mutation($id: ID!, $input: DegreeProgramInputPayload!) { degreePrograms { updateDegreeProgram(id: $id, degreeProgram: $input) { isSuccess errorStatus } } }`;
    this.gql.request(q, { id: prog.id, input }).subscribe({
      next: (d: any) => {
        const res = d.degreePrograms.updateDegreeProgram;
        if (res.isSuccess) { this.closeEdit(); this.load(); }
        else this.editError.set(mutationError(res.errorStatus, 'Помилка операції'));
      },
      error: (e) => this.editError.set(e.message)
    });
  }
}
