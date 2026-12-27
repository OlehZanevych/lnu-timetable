import { Component, Input, OnChanges, OnInit, computed, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { RouterLink } from '@angular/router';
import { GraphqlService } from './graphql.service';
import { AuthService } from './auth.service';
import { AccessLevel, allows, maxLevel } from './access-level';
import { HOUR_TYPE_OPTIONS } from './entities';
import { compareUk } from './sort';
import { CourseTagRef, courseLabel } from './course-label';
import { mutationError } from './wording';
import { ConfirmService } from './confirm-dialog';

interface GroupRef {
  id: string;
  name: string;
}

interface RawItem {
  id: string;
  academicGroups: GroupRef[];
  combinedWorkingCurriculumItems: { id: string }[];
  curriculumItemHours: {
    id: string;
    hourType: string;
    hours: number;
    curriculumItem: {
      id: string;
      semester: number;
      degreeProgram: { id: string; name: string };
      course: { id: string; name: string; semester?: number | null; tags?: CourseTagRef[] | null };
    };
  };
}

interface CandidateItem {
  id: string;
  degreeProgram: { id: string; name: string };
  academicGroups: GroupRef[];
}

/** A proposed merge: 2+ not-yet-combined items sharing course + semester + hour type + hours. */
interface MergeProposal {
  key: string;
  course: { id: string; name: string; semester?: number | null; tags?: CourseTagRef[] | null };
  semester: number;
  hourType: string;
  hours: number;
  items: CandidateItem[];
  /** Which item ids are currently checked for merging; all start pre-selected. */
  selected: Set<string>;
}

interface CombinedItemMember {
  id: string;
  academicGroups: GroupRef[];
  curriculumItemHours: {
    hourType: string;
    hours: number;
    curriculumItem: {
      semester: number;
      degreeProgram: { id: string; name: string };
      course: { id: string; name: string; semester?: number | null; tags?: CourseTagRef[] | null };
    };
  };
}

interface CombinedItem {
  id: string;
  workingCurriculumItems: CombinedItemMember[];
}

/**
 * Lets a department combine several working curriculum items that relate to the same course,
 * semester, and hour type (typically the same discipline taught to groups from different
 * degreePrograms) into one combined_working_curriculum_item, so a lecturer who teaches them all
 * simultaneously (e.g. one shared lecture) can be assigned once via lecturer_workloads.
 */
@Component({
  selector: 'app-combined-working-curriculum-item-list',
  templateUrl: './combined-working-curriculum-item-list.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [RouterLink]
})
export class CombinedWorkingCurriculumItemList implements OnInit, OnChanges {
  private gql = inject(GraphqlService);
  private confirm = inject(ConfirmService);
  private auth = inject(AuthService);

  @Input() departmentId!: string;

  readonly HOUR_TYPE_OPTIONS = HOUR_TYPE_OPTIONS;

  private rawItems = signal<RawItem[]>([]);
  /** Existing combined items with at least one member belonging to this department — filtered
   *  server-side (see loadCombined) via the departmentIds relation filter on
   *  combinedWorkingCurriculumItemConnection. */
  existingCombined = signal<CombinedItem[]>([]);
  error = signal('');
  actionError = signal('');

  /** Proposed merge groups, built from the department's not-yet-combined working curriculum items. */
  proposals = computed(() => this.buildProposals(this.rawItems()));

  // ── Access ───────────────────────────────────────────────────────────────

  /**
   * This account's level on the кафедра whose позиції are being combined here.
   *
   * Both proposals and existing об'єднання are read through this one кафедра, and an об'єднання is
   * only ever made of its own позиції — so the grant on the кафедра is the grant that authorises
   * both mutations, and one question answers the whole page.
   */
  private departmentLevel = signal<AccessLevel | null>(null);

  /** The level in force: the кафедра's own, or a stronger university-wide grant. */
  private effectiveLevel = computed(() => maxLevel(this.auth.globalLevel(), this.departmentLevel()));

  /** Об'єднання creates a combined_working_curriculum_item, so it needs «Редагування». */
  canCombine = computed(() => allows(this.effectiveLevel(), 'EDIT'));

  /** Taking an об'єднання apart deletes that row, and deletions need «Повний доступ». */
  canDelete = computed(() => allows(this.effectiveLevel(), 'FULL'));

  private loadPermissions() {
    // Answering with the previous кафедра's level while the new answer is in flight would offer its
    // controls over somebody else's позиції for a moment, so the old one is dropped first.
    this.departmentLevel.set(null);
    if (!this.departmentId) return;
    this.auth.accessLevel('DEPARTMENT', this.departmentId)
      .subscribe((level) => this.departmentLevel.set(level));
  }

  private initialized = false;

  ngOnInit() {
    this.initialized = true;
    if (this.departmentId) this.loadAll();
  }

  ngOnChanges() {
    if (this.initialized && this.departmentId) this.loadAll();
  }

  private loadAll() {
    this.loadItems();
    this.loadCombined();
    this.loadPermissions();
  }

  private loadItems() {
    if (!this.departmentId) return;
    const q = `query($departmentId: ID, $limit: Int!, $offset: Int!) { workingCurriculumItems { workingCurriculumItemConnection(limit: $limit, offset: $offset, departmentId: $departmentId) { nodes {
      id
      academicGroups { id name }
      combinedWorkingCurriculumItems { id }
      curriculumItemHours {
        id hourType hours
        curriculumItem {
          id semester
          degreeProgram { id name }
          course { id name semester tags { tag } }
        }
      }
    } } } }`;
    this.gql.request(q, { departmentId: this.departmentId, limit: 1000, offset: 0 }).subscribe({
      next: (d: any) => this.rawItems.set(d.workingCurriculumItems.workingCurriculumItemConnection.nodes),
      error: (e) => this.error.set(e.message)
    });
  }

  private loadCombined() {
    if (!this.departmentId) return;
    const q = `query($departmentIds: [ID!], $limit: Int!, $offset: Int!) { combinedWorkingCurriculumItems { combinedWorkingCurriculumItemConnection(limit: $limit, offset: $offset, departmentIds: $departmentIds) { nodes {
      id
      workingCurriculumItems {
        id
        academicGroups { id name }
        curriculumItemHours {
          hourType hours
          curriculumItem { semester degreeProgram { id name } course { id name semester tags { tag } } }
        }
      }
    } } } }`;
    this.gql.request(q, { departmentIds: [this.departmentId], limit: 1000, offset: 0 }).subscribe({
      next: (d: any) => this.existingCombined.set(d.combinedWorkingCurriculumItems.combinedWorkingCurriculumItemConnection.nodes),
      error: (e) => this.error.set(e.message)
    });
  }

  private buildProposals(items: RawItem[]): MergeProposal[] {
    const byKey = new Map<string, MergeProposal>();
    for (const it of items) {
      if ((it.combinedWorkingCurriculumItems ?? []).length > 0) continue; // already part of a combined item
      const cih = it.curriculumItemHours;
      const ci = cih.curriculumItem;
      const key = `${ci.course.id}__${ci.semester}__${cih.hourType}__${cih.hours}`;
      let group = byKey.get(key);
      if (!group) {
        group = { key, course: ci.course, semester: ci.semester, hourType: cih.hourType, hours: cih.hours, items: [], selected: new Set() };
        byKey.set(key, group);
      }
      group.items.push({ id: it.id, degreeProgram: ci.degreeProgram, academicGroups: it.academicGroups });
      group.selected.add(it.id);
    }

    const groups = Array.from(byKey.values()).filter((g) => g.items.length >= 2);
    groups.sort((a, b) => a.semester - b.semester || compareUk(a.course.name, b.course.name));
    return groups;
  }

  hourTypeLabel(v: string): string {
    return this.HOUR_TYPE_OPTIONS.find((o) => o.value === v)?.label ?? v;
  }

  academicGroupNames(refs: GroupRef[]): string {
    return (refs ?? []).map((g) => g.name).join(', ') || '—';
  }

  isChecked(group: MergeProposal, itemId: string): boolean {
    return group.selected.has(itemId);
  }

  toggle(group: MergeProposal, itemId: string) {
    if (group.selected.has(itemId)) group.selected.delete(itemId);
    else group.selected.add(itemId);
  }

  canMerge(group: MergeProposal): boolean {
    return group.selected.size >= 2;
  }

  merge(group: MergeProposal) {
    this.actionError.set('');
    const input = { workingCurriculumItemIds: Array.from(group.selected) };
    const q = `mutation($input: CombinedWorkingCurriculumItemInputPayload!) { combinedWorkingCurriculumItems { createCombinedWorkingCurriculumItem(combinedWorkingCurriculumItem: $input) { isSuccess errorStatus } } }`;
    this.gql.request(q, { input }).subscribe({
      next: (d: any) => {
        const res = d.combinedWorkingCurriculumItems.createCombinedWorkingCurriculumItem;
        if (res.isSuccess) this.loadAll();
        else this.actionError.set(mutationError(res.errorStatus, 'Помилка операції'));
      },
      error: (e) => this.actionError.set(e.message)
    });
  }

  async remove(c: CombinedItem) {
    if (!await this.confirm.ask({
      title: 'Видалення об’єднання', question: 'Розділити об’єднані позиції?',
      subject: [...new Set(c.workingCurriculumItems.map((m) => this.memberCourseName(m)))].join('; '),
      warning: 'Навантаження, створене для об’єднаної позиції, і його заняття в розкладі буде видалено. Самі позиції залишаться.'
    })) return;
    this.actionError.set('');
    const q = `mutation($id: ID!) { combinedWorkingCurriculumItems { deleteCombinedWorkingCurriculumItem(id: $id) { isSuccess errorStatus } } }`;
    this.gql.request(q, { id: c.id }).subscribe({
      next: (d: any) => {
        const res = d.combinedWorkingCurriculumItems.deleteCombinedWorkingCurriculumItem;
        if (res.isSuccess) this.loadAll();
        else this.actionError.set(mutationError(res.errorStatus, 'Помилка видалення'));
      },
      error: (e) => this.actionError.set(e.message)
    });
  }

  memberDegreeProgramName(m: CombinedItemMember): string {
    return m.curriculumItemHours.curriculumItem.degreeProgram.name;
  }

  /** Exposed for the template — the shared rule, see `course-label.ts`. */
  courseLabel = courseLabel;

  memberCourseName(m: CombinedItemMember): string {
    const c = m.curriculumItemHours.curriculumItem.course;
    return courseLabel(c.name, c.tags, c.semester);
  }

  memberSemester(m: CombinedItemMember): number {
    return m.curriculumItemHours.curriculumItem.semester;
  }
}
