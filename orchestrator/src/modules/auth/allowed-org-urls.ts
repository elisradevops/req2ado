/**
 * The Azure DevOps collections people may sign in against, from ADO_ALLOWED_ORG_URLS (comma separated, e.g.
 * "https://tfs.example/tfs/Collection"). The server named at sign-in says who the person is, so accepting any
 * address would let someone run their own server and sign in as a colleague. An empty list allows nothing.
 */
const canonical = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return null;
  }
};

export const isAllowedOrgUrl = (value: unknown): boolean => {
  const wanted = canonical(value);
  if (!wanted) return false;
  return String(process.env.ADO_ALLOWED_ORG_URLS || '')
    .split(',')
    .some((entry) => canonical(entry) === wanted);
};
