// The Azure DevOps fields a Requirement's business impact may be written to (owner decision 2026-12-15), each with the framing key
// ingestion drafts it for (ingestion/app/leveling/business_impact.py FRAMINGS). From Microsoft's CMMI field references:
// - Justification (Microsoft.VSTS.CMMI.Justification, HTML): "why the change has been proposed and what value it would bring to the product
//   and the customer". Stock CMMI puts it on Change Request; production adds it to Requirement (confirmed by the owner: the stock field, no
//   custom one).
// - Impact Assessment (Microsoft.VSTS.CMMI.ImpactAssessmentHtml, HTML): "the customer impact of not implementing this requirement" (stock
//   CMMI Requirement).
// Which one a project has is read from the project itself (target-profile.ts), never assumed. When both are there the reviewer picks one in
// New job.
export type ImpactFraming = 'justification' | 'impact_assessment';

export interface BusinessImpactFieldCandidate {
  referenceName: string;
  framing: ImpactFraming;
}

export const BUSINESS_IMPACT_FIELD_CANDIDATES: readonly BusinessImpactFieldCandidate[] = [
  { referenceName: 'Microsoft.VSTS.CMMI.Justification', framing: 'justification' },
  { referenceName: 'Microsoft.VSTS.CMMI.ImpactAssessmentHtml', framing: 'impact_assessment' },
];

// The data types that can hold the draft. A field whose type the collection did not report (null) is accepted: both candidates are rich text
// in every stock process, and the per-type list alone carries no type.
export const BUSINESS_IMPACT_FIELD_TYPES: readonly string[] = ['html', 'plainText'];
