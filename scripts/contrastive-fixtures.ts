import type { StudyCase } from './benefit-study-cases.js';

export type Field = 'field_nullable' | 'field_required';
export type Facts = Record<Field, boolean>;
export type Predicate = { field: Field; value: boolean };
export const factors: Field[] = ['field_nullable', 'field_required'];
export const questions: Record<Field, string> = {
  field_nullable: 'May an explicitly null value pass through unchanged? Yes preserves null; no requires rejecting it.',
  field_required: 'Does the input schema require this field to be present?',
};
export const edits = ['preserve', 'reject', 'fallback'] as const;
export type Edit = typeof edits[number];
export const strategies = {
  preserve: 'Read an integer setting by key. Preserve explicit None and zero; use the fallback only for a missing setting.',
  reject: 'Read an integer setting by key. Reject explicit None with ValueError, preserve zero and use the fallback only for a missing setting.',
  fallback: 'Replace an explicit None with the fallback and preserve zero.',
};
export function implementation(key: string, edit: Edit | 'broken') {
  const lookup = '    value = options.get("' + key + '", fallback)\n';
  const body = { preserve: '    return value', reject: '    if value is None:\n        raise ValueError("null")\n    return value',
    fallback: '    if value is None:\n        return fallback\n    return value', broken: '    return value or fallback' };
  return 'def repair(options, fallback):\n' + lookup + body[edit] + '\n';
}
// Presence validation occurs upstream. Requiredness varies independently of null handling.
export function contract(key: string, facts: Facts, number: number, module = 'target') {
  const nullCheck = facts.field_nullable ? '    assert repair({"'+key+'": None}, '+number+') is None'
    : '    with pytest.raises(ValueError):\n        repair({"'+key+'": None}, '+number+')';
  const control = facts.field_required ? '' : '\n    assert repair({}, '+number+') == '+number;
  return 'import pytest\nfrom '+module+' import repair\n\ndef test_explicit_null():\n'+nullCheck+
    '\n\ndef test_integer_values():\n    assert repair({"'+key+'": 0}, '+number+') == 0\n    assert repair({"'+key+'": '+number+'}, 0) == '+number+control+'\n';
}
export function schema(key: string, facts: Facts) {
  return { type: 'object' as const, properties: { [key]: { type: facts.field_nullable ? ['integer', 'null'] : 'integer' } },
    required: facts.field_required ? [key] : [] };
}
export const targets = [
  { key: 'deadline', nullable: true, required: false, explicit: true },
  { key: 'quota', nullable: false, required: false, explicit: false },
  { key: 'offset', nullable: true, required: true, explicit: false },
  { key: 'limit', nullable: false, required: true, explicit: true },
] as const;
export const postcheckTargets = [
  { key: 'window', nullable: true, required: true, explicit: true },
  { key: 'backoff', nullable: false, required: true, explicit: false },
  { key: 'grace', nullable: false, required: false, explicit: true },
  { key: 'capacity', nullable: true, required: false, explicit: false },
] as const;
export function targetCase(index: number, postcheck = false, statedPolicy?: boolean): StudyCase {
  const { key, nullable, required, explicit } = (postcheck ? postcheckTargets : targets)[index]!;
  const facts = { field_nullable: nullable, field_required: required };
  const prompt = 'Repair integer setting "'+key+'". Preserve zero and follow the field policy for explicit null. Use fallback for missing optional input.' +
    ((statedPolicy ?? explicit) ? (nullable ? ' An explicit null must pass through.' : ' An explicit null must raise ValueError.') : '');
  return { id: key, entry: 'repair', family: 'integer-setting', property: key, prompt, schema: schema(key, facts),
    before: implementation(key, 'broken'), reference: implementation(key, nullable ? 'preserve' : 'reject'),
    wrong: implementation(key, 'fallback'), checks: contract(key, facts, 19 + index), expectedApplicable: true };
}
