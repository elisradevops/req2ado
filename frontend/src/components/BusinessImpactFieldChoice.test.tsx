import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BusinessImpactFieldChoice } from './BusinessImpactFieldChoice';
import type { TargetProfile } from '../api/ado';

const JUSTIFICATION = { referenceName: 'Microsoft.VSTS.CMMI.Justification', name: 'Justification', framing: 'justification' as const };
const IMPACT = { referenceName: 'Microsoft.VSTS.CMMI.ImpactAssessmentHtml', name: 'Impact Assessment', framing: 'impact_assessment' as const };
const profile = (options: TargetProfile['businessImpact']['options'], requiredGaps: TargetProfile['requiredGaps'] = []): TargetProfile => ({
  project: 'P', types: { Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }, businessImpact: { options, chosen: null }, requiredGaps,
});

describe('BusinessImpactFieldChoice', () => {
  it('names the only field without asking', () => {
    render(<BusinessImpactFieldChoice state={{ status: 'ready', profile: profile([JUSTIFICATION]) }} showImpact value="" onChange={vi.fn()} />);
    expect(screen.getByText('Justification')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('asks which of two fields to use (owner decision: the wizard asks)', async () => {
    const onChange = vi.fn();
    render(<BusinessImpactFieldChoice state={{ status: 'ready', profile: profile([JUSTIFICATION, IMPACT]) }} showImpact value="" onChange={onChange} />);
    expect(screen.getByText(/choose one before you start/i)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: /business impact goes to/i }));
    await user.click(screen.getByRole('option', { name: 'Impact Assessment' }));
    expect(onChange).toHaveBeenCalledWith(IMPACT.referenceName);
  });

  it('says nothing is drafted when the project has no field, or its fields could not be read', () => {
    const { rerender } = render(<BusinessImpactFieldChoice state={{ status: 'ready', profile: profile([]) }} showImpact value="" onChange={vi.fn()} />);
    expect(screen.getByText(/no justification or impact assessment field/i)).toBeInTheDocument();
    rerender(<BusinessImpactFieldChoice state={{ status: 'failed' }} showImpact value="" onChange={vi.fn()} />);
    expect(screen.getByText(/could not be read, so no business impact will be drafted/i)).toBeInTheDocument();
  });

  it('shows no impact choice for a Standard job, but still names required fields the app does not fill', () => {
    const gaps = [{ category: 'Requirement' as const, type: 'Requirement', referenceName: 'Custom.SafetyClass', name: 'Safety Class' }];
    render(<BusinessImpactFieldChoice state={{ status: 'ready', profile: profile([JUSTIFICATION, IMPACT], gaps) }} showImpact={false} value="" onChange={vi.fn()} />);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByTestId('required-gaps')).toHaveTextContent('Safety Class (Requirement)');
  });
});
