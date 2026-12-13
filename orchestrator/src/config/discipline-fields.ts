// Candidate list for the optional Discipline picklist field an ADO process
// template might expose on a Requirement work item -- resolved at runtime
// via ado_discover_fields_detailed alongside RequirementType. Configurable via
// DISCIPLINE_FIELD_CANDIDATES.
export const DEFAULT_DISCIPLINE_FIELD_CANDIDATES = [
  'Microsoft.VSTS.Common.Discipline',
  'Microsoft.VSTS.CMMI.Discipline',
  'System.Discipline',
  'Custom.Discipline',
];
