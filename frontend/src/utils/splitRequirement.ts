// Where an item holding two requirements can be cut, and what each part would be. The server cuts by the same rule
// (orchestrator split-requirement.ts splitParts).

export function splitSuggestions(text: string, codes: ReadonlyArray<string>): { at: number; code: string; label: string }[] {
  const found: { at: number; code: string }[] = [];
  for (const code of new Set(codes)) {
    for (let at = text.indexOf(code); at !== -1; at = text.indexOf(code, at + code.length)) if (at > 0) found.push({ at, code });
  }
  found.sort((a, b) => a.at - b.at);
  return found.map((entry) => {
    const same = found.filter((other) => other.code === entry.code);
    return { ...entry, label: same.length > 1 ? `${entry.code} (${same.indexOf(entry) + 1} of ${same.length})` : entry.code };
  });
}

// Same as the server (split-requirement.ts): a cut inside a table or a tag would break both halves.
function insideMarkup(text: string, at: number): boolean {
  const before = text.slice(0, at);
  if ((before.match(/<table\b/gi)?.length ?? 0) > (before.match(/<\/table>/gi)?.length ?? 0)) return true;
  const open = before.lastIndexOf('<');
  return open > before.lastIndexOf('>') && /^<\/?[a-z]/i.test(text.slice(open));
}

export function splitPreview(text: string, at: number, customerId: string | null): { first: string; second: string } | null {
  if (at <= 0 || at >= text.length || insideMarkup(text, at)) return null;
  const first = text.slice(0, at).trimEnd();
  let second = text.slice(at).trim();
  if (customerId && second.startsWith(customerId)) second = second.slice(customerId.length).replace(/^[\s:.\-–)\]]+/, '');
  return first.trim() && second ? { first, second } : null;
}
