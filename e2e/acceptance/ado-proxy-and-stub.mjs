import http from 'http';
import net from 'net';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const FRONTEND_DIST = process.env.ACCEPT_FRONTEND_DIST ? path.resolve(ROOT_DIR, 'frontend', process.env.ACCEPT_FRONTEND_DIST) : path.join(ROOT_DIR, 'frontend/dist');

const MCP_TARGET_HOST = '127.0.0.1';
const MCP_TARGET_PORT = Number(process.env.ACCEPT_MCP_TARGET_PORT || 14108);
const MCP_PROXY_PORT = Number(process.env.ACCEPT_MCP_PROXY_PORT || 14107);
const STUB_PORT = Number(process.env.ACCEPT_STUB_PORT || 14109);
const ORCH_PORT = Number(process.env.ACCEPT_ORCH_PORT || 13106);
const WEB_PORT = Number(process.env.ACCEPT_WEB_PORT || 14183);
// Real-model verification: chat calls go, unchanged, to this OpenAI-compatible server (the local Ollama); embeddings stay deterministic.
const MODEL_UPSTREAM = process.env.ACCEPT_MODEL_UPSTREAM || '';
const MODEL_UPSTREAM_ID = process.env.ACCEPT_MODEL_UPSTREAM_ID || '';
const upstreamCalls = [];
const CAPTURE_DIR = process.env.ACCEPT_MODEL_CAPTURE_DIR || '';
function forwardToUpstream(req, res, raw, upstreamPath) {
  const target = new URL(upstreamPath, MODEL_UPSTREAM);
  const started = Date.now();
  let schema = '';
  try { schema = JSON.parse(raw.toString('utf8')).response_format?.json_schema?.name || ''; } catch { /* not JSON */ }
  return new Promise((resolve) => {
    const up = http.request(target, { method: req.method, headers: { 'content-type': 'application/json', 'content-length': raw.length } }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, { 'content-type': upRes.headers['content-type'] || 'application/json' });
      const chunks = [];
      upRes.on('data', (c) => { chunks.push(c); res.write(c); });
      upRes.on('end', () => {
        res.end();
        upstreamCalls.push({ path: upstreamPath, schema, status: upRes.statusCode, ms: Date.now() - started, at: new Date(started).toISOString() });
        // Synthetic fixtures only: each call's request and answer, for diagnosing a refused reading (the product logs codes, never text).
        if (CAPTURE_DIR) {
          try {
            fs.mkdirSync(CAPTURE_DIR, { recursive: true });
            fs.writeFileSync(path.join(CAPTURE_DIR, `${String(upstreamCalls.length).padStart(4, '0')}-${schema || 'call'}.json`), JSON.stringify({ request: JSON.parse(raw.toString('utf8')), response: Buffer.concat(chunks).toString('utf8') }, null, 1));
          } catch { /* diagnostics only */ }
        }
        resolve();
      });
    });
    up.on('error', (err) => { upstreamCalls.push({ path: upstreamPath, schema, status: 'error', error: String(err.message), ms: Date.now() - started }); if (!res.headersSent) res.writeHead(502); res.end(); resolve(); });
    up.end(raw);
  });
}

// ---------------------------------------------------------------------------
// Proxy state for MCP write/read inspection + fault injection
// ---------------------------------------------------------------------------
const mcpState = {
  failOnCreateNth: 0, // 0 = disabled; >0 = fail that 1-based createWorkItem count inside current arm window
  createCountInWindow: 0,
  failOnLinkNth: 0, // 0 = disabled; >0 = fail that 1-based ado_link_parent_child count inside current arm window
  failOnLinkParentId: null,
  linkCountInWindow: 0,
  loseResponseOnLinkNth: 0, // 0 = disabled; >0 = forward to ADO (commit), then return 502 to orchestrator
  loseResponseOnLinkParentId: null,
  linkLoseCountInWindow: 0,
  uploads: [], // every ado_upload_attachment seen: { workItemId, fileName, mimeType, project, byteLength, sha256 }
  destinations: null, // optional { projects: [...], areasByProject: { [proj]: tree }, fieldsByProject: { [proj]: descriptors[] } }
  calls: [],
};

// ---------------------------------------------------------------------------
// Stub state for LLM + fake ADO connectionData
// ---------------------------------------------------------------------------
const stubState = {
  busy: 0,
  cutRequests: new WeakSet(),
  cuts: [],
  failNextStructureCount: 0,
  // Plan S0: structure answers that parse but cannot be used (a forced StructureReadFailed), counted down per call.
  unusableNextStructureCount: 0,
  // Plan S7 / section 6: the structure answers for the part whose text holds this marker are unusable (first try and re-ask).
  unusableMarker: null,
  unusableMarkerCount: 0,
  // Plan S7: the structure calls counted from when this was set; calls `from`..`from+count-1` get an unusable answer.
  structureCallsSeen: 0,
  unusableCallsFrom: 0,
  unusableCallsCount: 0,
  authUser: {
    descriptor: 'accept-user-1',
    providerDisplayName: 'Acceptance Operator',
  },
  chatCalls: [],
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// 1. MCP Fault-Injecting Proxy (14107 -> 14108)
// ---------------------------------------------------------------------------
const mcpProxyServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${MCP_PROXY_PORT}`);
  if (url.pathname === '/__control/reset' && req.method === 'POST') {
    mcpState.failOnCreateNth = 0;
    mcpState.createCountInWindow = 0;
    mcpState.failOnLinkNth = 0;
    mcpState.failOnLinkParentId = null;
    mcpState.linkCountInWindow = 0;
    mcpState.loseResponseOnLinkNth = 0;
    mcpState.loseResponseOnLinkParentId = null;
    mcpState.linkLoseCountInWindow = 0;
    mcpState.destinations = null;
    mcpState.calls = [];
    mcpState.uploads = [];
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/__control/clear-faults' && req.method === 'POST') {
    mcpState.failOnCreateNth = 0;
    mcpState.createCountInWindow = 0;
    mcpState.failOnLinkNth = 0;
    mcpState.failOnLinkParentId = null;
    mcpState.linkCountInWindow = 0;
    mcpState.loseResponseOnLinkNth = 0;
    mcpState.loseResponseOnLinkParentId = null;
    mcpState.linkLoseCountInWindow = 0;
    mcpState.calls = [];
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/__control/fail-on-create' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    mcpState.failOnCreateNth = Number(parsed.nth || 0);
    mcpState.createCountInWindow = 0;
    return sendJson(res, 200, { ok: true, failOnCreateNth: mcpState.failOnCreateNth });
  }
  if (url.pathname === '/__control/fail-on-link' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    mcpState.failOnLinkNth = Number(parsed.nth || 0);
    mcpState.failOnLinkParentId = parsed.targetParentId ?? null;
    mcpState.linkCountInWindow = 0;
    return sendJson(res, 200, { ok: true, failOnLinkNth: mcpState.failOnLinkNth });
  }
  if (url.pathname === '/__control/lose-response-on-link' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    mcpState.loseResponseOnLinkNth = Number(parsed.nth || 0);
    mcpState.loseResponseOnLinkParentId = parsed.targetParentId ?? null;
    mcpState.linkLoseCountInWindow = 0;
    return sendJson(res, 200, { ok: true, loseResponseOnLinkNth: mcpState.loseResponseOnLinkNth });
  }
  if (url.pathname === '/__control/configure-destinations' && req.method === 'POST') {
    const raw = await readBody(req);
    mcpState.destinations = raw.length ? JSON.parse(raw.toString('utf8')) : null;
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/__control/stats' && req.method === 'GET') {
    return sendJson(res, 200, {
      failOnCreateNth: mcpState.failOnCreateNth,
      createCountInWindow: mcpState.createCountInWindow,
      failOnLinkNth: mcpState.failOnLinkNth,
      linkCountInWindow: mcpState.linkCountInWindow,
      loseResponseOnLinkNth: mcpState.loseResponseOnLinkNth,
      linkLoseCountInWindow: mcpState.linkLoseCountInWindow,
      calls: mcpState.calls,
      uploads: mcpState.uploads,
    });
  }

  const rawBody = await readBody(req);
  const opName = url.pathname.startsWith('/api/ado/') ? url.pathname.slice('/api/ado/'.length) : url.pathname;
  let parsedArgs = null;
  if (rawBody.length) {
    try {
      parsedArgs = JSON.parse(rawBody.toString('utf8'));
    } catch {
      parsedArgs = null;
    }
  }

  if (opName === 'ado_upload_attachment' && parsedArgs) {
    const bytes = Buffer.from(parsedArgs.dataBase64 || '', 'base64');
    mcpState.uploads.push({
      workItemId: parsedArgs.workItemId,
      fileName: parsedArgs.fileName,
      mimeType: parsedArgs.mimeType,
      project: parsedArgs.project,
      byteLength: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    });
  }

  // Destination overrides (per-project area paths & fields, configured for isolated acceptance tests)
  if (mcpState.destinations) {
    const dest = mcpState.destinations;
    if (opName === 'ado_discover_projects' && Array.isArray(dest.projects)) {
      mcpState.calls.push({ op: opName, status: 200, override: true });
      return sendJson(res, 200, dest.projects);
    }
    if (opName === 'ado_read_area_paths' && dest.areasByProject?.[parsedArgs?.project]) {
      mcpState.calls.push({ op: opName, status: 200, override: true, project: parsedArgs.project });
      return sendJson(res, 200, dest.areasByProject[parsedArgs.project]);
    }
    if (opName === 'ado_discover_fields_detailed' && dest.fieldsByProject?.[parsedArgs?.project]) {
      mcpState.calls.push({ op: opName, status: 200, override: true, project: parsedArgs.project });
      return sendJson(res, 200, dest.fieldsByProject[parsedArgs.project]);
    }
    if (opName === 'ado_discover_fields' && dest.fieldsByProject?.[parsedArgs?.project]) {
      mcpState.calls.push({ op: opName, status: 200, override: true, project: parsedArgs.project });
      return sendJson(res, 200, dest.fieldsByProject[parsedArgs.project].map((f) => f.referenceName));
    }
  }

  const isCreate = opName === 'ado_create_work_item';
  if (isCreate && mcpState.failOnCreateNth > 0) {
    mcpState.createCountInWindow += 1;
    if (mcpState.createCountInWindow === mcpState.failOnCreateNth) {
      mcpState.failOnCreateNth = 0; // inject once unless re-armed
      mcpState.calls.push({ op: opName, status: 502, injectedFault: true, title: parsedArgs?.fields?.['System.Title'] });
      return sendJson(res, 502, { error: 'Injected fault on createWorkItem #3 (simulated ADO 502 gateway timeout)' });
    }
  }

  const isLink = opName === 'ado_link_parent_child';
  if (
    isLink &&
    mcpState.failOnLinkNth > 0 &&
    (mcpState.failOnLinkParentId == null || parsedArgs?.parentId === mcpState.failOnLinkParentId)
  ) {
    mcpState.linkCountInWindow += 1;
    if (mcpState.linkCountInWindow === mcpState.failOnLinkNth) {
      mcpState.failOnLinkNth = 0;
      mcpState.failOnLinkParentId = null;
      mcpState.calls.push({
        op: opName,
        status: 502,
        injectedFault: true,
        childId: parsedArgs?.childId,
        parentId: parsedArgs?.parentId,
      });
      return sendJson(res, 502, { error: 'Injected fault on ado_link_parent_child (simulated ADO 502 gateway timeout)' });
    }
  }

  let loseThisLinkResponse = false;
  if (
    isLink &&
    mcpState.loseResponseOnLinkNth > 0 &&
    (mcpState.loseResponseOnLinkParentId == null || parsedArgs?.parentId === mcpState.loseResponseOnLinkParentId)
  ) {
    mcpState.linkLoseCountInWindow += 1;
    if (mcpState.linkLoseCountInWindow === mcpState.loseResponseOnLinkNth) {
      mcpState.loseResponseOnLinkNth = 0;
      mcpState.loseResponseOnLinkParentId = null;
      loseThisLinkResponse = true;
    }
  }

  const fwdHeaders = { ...req.headers };
  delete fwdHeaders.host;
  const fwdReq = http.request(
    {
      hostname: MCP_TARGET_HOST,
      port: MCP_TARGET_PORT,
      path: req.url,
      method: req.method,
      headers: fwdHeaders,
    },
    async (fwdRes) => {
      const respBuf = await readBody(fwdRes);
      let respJson = null;
      try {
        respJson = JSON.parse(respBuf.toString('utf8'));
      } catch {
        respJson = null;
      }
      if (loseThisLinkResponse) {
        mcpState.calls.push({
          op: opName,
          status: 502,
          upstreamStatus: fwdRes.statusCode,
          injectedFault: true,
          upstreamCommittedLostResponse: true,
          childId: parsedArgs?.childId,
          parentId: parsedArgs?.parentId,
        });
        return sendJson(res, 502, {
          error: 'Injected lost-response 502 after ado_link_parent_child committed on ADO',
        });
      }
      mcpState.calls.push({
        op: opName,
        status: fwdRes.statusCode,
        injectedFault: false,
        title: parsedArgs?.fields?.['System.Title'],
        fields: parsedArgs?.fields,
        childId: parsedArgs?.childId,
        parentId: parsedArgs?.parentId,
        createdId: respJson?.id ?? respJson?.result?.id,
      });
      res.writeHead(fwdRes.statusCode || 500, fwdRes.headers);
      res.end(respBuf);
    },
  );
  fwdReq.on('error', (err) => sendJson(res, 502, { error: err.message }));
  if (rawBody.length) fwdReq.write(rawBody);
  fwdReq.end();
});

// ---------------------------------------------------------------------------
// 2. Candidate C structure generator + generic JSON-Schema OpenAI/OpenWebUI stub
// ---------------------------------------------------------------------------
function depthFromNumberedTitle(text, fallbackDepth = 1) {
  const numMatch = String(text || '').trim().match(/^(\d+(?:\.\d+)*)\b/);
  if (numMatch) return numMatch[1].split('.').length;
  return fallbackDepth;
}

function buildDocumentStructureAnswer(userPrompt) {
  const idx = userPrompt.lastIndexOf('Units:\n');
  const preamble = idx >= 0 ? userPrompt.slice(0, idx) : '';
  const unitsBlock = idx >= 0 ? userPrompt.slice(idx + 'Units:\n'.length) : userPrompt;
  const units = [];
  for (const line of unitsBlock.split('\n')) {
    if (line.startsWith('#problems:') || line.trim().startsWith('</source>')) break;
    const m = line.match(/^\[(\d+)\]\s+([a-z_]+)(?:\s+level=(\d+))?[^:]*:\s?(.*)$/);
    if (m) {
      units.push({ id: Number(m[1]), kind: m[2], level: m[3] ? Number(m[3]) : null, text: m[4] });
    } else if (units.length > 0 && line.trim() && !line.trim().startsWith('<')) {
      units[units.length - 1].text += `\n${line}`;
    }
  }

  const sections = [];
  const requirements = [];
  const attachments = [];
  const left_out = [];
  const sectionStack = []; // [{ key, depth }]
  let tableSectionTitle = null; // the Section cell of the table rows read so far

  // Restore open parent sections from previous windows so multi-window docs nest accurately
  const openSecMatch = preamble.match(/Open sections from earlier parts[^:]*:\n([\s\S]*?)(?:\n\n|$)/);
  if (openSecMatch) {
    for (const openLine of openSecMatch[1].split('\n')) {
      const parts = openLine.split(' | ');
      if (parts.length >= 2) {
        const key = parts[0].trim();
        const title = parts.slice(1).join(' | ').trim();
        if (key) {
          sectionStack.push({ key, depth: depthFromNumberedTitle(title, sectionStack.length + 1), title });
        }
      }
    }
  }

  let lastReqKey = null;

  function headingDepth(u) {
    if (u.level && u.level > 0) return u.level;
    return depthFromNumberedTitle(u.text, 1);
  }

  for (const u of units) {
    const t = u.text;
    if (!t.trim()) continue;
    if (u.kind === 'heading' || u.kind === 'title') {
      const depth = headingDepth(u);
      while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1].depth >= depth) {
        sectionStack.pop();
      }
      const parent = sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].key : null;
      const key = `s_u${u.id}`;
      sections.push({ key, title_unit: u.id, title: null, parent });
      sectionStack.push({ key, depth, title: t });
      lastReqKey = null;
      continue;
    }

    if (/^note\s*:/i.test(t) && lastReqKey) {
      attachments.push({
        unit: u.id,
        start: t.slice(0, Math.min(16, t.length)),
        end: t.slice(Math.max(0, t.length - Math.min(16, t.length))),
        kind: 'note',
        owner: lastReqKey,
      });
      continue;
    }

    // 2- or 3-column table rows: "Requirement ID | Requirement | Status/owner"
    if (u.kind === 'table_row' && t.includes(' | ')) {
      const cells = t.split(' | ').map((c) => c.trim());
      const col0 = cells[0] || '';
      const col1 = cells[1] || '';
      // A header row: the ID heading first, and a Requirement/Description/Statement heading in any later column.
      if (/^(?:requirement\s*id|req\.?\s*id|id)$/i.test(col0) && cells.slice(1).some((c) => /^(?:requirement|description|statement|text)$/i.test(c))) {
        left_out.push({ from_unit: u.id, to_unit: u.id });
        continue;
      }
      if (cells.length >= 2 && col1 && /^(?:[A-Z0-9][A-Z0-9._/-]{1,32})$/i.test(col0)) {
        // A competent reader takes the statement cell (the one that states something: shall/must, else the longest).
        const rest = cells.slice(1);
        const statement = rest.find((c) => /\b(?:shall|must|should)\b/i.test(c)) || rest.reduce((a, b) => (b.length > a.length ? b : a), '');
        // A numbered Section cell ("1 Power Supply") is the section the row belongs to: a new section where its value changes (the
        // engine accepts a section title and a requirement in one row since 2026-12-14). A blank cell continues the section above.
        const sectionCell = rest.find((c) => c !== statement && /^\d+(?:\.\d+)*\s+\S/.test(c));
        if (sectionCell && sectionCell !== tableSectionTitle) {
          tableSectionTitle = sectionCell;
          const depth = depthFromNumberedTitle(sectionCell, 1);
          while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1].depth >= depth) sectionStack.pop();
          const sKey = `s_row_u${u.id}`;
          sections.push({ key: sKey, title_unit: u.id, title: sectionCell, parent: sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].key : null });
          sectionStack.push({ key: sKey, depth });
        }
        const parent = sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].key : null;
        const key = `r_u${u.id}`;
        const start = statement.length <= 44 ? statement : statement.slice(0, 22);
        const end = statement.length <= 44 ? statement : statement.slice(statement.length - 22);
        requirements.push({
          key,
          unit: u.id,
          start,
          end,
          code: col0,
          end_unit: u.id,
          parent,
        });
        lastReqKey = key;
        continue;
      }
    }

    // A competent reader: a unit with several coded lines holds several requirements, one per line, each statement after its code (the
    // code's own markup, such as Markdown bold, is not part of the statement).
    const codedLines = t.split('\n').map((line) => line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?([A-Z][A-Z0-9]{1,7}-[A-Z0-9._-]+)(?:\*\*)?\s+(\S.*)$/)).filter(Boolean);
    // Single-line units only: several requirements in one unit are left to the plain rule below (one per unit; a known stub limit).
    if (codedLines.length === 1 && t.split('\n').length === 1 && /\b(?:shall|must|should)\b/i.test(codedLines[0][2])) {
      const parent = sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].key : null;
      codedLines.forEach((m, index) => {
        const statement = m[2].trim();
        const key = `r_u${u.id}_${index}`;
        requirements.push({
          key,
          unit: u.id,
          start: statement.slice(0, Math.min(20, statement.length)),
          end: statement.slice(Math.max(0, statement.length - Math.min(20, statement.length))),
          code: m[1],
          end_unit: u.id,
          parent,
        });
        lastReqKey = key;
      });
      continue;
    }
    const codeMatch = t.match(/\b([A-Z][A-Z0-9]{1,7}-[A-Z0-9._-]+|\d{3}\.\d+-[A-Z0-9_-]+)\b/);
    // A competent reader leaves a reference list out: a cited standard's number under "Applicable/Referenced Documents" states nothing.
    const inReferenceList = sectionStack.some((open) => /\b(?:applicable|referenced?)\s+documents\b|^\s*\d*\s*references\s*$/i.test(String(open.title || '')));
    if (inReferenceList && !/\b(?:shall|shlal|must|should)\b/i.test(t)) {
      left_out.push({ from_unit: u.id, to_unit: u.id });
      continue;
    }
    if (codeMatch || /\b(?:shall|shlal|must|should)\b/i.test(t)) {
      const parent = sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].key : null;
      const key = `r_u${u.id}`;
      requirements.push({
        key,
        unit: u.id,
        start: t.slice(0, Math.min(20, t.length)),
        end: t.slice(Math.max(0, t.length - Math.min(20, t.length))),
        code: codeMatch ? codeMatch[1] : null,
        end_unit: u.id,
        parent,
      });
      lastReqKey = key;
    }
  }

  return { sections, requirements, attachments, left_out };
}

function extractLastSourceJson(userPrompt) {
  const matches = Array.from(userPrompt.matchAll(/<source(?:\s+[^>]*)?>([\s\S]*?)<\/source>/g));
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(matches[i][1].trim());
    } catch {
      // try earlier source block
    }
  }
  return null;
}

function extractCategoryNames(userPrompt) {
  const m = userPrompt.match(/<source[^>]*tag="category_names"[^>]*>([\s\S]*?)<\/source>/);
  if (m) {
    try {
      const arr = JSON.parse(m[1].trim());
      if (Array.isArray(arr) && arr.length > 0) return arr;
    } catch {
      // ignore
    }
  }
  const allBuiltin = ['clarity', 'testability', 'atomicity', 'style', 'rationale', 'completeness_as_requirement'];
  return allBuiltin.filter((name) => userPrompt.includes(name));
}

function synthesizeFromSchema(schema, schemaName, userPrompt) {
  if (!schema || typeof schema !== 'object') return {};
  if (schemaName === 'document_structure') {
    return buildDocumentStructureAnswer(userPrompt);
  }
  if (schemaName === 'document_study') {
    return {
      glossary: [],
      placeholder_tokens: userPrompt.includes('TBD') ? ['TBD'] : [],
      verification_statements: [],
      standards_cited: [],
      table_roles: [],
    };
  }
  if (schemaName === 'document_orientation') {
    return {
      document_type: 'System Requirements Specification',
      purpose: 'Synthetic engineering specification for verification.',
      system: 'Subsystem under test',
      conventions: 'Numbered sections with structured requirement statements.',
    };
  }
  if (schemaName === 'file_rules_document') {
    return {
      type_source: 'depth',
      labels: [],
      depth_types: [
        { depth: 1, maps_to: 'Epic' },
        { depth: 2, maps_to: 'Feature' },
      ],
      evidence_headings: [],
      front_matter_headings: [],
      requirement_codes: [],
      leaf_convention: 'feature_and_requirement',
      empty_sections: 'leave_out',
      context_headings: [],
      back_matter_headings: [],
      document_kind: 'requirements_spec',
      cover_title_lines: [],
      proposals: [],
      spelling_fixes: [],
      title_policy: 'extract',
    };
  }
  if (schemaName === 'duplicate_pair_verdict') {
    return { verdict: 'distinct' };
  }
  if (schemaName === 'trace_links') {
    return { links: [] };
  }
  if (schemaName === 'requirement_titles_by_id') {
    const src = extractLastSourceJson(userPrompt) || {};
    const items = Object.entries(src).map(([id, text]) => ({
      id,
      title: String(text || id).replace(/\s+/g, ' ').trim().slice(0, 64) || id,
    }));
    return schema.properties?.items ? { items } : Object.fromEntries(items.map((x) => [x.id, { title: x.title }]));
  }
  if (schemaName === 'parameter_pairs') {
    const src = extractLastSourceJson(userPrompt) || {};
    const items = Object.entries(src).map(([id, pair]) => {
      const a = String(pair?.a || '');
      const b = String(pair?.b || '');
      const numsA = a.match(/\b\d+(?:\.\d+)?\b/g) || [];
      const numsB = b.match(/\b\d+(?:\.\d+)?\b/g) || [];
      const agree = numsA.join(',') === numsB.join(',') ? 'yes' : 'no';
      return { id, same_parameter: 'yes', values_agree: agree };
    });
    return schema.properties?.items ? { items } : Object.fromEntries(items.map((x) => [x.id, x]));
  }
  if (schemaName === 'acceptance_criteria') {
    const src = extractLastSourceJson(userPrompt) || {};
    const items = Object.entries(src).map(([id]) => ({
      id,
      criteria: ['Verify compliance by inspection and bench test under nominal operating conditions.'],
      assumptions: ['Nominal operating environment per system specification'],
      needs_author_input: true,
      missing: ['quantitative acceptance limit'],
    }));
    return { items };
  }
  if (schemaName === 'levels_by_node' || schemaName === 'score_requirements' || schemaName === 'requirement_scores') {
    const src = extractLastSourceJson(userPrompt) || {};
    const parsedCats = extractCategoryNames(userPrompt);
    const catNames = parsedCats.length > 0
      ? parsedCats
      : schema.defaultCategories || ['clarity', 'testability', 'atomicity', 'style', 'rationale', 'completeness_as_requirement'];
    // Diagnostics (verifyFixes order dependency): which categories this scoring call asked for, and from where.
    console.log(`[stub] scoring ${schemaName}: ${Object.keys(src).length} item(s), categories ${parsedCats.length > 0 ? 'from prompt' : 'default'}: ${catNames.join(',')}`);
    const items = [];
    const mapOut = {};
    const isPositional = Boolean(
      schema.positional ||
      schema.properties?.items?.items?.properties?.levels ||
      schema.additionalProperties?.properties?.levels,
    );
    for (const [id, text] of Object.entries(src)) {
      const s = String(text || '');
      const findings = [];
      for (const word of ['user-friendly', 'fast', 'appropriately', 'adequate', 'as needed']) {
        const idx = s.toLowerCase().indexOf(word);
        if (idx >= 0) {
          findings.push({ issue: 'vague_term', quote: s.slice(idx, idx + word.length) });
          break;
        }
      }
      if (s.includes('TBD')) {
        findings.push({ issue: 'open_item_tbd', quote: 'TBD' });
      }
      if (/\bshlal\b/i.test(s)) {
        const m = s.match(/\bshlal\b/i);
        findings.push({ issue: 'ambiguous', quote: m[0] });
      }
      const isWeak = findings.length > 0 || s.includes('__req2ado_scoring_canary__');
      const levelVal = isWeak ? 1 : 4;
      const levels = catNames.map(() => levelVal);
      const categories = catNames.map((name) => ({ name, level: levelVal }));
      const entry = isPositional ? { id, levels, findings } : { id, categories, findings };
      items.push(entry);
      const { id: _ignored, ...rest } = entry;
      mapOut[id] = rest;
    }
    return schema.properties?.items ? { items } : mapOut;
  }
  if (schemaName === 'score_explanation') {
    return { language: 'en', explanations: [{ category: 'clarity', reason: 'Vague or unverified terms detected.' }] };
  }

  // Generic recursive JSON generator from schema
  function gen(node) {
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum[0];
    const t = Array.isArray(node.type) ? node.type[0] : node.type;
    if (t === 'string') return 'synthetic';
    if (t === 'number' || t === 'integer') return 80;
    if (t === 'boolean') return false;
    if (t === 'array') return [];
    if (t === 'object') {
      const obj = {};
      if (node.properties) {
        const reqs = new Set(node.required || Object.keys(node.properties));
        for (const [k, v] of Object.entries(node.properties)) {
          if (reqs.has(k) || !node.required) obj[k] = gen(v);
        }
      }
      return obj;
    }
    return {};
  }
  return gen(schema);
}

function deterministicEmbedding(text) {
  const hash = crypto.createHash('sha256').update(String(text || '')).digest();
  const vec = [];
  for (let i = 0; i < 64; i += 1) {
    const b = hash[i % hash.length];
    vec.push((b / 255) * 2 - 1);
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

// ---------------------------------------------------------------------------
// 2b. Stub Server (14109): fake connectionData + OpenWebUI/OpenAI endpoints
// ---------------------------------------------------------------------------
const stubServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${STUB_PORT}`);

  if (url.pathname === '/__control/set-auth-user' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    stubState.authUser = {
      descriptor: String(parsed.descriptor || 'accept-user-1'),
      providerDisplayName: String(parsed.displayName || 'Acceptance Operator'),
    };
    return sendJson(res, 200, { ok: true, authUser: stubState.authUser });
  }
  // A scenario slows the stand-in model for a while (ms per 1,000 prompt characters), then sets it back; null returns to the start-up value.
  if (url.pathname === '/__control/set-delay' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    stubState.delayMsPerKchar = parsed.msPerKchar == null ? null : Number(parsed.msPerKchar);
    return sendJson(res, 200, { ok: true, delayMsPerKchar: stubState.delayMsPerKchar });
  }
  if (url.pathname === '/__control/fail-next-structure' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    stubState.failNextStructureCount = Number(parsed.count ?? 1);
    return sendJson(res, 200, { ok: true, failNextStructureCount: stubState.failNextStructureCount });
  }
  if (url.pathname === '/__control/unusable-structure-calls' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    stubState.structureCallsSeen = 0;
    stubState.unusableCallsFrom = Number(parsed.from ?? 3);
    stubState.unusableCallsCount = Number(parsed.count ?? 2);
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/__control/unusable-structure-containing' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    stubState.unusableMarker = parsed.marker ? String(parsed.marker) : null;
    stubState.unusableMarkerCount = Number(parsed.count ?? 2);
    return sendJson(res, 200, { ok: true, unusableMarker: stubState.unusableMarker, unusableMarkerCount: stubState.unusableMarkerCount });
  }
  if (url.pathname === '/__control/unusable-next-structure' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    stubState.unusableNextStructureCount = Number(parsed.count ?? 2);
    return sendJson(res, 200, { ok: true, unusableNextStructureCount: stubState.unusableNextStructureCount });
  }
  if (url.pathname === '/__control/stats' && req.method === 'GET') {
    return sendJson(res, 200, {
      failNextStructureCount: stubState.failNextStructureCount,
      authUser: stubState.authUser,
      chatCalls: stubState.chatCalls.length,
    });
  }

  // Fake ADO connectionData for POST /auth/login
  if (url.pathname.includes('/_apis/connectionData')) {
    return sendJson(res, 200, {
      authenticatedUser: stubState.authUser,
    });
  }

  if (url.pathname === '/__control/upstream-calls' && req.method === 'GET') return sendJson(res, 200, { calls: upstreamCalls });
  // Models listing (OpenAI + OpenWebUI native)
  if (MODEL_UPSTREAM && (url.pathname === '/v1/models' || url.pathname === '/api/models' || url.pathname === '/models') && req.method === 'GET') {
    return sendJson(res, 200, { object: 'list', data: [{ id: MODEL_UPSTREAM_ID, name: MODEL_UPSTREAM_ID, object: 'model', owned_by: 'local', info: { meta: { capabilities: { vision: false } } } }] });
  }
  if (MODEL_UPSTREAM && url.pathname === '/api/show' && req.method === 'POST') return forwardToUpstream(req, res, await readBody(req), '/api/show');
  if ((url.pathname === '/v1/models' || url.pathname === '/api/models' || url.pathname === '/models') && req.method === 'GET') {
    return sendJson(res, 200, {
      object: 'list',
      data: [
        {
          id: 'stub-sse-model',
          name: 'stub-sse-model',
          object: 'model',
          owned_by: 'stub',
          info: { meta: { capabilities: { vision: true } } },
        },
      ],
    });
  }

  // Embeddings (Ollama /api/embed and OpenAI /v1/embeddings)
  if (url.pathname === '/api/embed' && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
    return sendJson(res, 200, {
      model: body.model || 'stub-embed',
      embeddings: inputs.map((text) => deterministicEmbedding(text)),
    });
  }
  if ((url.pathname === '/v1/embeddings' || url.pathname === '/embeddings') && req.method === 'POST') {
    const raw = await readBody(req);
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
    return sendJson(res, 200, {
      object: 'list',
      data: inputs.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: deterministicEmbedding(text),
      })),
    });
  }

  // Chat completions (/v1/chat/completions, /api/chat/completions, /chat/completions)
  if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
    const raw = await readBody(req);
    if (MODEL_UPSTREAM) return forwardToUpstream(req, res, raw, '/v1/chat/completions');
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const userMsg = [...messages].reverse().find((m) => m.role === 'user');
    const userText = typeof userMsg?.content === 'string'
      ? userMsg.content
      : Array.isArray(userMsg?.content)
        ? userMsg.content.map((p) => p?.text || '').join('\n')
        : '';
    const schemaName = body.response_format?.json_schema?.name || '';
    const schemaObj = body.response_format?.json_schema?.schema;
    const isStructureCall = schemaName === 'document_structure' || userText.includes('Units:\n[');
    // A model server that answers one request at a time (STUB_SLOTS=1, as a local server can be) and a proxy that closes any call
    // still open after STUB_CUT_SECONDS (as production's does at about 300 s), counted from when the call reached it, waiting included.
    const slots = Number(process.env.STUB_SLOTS || 0);
    const cutSeconds = Number(process.env.STUB_CUT_SECONDS || 0);
    if (cutSeconds > 0) {
      const timer = setTimeout(() => {
        stubState.cutRequests.add(req);
        stubState.cuts.push({ schemaName: schemaName || 'plain', at: Date.now() });
        req.socket.destroy();
      }, cutSeconds * 1000);
      res.on('close', () => clearTimeout(timer));
    }
    if (slots > 0) {
      while (stubState.busy >= slots) await new Promise((r) => setTimeout(r, 50));
      if (stubState.cutRequests.has(req)) return;
      stubState.busy += 1;
      res.on('close', () => (stubState.busy -= 1));
    }

    stubState.chatCalls.push({ schemaName: schemaName || (isStructureCall ? 'document_structure' : 'plain'), at: Date.now() });
    // STUB_ALL_MS_PER_KCHAR: every call takes time in proportion to its prompt, once it holds a slot (a model's time grows with its text).
    // STUB_JITTER (0..1) varies each call's time by up to that share either way, as a real provider's does.
    const perKchar = stubState.delayMsPerKchar ?? Number(process.env.STUB_ALL_MS_PER_KCHAR || 0);
    const allMs = (perKchar * JSON.stringify(messages).length) / 1000;
    if (allMs > 0) {
      const jitter = Number(process.env.STUB_JITTER || 0);
      await new Promise((r) => setTimeout(r, allMs * (1 + jitter * (2 * Math.random() - 1))));
      if (stubState.cutRequests.has(req)) return;
    }
    const usageFor = (answer) => ({ prompt_tokens: Math.ceil(JSON.stringify(messages).length / 4), completion_tokens: Math.ceil(String(answer ?? '').length / 4), total_tokens: 0 });

    if (isStructureCall && stubState.failNextStructureCount > 0) {
      stubState.failNextStructureCount -= 1;
      return sendJson(res, 502, { error: { message: 'Upstream model unavailable' }, detail: 'Upstream model unavailable' });
    }

    const allPromptText = messages
      .map((m) => (typeof m?.content === 'string' ? m.content : ''))
      .join('\n');

    let content;
    if (isStructureCall) {
      // A slow model (the owner's local model takes minutes per part): STUB_STRUCTURE_DELAY_MS holds each structure answer back, and
      // STUB_MS_PER_KCHAR adds time in proportion to the part's text, as a real model's reading time grows with it.
      const delay = Number(process.env.STUB_STRUCTURE_DELAY_MS || 0) + (Number(process.env.STUB_MS_PER_KCHAR || 0) * userText.length) / 1000;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (stubState.cutRequests.has(req)) return; // production's proxy already closed this call
      content = JSON.stringify(buildDocumentStructureAnswer(userText));
      let markerHit = stubState.unusableMarker && stubState.unusableMarkerCount > 0 && userText.includes(stubState.unusableMarker);
      if (markerHit) stubState.unusableMarkerCount -= 1;
      if (stubState.unusableCallsCount > 0) {
        stubState.structureCallsSeen += 1;
        if (stubState.structureCallsSeen >= stubState.unusableCallsFrom) {
          stubState.unusableCallsCount -= 1;
          markerHit = true;
        }
      }
      if (markerHit || stubState.unusableNextStructureCount > 0) {
        if (!markerHit) stubState.unusableNextStructureCount -= 1;
        // Valid JSON, but its first requirement starts with words that are in no unit: validation says start_not_found.
        const answer = JSON.parse(content);
        if (answer.requirements?.length) answer.requirements[0].start = 'zzqx words in no unit';
        else answer.sections = 'not a list';
        content = JSON.stringify(answer);
      }
    } else if (schemaObj) {
      content = JSON.stringify(synthesizeFromSchema(schemaObj, schemaName, userText));
    } else if (
      allPromptText.includes('__req2ado_scoring_canary__') ||
      allPromptText.includes("'levels' and 'findings'") ||
      allPromptText.includes("'categories' and 'findings'")
    ) {
      const useArray = allPromptText.includes('{"items":');
      const allCatList = ['clarity', 'testability', 'atomicity', 'style', 'rationale', 'completeness_as_requirement'];
      const detectedCats = allCatList.filter((name) => allPromptText.includes(name));
      const synthSchema = {
        positional: false,
        defaultCategories: detectedCats.length > 0 ? detectedCats : allCatList,
        properties: useArray ? { items: { items: { properties: {} } } } : {},
      };
      content = JSON.stringify(synthesizeFromSchema(synthSchema, 'levels_by_node', userText));
    } else if (allPromptText.includes("'same_parameter'")) {
      const useArray = allPromptText.includes('{"items":');
      content = JSON.stringify(synthesizeFromSchema({ properties: useArray ? { items: {} } : {} }, 'parameter_pairs', userText));
    } else if (allPromptText.includes('requirement id') && allPromptText.includes("'title'")) {
      const useArray = allPromptText.includes('{"items":');
      content = JSON.stringify(synthesizeFromSchema({ properties: useArray ? { items: {} } : {} }, 'requirement_titles_by_id', userText));
    } else if (/quality/i.test(userText) && /json/i.test(userText)) {
      content = JSON.stringify({});
    } else {
      content = 'Synthetic specification summary for acceptance testing.';
    }

    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const streamParagraphs = !isStructureCall && !schemaObj
        ? [
            '### Context Review\n\nThis item specifies measurable engineering behavior for the subsystem under test.\n\n',
            '- Verify nominal operating bounds across ambient conditions.\n',
            '- Ensure every interface requirement states a clear pass/fail threshold.\n\n',
            '### Detailed Observations\n\n1. Current wording leaves tolerance intervals implicit for steady-state verification.\n',
            '2. Adding explicit units (ms, V, mm) allows deterministic test bench validation without ambiguity.\n\n',
            '3. Existing traceability references remain compatible with the parent subsystem architecture.\n',
            '4. Environmental envelope checks should reference the baseline test profile.\n\n',
            '5. Safety margins under fault injection should be verified independently from nominal telemetry.\n',
            '6. Maintenance access intervals and diagnostic coverage thresholds stay unchanged.\n\n',
            '7. Recommended rewrite preserves the original engineering intent while clarifying pass criteria.\n',
            '8. Review the suggested change beside the original wording before deciding.\n',
            '9. Telemetry sampling rate and watchdog reset limits should match interface timing constraints.\n',
            '10. Final verification remains non-destructive until you explicitly click Accept in review mode.\n\n',
            '<<<PROPOSAL>>>{"proposedTitle":"Verifiable Subsystem Latency Requirement","proposedDescription":"The subsystem shall maintain end-to-end control loop response latency at or below 12 ms under nominal thermal and vibration profiles."}',
          ]
        : [content];

      let aborted = false;
      req.on('close', () => {
        aborted = true;
      });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
      for (let i = 0; i < streamParagraphs.length; i += 1) {
        if (aborted) return;
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: streamParagraphs[i] }, finish_reason: null }] })}\n\n`);
        if (streamParagraphs.length > 1 && i < streamParagraphs.length - 1) {
          await new Promise((r) => setTimeout(r, 95));
        }
      }
      if (aborted) return;
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: usageFor(streamParagraphs.join('')) })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }

    return sendJson(res, 200, {
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model || 'stub-sse-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: usageFor(content),
    });
  }

  return sendJson(res, 404, { error: `Unhandled stub path: ${req.method} ${url.pathname}` });
});

// ---------------------------------------------------------------------------
// 3. Static SPA + /__api Reverse Proxy Server (14183 -> dist + orchestrator 13106)
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const sseControl = {
  injectStaleStageOnConfirm: false,
  staleStageInjected: false,
  failNextPreviewStructureCount: 0,
  failNextAssetResolveCount: 0,
  figureByteRequests: [],
  activeJobStreams: new Map(), // jobId -> Set<ServerResponse>
};

const webServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${WEB_PORT}`);

  if (url.pathname === '/__control/reset-figure-stats' && req.method === 'POST') {
    sseControl.figureByteRequests = [];
    sseControl.failNextAssetResolveCount = 0;
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/__control/figure-stats' && req.method === 'GET') {
    return sendJson(res, 200, { count: sseControl.figureByteRequests.length, requests: sseControl.figureByteRequests });
  }
  if (url.pathname === '/__control/fail-next-asset-resolve' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    sseControl.failNextAssetResolveCount = Number(parsed.count ?? 1);
    return sendJson(res, 200, { ok: true, failNextAssetResolveCount: sseControl.failNextAssetResolveCount });
  }
  if (url.pathname === '/__control/fail-next-preview-structure' && req.method === 'POST') {
    const raw = await readBody(req);
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    sseControl.failNextPreviewStructureCount = Number(parsed.count ?? 1);
    return sendJson(res, 200, { ok: true, failNextPreviewStructureCount: sseControl.failNextPreviewStructureCount });
  }
  if (url.pathname === '/__control/arm-stale-sse' && req.method === 'POST') {
    sseControl.injectStaleStageOnConfirm = true;
    sseControl.staleStageInjected = false;
    return sendJson(res, 200, { ok: true, activeStreams: Array.from(sseControl.activeJobStreams.keys()) });
  }
  if (url.pathname === '/__control/sse-status' && req.method === 'GET') {
    return sendJson(res, 200, {
      injectStaleStageOnConfirm: sseControl.injectStaleStageOnConfirm,
      staleStageInjected: sseControl.staleStageInjected,
      activeStreams: Array.from(sseControl.activeJobStreams.entries()).map(([k, v]) => [k, v.size]),
    });
  }

  if (url.pathname === '/config.json') {
    return sendJson(res, 200, { apiBaseUrl: '/api' });
  }

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    const upstreamPath = (url.pathname.slice('/api'.length) || '/') + url.search;
    if (req.method === 'GET' && /^\/jobs\/[^/]+\/figures\/[^/]+$/.test(url.pathname.slice('/api'.length))) {
      sseControl.figureByteRequests.push({ path: upstreamPath, at: Date.now() });
    }
    if ((req.method === 'PATCH' || req.method === 'POST') && /^\/jobs\/[^/]+\/assets\/[^/]+$/.test(url.pathname.slice('/api'.length)) && sseControl.failNextAssetResolveCount > 0) {
      sseControl.failNextAssetResolveCount -= 1;
      await readBody(req);
      return sendJson(res, 500, { message: 'Injected asset save failure' });
    }
    if (req.method === 'POST' && upstreamPath === '/jobs/preview/structure' && sseControl.failNextPreviewStructureCount > 0) {
      sseControl.failNextPreviewStructureCount -= 1;
      await readBody(req);
      return sendJson(res, 502, { message: 'Upstream model unavailable' });
    }
    const sseMatch = upstreamPath.match(/^\/jobs\/([^/]+)\/events$/);
    const confirmMatch = req.method === 'POST' ? upstreamPath.match(/^\/jobs\/([^/]+)\/confirm$/) : null;

    if (confirmMatch && sseControl.injectStaleStageOnConfirm) {
      sseControl.injectStaleStageOnConfirm = false;
      sseControl.staleStageInjected = true;
      // Hold the confirm POST briefly so JobDetail's newly opened #2 EventSource
      // connects to JobEventsController and receives the real Redis-replayed
      // stale `diff_ready` event while handleConfirm is already in flight.
      await new Promise((r) => setTimeout(r, 350));
    }

    const fwdHeaders = { ...req.headers, host: `127.0.0.1:${ORCH_PORT}` };
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: ORCH_PORT,
        path: upstreamPath,
        method: req.method,
        headers: fwdHeaders,
      },
      (proxyRes) => {
        if (sseMatch) {
          const jobId = sseMatch[1];
          let set = sseControl.activeJobStreams.get(jobId);
          if (!set) {
            set = new Set();
            sseControl.activeJobStreams.set(jobId, set);
          }
          set.add(res);
          const cleanup = () => {
            set.delete(res);
            if (set.size === 0) sseControl.activeJobStreams.delete(jobId);
          };
          res.on('close', cleanup);
          proxyRes.on('end', cleanup);
        }
        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      },
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) sendJson(res, 502, { error: err.message });
      else res.end();
    });
    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });
    req.pipe(proxyReq, { end: true });
    return;
  }

  const relPath = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const candidate = path.normalize(path.join(FRONTEND_DIST, relPath));
  const safePath = candidate.startsWith(FRONTEND_DIST) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
    ? candidate
    : path.join(FRONTEND_DIST, 'index.html');
  const ext = path.extname(safePath);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(safePath).pipe(res);
});

webServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${WEB_PORT}`);
  const targetPath = url.pathname.startsWith('/api/') ? url.pathname.slice('/api'.length) + url.search : url.pathname + url.search;
  const upstream = net.connect(ORCH_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${targetPath} HTTP/${req.httpVersion}`];
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) lines.push(`${k}: ${item}`);
      } else {
        lines.push(`${k}: ${k.toLowerCase() === 'host' ? `127.0.0.1:${ORCH_PORT}` : v}`);
      }
    }
    lines.push('', '');
    upstream.write(lines.join('\r\n'));
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

mcpProxyServer.listen(MCP_PROXY_PORT, '127.0.0.1', () => {
  console.log(`[accept-proxy] MCP proxy listening on :${MCP_PROXY_PORT} -> :${MCP_TARGET_PORT}`);
});
stubServer.listen(STUB_PORT, '127.0.0.1', () => {
  console.log(`[accept-stub] LLM + fake ADO connectionData stub listening on :${STUB_PORT}`);
});
webServer.listen(WEB_PORT, '127.0.0.1', () => {
  console.log(`[accept-web] SPA + reverse proxy listening on :${WEB_PORT} -> orchestrator :${ORCH_PORT}`);
});
