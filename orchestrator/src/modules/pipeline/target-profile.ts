import {
  BUSINESS_IMPACT_FIELD_CANDIDATES,
  BUSINESS_IMPACT_FIELD_TYPES,
  type ImpactFraming,
} from '../../config/business-impact-fields';
import { DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES } from '../../config/customer-id-fields';
import { DEFAULT_DISCIPLINE_FIELD_CANDIDATES } from '../../config/discipline-fields';
import { DEFAULT_REQUIREMENT_TYPE_FIELD_CANDIDATES } from '../../config/requirement-type-fields';
import { DEFAULT_SE_COVERAGE_REF_FIELD_CANDIDATES } from '../../config/se-coverage-ref-fields';
import type { AdoFieldDescriptor, AdoFieldType, AdoRequestCredential } from './mcp.client';

/**
 * What the target project offers, read before any work on the document (owner decision 2026-12-15): the real work item type behind each of
 * req2ado's Epic / Feature / Requirement, every field of each with its data type, the fields the business impact may go to, and the
 * always-required fields req2ado does not fill. Taken when New job picks the project, and again at Start, where it is stored on the Job
 * (Job.targetProfile) with the reviewer's choice of business-impact field. Write reads the choice from there and checks the field is still
 * on the type before writing to it.
 */
export type Category = 'Epic' | 'Feature' | 'Requirement';
const CATEGORIES: readonly Category[] = ['Epic', 'Feature', 'Requirement'];

export interface ProfileField {
  referenceName: string;
  name: string;
  // ADO's data type; null when the collection list did not report this field.
  type: string | null;
  readOnly: boolean;
  alwaysRequired: boolean;
  hasDefault: boolean;
  allowedValues: string[];
}

export interface BusinessImpactOption {
  referenceName: string;
  name: string;
  framing: ImpactFraming;
}

export interface RequiredGap {
  category: Category;
  type: string;
  referenceName: string;
  name: string;
}

export interface TargetProfile {
  version: 1;
  project: string;
  takenAt: string;
  types: Record<Category, string>;
  fields: Record<string, ProfileField[]>;
  // Where the business impact may go on the Requirement type, in candidate order; `chosen` is set at Start.
  businessImpact: { options: BusinessImpactOption[]; chosen: BusinessImpactOption | null };
  requiredGaps: RequiredGap[];
}

// Fields req2ado fills (or ADO fills itself) on every item: never a gap.
const FILLED_BY_REQ2ADO = new Set([
  ...DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES,
  ...DEFAULT_REQUIREMENT_TYPE_FIELD_CANDIDATES,
  ...DEFAULT_DISCIPLINE_FIELD_CANDIDATES,
  ...DEFAULT_SE_COVERAGE_REF_FIELD_CANDIDATES,
  ...BUSINESS_IMPACT_FIELD_CANDIDATES.map((c) => c.referenceName),
]);

function profileField(field: AdoFieldDescriptor, typeOf: Map<string, AdoFieldType>): ProfileField {
  const known = typeOf.get(field.referenceName);
  return {
    referenceName: field.referenceName,
    name: field.name ?? known?.name ?? field.referenceName,
    type: known?.type ?? null,
    readOnly: known?.readOnly ?? false,
    alwaysRequired: field.alwaysRequired,
    hasDefault: field.hasDefault === true,
    allowedValues: field.allowedValues ?? [],
  };
}

export function businessImpactOptions(requirementFields: ProfileField[]): BusinessImpactOption[] {
  const options: BusinessImpactOption[] = [];
  for (const candidate of BUSINESS_IMPACT_FIELD_CANDIDATES) {
    const field = requirementFields.find((f) => f.referenceName === candidate.referenceName);
    if (!field || field.readOnly) continue;
    if (field.type !== null && !BUSINESS_IMPACT_FIELD_TYPES.includes(field.type)) continue;
    options.push({ referenceName: field.referenceName, name: field.name, framing: candidate.framing });
  }
  return options;
}

export function requiredGaps(types: Record<Category, string>, fields: Record<string, ProfileField[]>): RequiredGap[] {
  const gaps: RequiredGap[] = [];
  for (const category of CATEGORIES) {
    const type = types[category];
    for (const field of fields[type] ?? []) {
      if (!field.alwaysRequired || field.hasDefault || field.readOnly) continue;
      if (field.referenceName.startsWith('System.') || FILLED_BY_REQ2ADO.has(field.referenceName)) continue;
      gaps.push({ category, type, referenceName: field.referenceName, name: field.name });
    }
  }
  return gaps;
}

export function buildTargetProfile(
  project: string,
  types: Record<Category, string>,
  fieldsByType: Record<string, AdoFieldDescriptor[]>,
  fieldTypes: AdoFieldType[],
  now: Date = new Date(),
): TargetProfile {
  const typeOf = new Map(fieldTypes.map((t) => [t.referenceName, t]));
  const fields: Record<string, ProfileField[]> = {};
  for (const [type, list] of Object.entries(fieldsByType)) fields[type] = list.map((f) => profileField(f, typeOf));
  return {
    version: 1,
    project,
    takenAt: now.toISOString(),
    types,
    fields,
    businessImpact: { options: businessImpactOptions(fields[types.Requirement] ?? []), chosen: null },
    requiredGaps: requiredGaps(types, fields),
  };
}

export class BusinessImpactChoiceError extends Error {}

/**
 * The business-impact field for a job, from the profile and the reviewer's choice: none when the project has no option; the only option when
 * there is one (a different choice is refused); with two or more the reviewer must name one of them.
 */
export function chooseBusinessImpactField(profile: TargetProfile, chosen: string | undefined): BusinessImpactOption | null {
  const options = profile.businessImpact.options;
  const named = chosen?.trim() || undefined;
  if (options.length === 0) {
    if (named) throw new BusinessImpactChoiceError(`This project has no field for the business impact; '${named}' cannot be used.`);
    return null;
  }
  if (!named) {
    if (options.length === 1) return options[0];
    throw new BusinessImpactChoiceError(
      `Choose where the business impact goes: ${options.map((o) => o.name).join(' or ')}.`,
    );
  }
  const match = options.find((o) => o.referenceName === named);
  if (!match) throw new BusinessImpactChoiceError(`'${named}' is not a field this project's Requirement type offers for the business impact.`);
  return match;
}

/** The profile's stored choice, read defensively from a Job row's JSON (a malformed or older value is no choice). */
export function storedBusinessImpactField(targetProfile: unknown): BusinessImpactOption | null {
  const chosen = (targetProfile as { businessImpact?: { chosen?: unknown } } | null)?.businessImpact?.chosen as
    | Partial<BusinessImpactOption>
    | null
    | undefined;
  if (!chosen || typeof chosen.referenceName !== 'string' || typeof chosen.name !== 'string') return null;
  if (chosen.framing !== 'justification' && chosen.framing !== 'impact_assessment') return null;
  return { referenceName: chosen.referenceName, name: chosen.name, framing: chosen.framing };
}

export interface TargetProfileSource {
  discoverWorkItemTypeCategories(project?: string, credential?: AdoRequestCredential): Promise<Record<Category, string>>;
  discoverFieldsDetailed(workItemType: string, project?: string, credential?: AdoRequestCredential): Promise<AdoFieldDescriptor[]>;
  discoverFieldTypes(project?: string, credential?: AdoRequestCredential): Promise<AdoFieldType[]>;
}

/** Reads the profile from ADO: the categories, each distinct real type's fields, and the collection's data types (about five calls). */
export async function loadTargetProfile(
  source: TargetProfileSource,
  project: string,
  credential?: AdoRequestCredential,
): Promise<TargetProfile> {
  const [types, fieldTypes] = await Promise.all([
    source.discoverWorkItemTypeCategories(project, credential),
    // The data types only sharpen the profile: without them every field's type is null, which is never treated as a refusal.
    source.discoverFieldTypes(project, credential).catch(() => [] as AdoFieldType[]),
  ]);
  const distinct = [...new Set(CATEGORIES.map((c) => types[c]))];
  const lists = await Promise.all(distinct.map((type) => source.discoverFieldsDetailed(type, project, credential)));
  const fieldsByType = Object.fromEntries(distinct.map((type, i) => [type, lists[i]]));
  return buildTargetProfile(project, types, fieldsByType, fieldTypes);
}
