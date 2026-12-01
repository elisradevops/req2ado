// Models the deployment does not want users to run req2ado on: unusable entries (they fail the request contract)
// and persona/agent presets (they inject their own prompt into every call), plus retired aliases. Configured as a
// comma-separated list of glob patterns in LLM_MODEL_HIDE_PATTERNS so a new entry needs no code change or deploy;
// empty by default, so the repository itself stays vendor-neutral.

/** Parses a comma-separated glob list (`*` any run, `?` one character, case-insensitive, whole-name match). */
export function parseModelHidePatterns(raw: string | undefined): RegExp[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${escaped}$`, 'i');
    });
}

// Gateway presets the deployment has approved by exact id (LLM_MODEL_PRESET_ALLOW, comma-separated, case-insensitive): listed like a base
// model. Exact ids only, never patterns, so no setting can let every preset in. It does not override the hide list, the model-health
// verdicts (an approved preset that ignores the request contract is still hidden as incompatible) or the user's own access.
export function parsePresetAllowList(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter((id) => id.length > 0),
  );
}

export function isModelHidden(model: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(model));
}
