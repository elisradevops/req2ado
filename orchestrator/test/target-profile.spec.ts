import {
  BusinessImpactChoiceError,
  buildTargetProfile,
  chooseBusinessImpactField,
  loadTargetProfile,
  storedBusinessImpactField,
  type TargetProfile,
} from '../src/modules/pipeline/target-profile';

const TYPES = { Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' };
const JUSTIFICATION = 'Microsoft.VSTS.CMMI.Justification';
const IMPACT = 'Microsoft.VSTS.CMMI.ImpactAssessmentHtml';

const field = (referenceName: string, extra: Partial<{ name: string; alwaysRequired: boolean; hasDefault: boolean; allowedValues: string[] }> = {}) => ({
  referenceName,
  allowedValues: extra.allowedValues ?? [],
  alwaysRequired: extra.alwaysRequired ?? false,
  ...(extra.name ? { name: extra.name } : {}),
  ...(extra.hasDefault ? { hasDefault: true } : {}),
});
const type = (referenceName: string, t: string, readOnly = false) => ({ referenceName, name: referenceName.split('.').pop()!, type: t, readOnly });

function profileWith(requirementFields: ReturnType<typeof field>[], types: ReturnType<typeof type>[] = []): TargetProfile {
  return buildTargetProfile('P', TYPES, { Epic: [], Feature: [], Requirement: requirementFields }, types, new Date('2026-12-15T00:00:00Z'));
}

describe('buildTargetProfile', () => {
  it('offers the stock Justification field the production Requirement type carries (owner, 2026-12-15)', () => {
    const profile = profileWith([field('System.Title'), field(JUSTIFICATION, { name: 'Justification' })], [type(JUSTIFICATION, 'html')]);
    expect(profile.businessImpact.options).toEqual([{ referenceName: JUSTIFICATION, name: 'Justification', framing: 'justification' }]);
    expect(profile.businessImpact.chosen).toBeNull();
    expect(profile.fields.Requirement.find((f) => f.referenceName === JUSTIFICATION)?.type).toBe('html');
  });

  it('offers both fields, in candidate order, when the type has both', () => {
    const profile = profileWith([field(IMPACT, { name: 'Impact Assessment' }), field(JUSTIFICATION, { name: 'Justification' })]);
    expect(profile.businessImpact.options.map((o) => o.framing)).toEqual(['justification', 'impact_assessment']);
  });

  it('refuses a field that cannot take the text: a short string or a read-only field', () => {
    expect(profileWith([field(JUSTIFICATION)], [type(JUSTIFICATION, 'string')]).businessImpact.options).toEqual([]);
    expect(profileWith([field(JUSTIFICATION)], [type(JUSTIFICATION, 'html', true)]).businessImpact.options).toEqual([]);
  });

  it('accepts a field whose type the collection did not report (both candidates are rich text in every stock process)', () => {
    const profile = profileWith([field(JUSTIFICATION)]);
    expect(profile.businessImpact.options).toHaveLength(1);
    expect(profile.fields.Requirement[0].type).toBeNull();
  });

  it('lists the always-required fields req2ado does not fill and that have no default', () => {
    const profile = profileWith([
      field('Custom.SafetyClass', { name: 'Safety Class', alwaysRequired: true }),
      field('Microsoft.VSTS.CMMI.Committed', { alwaysRequired: true, hasDefault: true }),
      field('System.Title', { alwaysRequired: true }),
      field('Microsoft.VSTS.CMMI.RequirementType', { alwaysRequired: true }),
    ]);
    expect(profile.requiredGaps).toEqual([{ category: 'Requirement', type: 'Requirement', referenceName: 'Custom.SafetyClass', name: 'Safety Class' }]);
  });
});

describe('chooseBusinessImpactField', () => {
  const one = profileWith([field(JUSTIFICATION, { name: 'Justification' })]);
  const both = profileWith([field(JUSTIFICATION, { name: 'Justification' }), field(IMPACT, { name: 'Impact Assessment' })]);
  const none = profileWith([field('System.Title')]);

  it('takes the only option without asking', () => {
    expect(chooseBusinessImpactField(one, undefined)?.referenceName).toBe(JUSTIFICATION);
  });

  it('asks when there are two (owner decision: the wizard asks)', () => {
    expect(() => chooseBusinessImpactField(both, undefined)).toThrow(BusinessImpactChoiceError);
    expect(() => chooseBusinessImpactField(both, '  ')).toThrow('Justification or Impact Assessment');
    expect(chooseBusinessImpactField(both, IMPACT)?.framing).toBe('impact_assessment');
  });

  it('refuses a field the project does not offer', () => {
    expect(() => chooseBusinessImpactField(one, IMPACT)).toThrow(BusinessImpactChoiceError);
    expect(() => chooseBusinessImpactField(none, JUSTIFICATION)).toThrow(BusinessImpactChoiceError);
  });

  it('is no field when the project has none', () => {
    expect(chooseBusinessImpactField(none, undefined)).toBeNull();
  });
});

describe('storedBusinessImpactField', () => {
  it('reads a stored choice and ignores anything malformed', () => {
    const chosen = { referenceName: JUSTIFICATION, name: 'Justification', framing: 'justification' };
    expect(storedBusinessImpactField({ businessImpact: { chosen } })).toEqual(chosen);
    expect(storedBusinessImpactField(null)).toBeNull();
    expect(storedBusinessImpactField({ businessImpact: { chosen: { ...chosen, framing: 'rationale' } } })).toBeNull();
    expect(storedBusinessImpactField({ businessImpact: {} })).toBeNull();
  });
});

describe('loadTargetProfile', () => {
  it('reads each distinct real type once and the data types once', async () => {
    const source = {
      discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'User Story' }),
      discoverFieldsDetailed: jest.fn().mockImplementation(async (t: string) => (t === 'User Story' ? [field(IMPACT)] : [])),
      discoverFieldTypes: jest.fn().mockResolvedValue([type(IMPACT, 'html')]),
    };
    const profile = await loadTargetProfile(source, 'P', { orgUrl: 'u', pat: 'p' });
    expect(source.discoverFieldsDetailed.mock.calls.map((c) => c[0]).sort()).toEqual(['Epic', 'Feature', 'User Story']);
    expect(source.discoverFieldTypes).toHaveBeenCalledTimes(1);
    expect(profile.types.Requirement).toBe('User Story');
    expect(profile.businessImpact.options[0].framing).toBe('impact_assessment');
  });

  it('still builds a profile when the data types cannot be read', async () => {
    const source = {
      discoverWorkItemTypeCategories: jest.fn().mockResolvedValue(TYPES),
      discoverFieldsDetailed: jest.fn().mockResolvedValue([field(JUSTIFICATION)]),
      discoverFieldTypes: jest.fn().mockRejectedValue(new Error('403')),
    };
    const profile = await loadTargetProfile(source, 'P');
    expect(profile.businessImpact.options).toHaveLength(1);
  });

  it('fails when the types themselves cannot be read (the caller decides what that means)', async () => {
    const source = {
      discoverWorkItemTypeCategories: jest.fn().mockRejectedValue(new Error('down')),
      discoverFieldsDetailed: jest.fn(),
      discoverFieldTypes: jest.fn().mockResolvedValue([]),
    };
    await expect(loadTargetProfile(source, 'P')).rejects.toThrow('down');
  });
});
