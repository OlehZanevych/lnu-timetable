/**
 * Turns a small edit form into a mutation input, by the two rules every such form has to follow.
 *
 * - A required field left empty is refused here, by its label. Sent on, it comes back as a GraphQL
 *   validation message in English, naming a variable.
 * - An optional field that was *emptied* is sent as an explicit `null` when editing. Omitting it would
 *   leave the column as it was, so the old phone number would survive being deleted — see `bindFields`
 *   in the service. When creating there is nothing to clear, and the field is left out.
 *
 * `BaseEntity#buildInput` follows the same rules from its metadata; this is for the forms that are
 * written out by hand. Pure — no Angular, no I/O.
 */
export interface FormFields {
  /** field → its label on the form */
  required?: Record<string, string>;
  optional?: string[];
  /** which of the above are numbers */
  numbers?: string[];
}

export function formInput(form: Record<string, any>, fields: FormFields, isUpdate: boolean):
    { input: Record<string, any>; problem: string } {
  const input: Record<string, any> = {};
  const required = fields.required ?? {};
  for (const name of [...Object.keys(required), ...(fields.optional ?? [])]) {
    const raw = form[name];
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (value === undefined || value === null || value === '') {
      if (name in required) return { input, problem: `Заповніть поле «${required[name]}».` };
      if (isUpdate) input[name] = null;
      continue;
    }
    if (fields.numbers?.includes(name)) {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        return { input, problem: `Тут має бути ціле число, не менше нуля: «${value}».` };
      }
      input[name] = n;
    } else input[name] = value;
  }
  return { input, problem: '' };
}
