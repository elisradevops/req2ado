import { BadRequestException, Controller, DefaultValuePipe, Get, NotFoundException, Param, ParseIntPipe, Query } from '@nestjs/common';
import type { WorkItemTreeContext } from '@req2ado/shared-ts';
import { McpClient, type AdoProject } from './mcp.client';
import type { AreaPathNode } from './area-path.types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';
import { AdoCredentialResolver } from '../auth/ado-credential.resolver';
import { WorkItemTypeCatalogService, type WorkItemTypeCatalogEntry } from './work-item-type-catalog.service';
import {
  resolveExternalParentById,
  searchExternalParentCandidates,
  type ExternalParentSummary,
} from './external-parent';
import type { TargetProfile } from './target-profile';

type CategoryLabels = Record<'Epic' | 'Feature' | 'Requirement', string>;
const DEFAULT_LABELS: CategoryLabels = { Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' };

export interface AdoStatus {
  // `invalid`: Azure DevOps answered and refused the saved credential (401/403), so only a new PAT helps. `unreachable`: no usable answer
  // (network, certificate, timeout, a server error), where retrying or fixing the connection helps and a new PAT does not.
  status: 'not_configured' | 'valid' | 'invalid' | 'unreachable';
}

// The status code does not survive the MCP round trip as a field, but the error text carries it ("... probe failed: 401 at <url>", "...
// failed with status 401"). Only a whole 401 or 403 counts, so a network or certificate message is never taken for a bad credential.
const REJECTED_CREDENTIAL = /(?:failed: |status(?: code)? )(?:401|403)\b(?!\d)/;

export function classifyAdoFailure(error: unknown): 'invalid' | 'unreachable' {
  const message = error instanceof Error ? error.message : String(error);
  return REJECTED_CREDENTIAL.test(message) ? 'invalid' : 'unreachable';
}

@Controller('ado')
export class AdoController {
  constructor(
    private readonly mcpClient: McpClient,
    private readonly adoCredentialResolver: AdoCredentialResolver,
    // Optional so a controller built without it (older tests) still serves the other routes; work-item-types then answers the fallback.
    private readonly workItemTypeCatalogService?: WorkItemTypeCatalogService,
  ) {}

  /**
   * The project's work-item types as Azure DevOps draws them (colour and icon, by real type name) and which real names stand for Epic,
   * Feature and Requirement, read with the user's own credential: the new-job page's tree draws the same icons the review tree does
   * (owner finding, 2026-11-26). Best effort: no project, no credential or a failed read answers an empty catalog, and the page keeps
   * its built-in icons.
   */
  @Get('work-item-types')
  async getWorkItemTypes(
    @CurrentUser() user: SessionUser,
    @Query('project') project: string | undefined,
  ): Promise<{ catalog: Record<string, WorkItemTypeCatalogEntry>; labels: CategoryLabels }> {
    const fallback = { catalog: {}, labels: { ...DEFAULT_LABELS } };
    if (!project || !this.workItemTypeCatalogService) return fallback;
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    if (!credential) return fallback;
    const [catalog, labels] = await Promise.all([
      this.workItemTypeCatalogService.resolve(project, credential).catch(() => ({})),
      this.workItemTypeCatalogService.resolveCategoryLabels(project, credential).catch(() => ({ ...DEFAULT_LABELS })),
    ]);
    return { catalog, labels };
  }

  /**
   * Whether this Azure DevOps has the Affects link type (CMMI-based processes do; Agile and Scrum do not): the new-job page switches the customer
   * requirement links off with a reason when it is missing. `available: null` says it could not be read, and the page does not claim either way.
   */
  @Get('affects-link')
  async getAffectsLink(@CurrentUser() user: SessionUser, @Query('project') project: string | undefined): Promise<{ available: boolean | null }> {
    if (!project) return { available: null };
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    if (!credential) return { available: null };
    try {
      const types = await this.mcpClient.discoverLinkTypes(project, credential);
      return { available: types.some((t) => t.referenceName.endsWith('Affects-Forward')) };
    } catch {
      return { available: null };
    }
  }

  // Cheap check for the shell's connection status -- reuses discoverProjects
  // (already the lightest real ADO call this controller makes) rather than
  // adding a dedicated ping tool. A rejected credential (401/403, read from
  // the error text, see classifyAdoFailure) is told apart from an unreachable
  // server, as SharePointStatus does.
  @Get('status')
  async getStatus(@CurrentUser() user: SessionUser): Promise<AdoStatus> {
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    if (!credential) {
      return { status: 'not_configured' };
    }
    try {
      await this.mcpClient.discoverProjects(credential);
      return { status: 'valid' };
    } catch (error) {
      return { status: classifyAdoFailure(error) };
    }
  }

  @Get('area-paths')
  async getAreaPaths(
    @CurrentUser() user: SessionUser,
    @Query('depth', new DefaultValuePipe(5), ParseIntPipe) depth: number,
    @Query('project') project: string | undefined,
  ): Promise<AreaPathNode> {
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.mcpClient.readAreaPaths(depth, project, credential) as Promise<AreaPathNode>;
  }

  @Get('iteration-paths')
  async getIterationPaths(
    @CurrentUser() user: SessionUser,
    @Query('depth', new DefaultValuePipe(5), ParseIntPipe) depth: number,
    @Query('project') project: string | undefined,
  ): Promise<AreaPathNode> {
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.mcpClient.readIterationPaths(depth, project, credential) as Promise<AreaPathNode>;
  }

  @Get('states')
  async getStates(
    @CurrentUser() user: SessionUser,
    @Query('workItemType') workItemType: string,
    @Query('project') project: string | undefined,
  ): Promise<string[]> {
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    // Confirmed real bug: the wizard's caller sends req2ado's internal
    // category label ("Requirement"), which previously went straight to ADO
    // as the literal type name -- 404s on any non-CMMI process template
    // (Agile's Requirement-category type is "User Story", Scrum's is
    // "Product Backlog Item"). Translated here, once, server-side, so the
    // frontend's contract (send the category label) doesn't need to change.
    const categories = await this.mcpClient.discoverWorkItemTypeCategories(project, credential);
    const realWorkItemType = categories[workItemType as keyof typeof categories] ?? workItemType;
    return this.mcpClient.readStates(realWorkItemType, project, credential);
  }

  @Get('projects')
  async getProjects(@CurrentUser() user: SessionUser): Promise<AdoProject[]> {
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.mcpClient.discoverProjects(credential);
  }

  @Get('requirement-fields')
  async getRequirementFields(
    @CurrentUser() user: SessionUser,
    @Query('project') project: string | undefined,
  ): Promise<{
    requirementType: { referenceName: string; allowedValues: string[] } | null;
    discipline: { referenceName: string; allowedValues: string[] } | null;
  }> {
    if (!project || !this.workItemTypeCatalogService) {
      return { requirementType: null, discipline: null };
    }
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    const [requirementType, discipline] = await Promise.all([
      this.workItemTypeCatalogService.resolveRequirementClassificationField(project, credential),
      this.workItemTypeCatalogService.resolveRequirementDisciplineField(project, credential),
    ]);
    return { requirementType, discipline };
  }

  // What the chosen project offers (target-profile.ts): the real types, their fields with data types, where the business impact may go, and
  // the always-required fields req2ado does not fill. New job asks as soon as a project is picked; null without a project or an ADO session.
  @Get('target-profile')
  async getTargetProfile(@CurrentUser() user: SessionUser, @Query('project') project: string | undefined): Promise<TargetProfile | null> {
    if (!project || !this.workItemTypeCatalogService) return null;
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.workItemTypeCatalogService.resolveTargetProfile(project, credential);
  }

  @Get('parent-lookup')
  async lookupParentWorkItem(
    @CurrentUser() user: SessionUser,
    @Query('project') project: string | undefined,
    @Query('areaPath') areaPath: string | undefined,
    @Query('id') idRaw: string | undefined,
    @Query('title') title: string | undefined,
    @Query('match') match: string | undefined,
  ): Promise<{
    mode: 'id' | 'title';
    item?: ExternalParentSummary | null;
    error?: string | null;
    candidates?: ExternalParentSummary[];
    outOfAreaPathCount?: number;
    ineligibleInScopeCount?: number;
  }> {
    if (!project?.trim()) {
      throw new BadRequestException('project is required to look up a parent work item');
    }
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    if (idRaw !== undefined && idRaw.trim() !== '') {
      if (!/^\d+$/.test(idRaw.trim())) {
        throw new BadRequestException('Parent work item ID must be a positive integer');
      }
      const id = Number(idRaw.trim());
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new BadRequestException('Parent work item ID must be a positive integer');
      }
      const resolved = await resolveExternalParentById(this.mcpClient, id, project.trim(), areaPath?.trim() || undefined, credential);
      return { mode: 'id', item: resolved.item, error: resolved.error };
    }
    const result = await searchExternalParentCandidates(
      this.mcpClient,
      title ?? '',
      project.trim(),
      areaPath?.trim() || undefined,
      credential,
      undefined,
      undefined,
      match === 'words' ? 'words' : 'exact',
    );
    return { mode: 'title', ...result };
  }

  /**
   * Groundwork for improving existing ADO Requirements: fetches a single work
   * item along with its bounded tree context (ancestors, siblings, children,
   * and trace/related links). Read-only.
   */
  @Get('work-items/:id/context')
  async getWorkItemTreeContext(
    @CurrentUser() user: SessionUser,
    @Param('id', ParseIntPipe) id: number,
    @Query('maxDepth') maxDepthRaw?: string,
    @Query('maxSiblings') maxSiblingsRaw?: string,
    @Query('maxChildren') maxChildrenRaw?: string,
    @Query('maxLinks') maxLinksRaw?: string,
  ): Promise<WorkItemTreeContext> {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException('Work item ID must be a positive integer');
    }
    const parseBound = (raw: string | undefined, name: string, max: number): number | undefined => {
      if (raw === undefined || raw === '') return undefined;
      if (!/^\d+$/.test(raw)) throw new BadRequestException(`${name} must be a non-negative integer`);
      const n = Number(raw);
      if (n < 0 || n > max) throw new BadRequestException(`${name} must be between 0 and ${max}`);
      return n;
    };
    const options = {
      maxDepth: parseBound(maxDepthRaw, 'maxDepth', 10),
      maxSiblings: parseBound(maxSiblingsRaw, 'maxSiblings', 50),
      maxChildren: parseBound(maxChildrenRaw, 'maxChildren', 50),
      maxLinks: parseBound(maxLinksRaw, 'maxLinks', 50),
    };
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    const ctx = await this.mcpClient.getWorkItemTreeContext(id, options, credential);
    if (!ctx) {
      throw new NotFoundException(`Work item ${id} not found`);
    }
    return ctx;
  }

}
