// Closure checks for the req2ado tree / assets / chat pass, run against the isolated mock stack started by run-closure-suite.sh.
// Synthetic documents only; the destination is the mock ADO server behind the recording proxy.
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.resolve(path.dirname(new URL(import.meta.url).pathname), '../node_modules/playwright'));
// Unset: Playwright's own installed Chromium (npx playwright install chromium).
const CHROMIUM_EXECUTABLE = process.env.CHROMIUM_EXECUTABLE || undefined;

const WEB_URL = process.env.ACCEPT_WEB_URL || 'http://127.0.0.1:14183';
const STUB_URL = process.env.ACCEPT_STUB_URL || 'http://127.0.0.1:14109';
const PROXY_URL = process.env.ACCEPT_PROXY_URL || 'http://127.0.0.1:14107';
const FIXTURE_DIR = process.env.REVIEW_FIXTURE_DIR || '/tmp/req2ado-review-fixtures';
const PG_CONTAINER = process.env.PG_CONTAINER || 'req2ado-accept-pg';
const HERE = path.dirname(new URL(import.meta.url).pathname);
// Plan S7: all output outside the repo (run-closure-suite.sh sets ACCEPT_OUT).
const OUT = process.env.ACCEPT_OUT || HERE;
const SCREENSHOT_DIR = path.join(OUT, 'screens');
const RESULTS_PATH = path.join(OUT, 'closure-results.json');
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

const PNG_A_HEX =
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082';
// Same 1x1 image with a different pixel, so the two figures have different bytes and hashes.
const PNG_B_HEX =
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c6360f8cf00000201010026f6e1a70000000049454e44ae426082';
const sha256Hex = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

const SYS_PROJECT = 'SysProject';
const SYS_AREA = 'SysProject\\System Requirements - SysRS\\TECHNICAL DESCRIPTION';

function assert(cond, msg) {
  if (!cond) throw new Error(`Closure assertion failed: ${msg}`);
}
const want = (name) => ONLY.length === 0 || ONLY.includes(name);

async function postJson(url, body = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${url} failed (${res.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}
async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed (${res.status}): ${await res.text()}`);
  return res.json();
}
async function mcpCall(operation, args) {
  const res = await fetch(`${PROXY_URL}/api/ado/${operation}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dev-local-only' },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`MCP ${operation} failed (${res.status}): ${text}`);
  return JSON.parse(text);
}
async function apiJson(page, apiPath, init = {}) {
  return page.evaluate(
    async ({ p, options }) => {
      const headers = { ...(options.headers || {}) };
      if (options.body && typeof options.body === 'string' && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      const res = await fetch(`/api${p}`, { ...options, headers, credentials: 'include' });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, text, json };
    },
    { p: apiPath, options: init },
  );
}
function psql(sql) {
  return execFileSync('docker', ['exec', '-i', PG_CONTAINER, 'psql', '-U', 'req2ado', '-d', 'req2ado', '-v', 'ON_ERROR_STOP=1', '-At'], {
    input: sql,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).toString();
}

async function signInAndConfigureModel(page) {
  await page.goto(`${WEB_URL}/login`, { waitUntil: 'networkidle' });
  await page.getByLabel('Azure DevOps organization URL').fill(STUB_URL);
  await page.getByLabel('Personal Access Token').fill('synthetic-pat-token');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForFunction(() => location.pathname.startsWith('/jobs') || location.pathname.startsWith('/settings'), { timeout: 15000 });
  await page.goto(`${WEB_URL}/settings`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Configure' }).last().click();
  await page.getByLabel('Open WebUI API token').fill('stub-llm-token');
  await page.getByRole('button', { name: 'Load models' }).click();
  const modelCombo = page.getByRole('dialog').getByRole('combobox');
  await modelCombo.waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForFunction(() => {
    const b = document.querySelector('[role="dialog"] [role="combobox"]');
    return b && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true';
  }, { timeout: 10000 });
  await modelCombo.click();
  await page.getByRole('option', { name: new RegExp(process.env.ACCEPT_MODEL_OPTION || 'stub-sse-model', 'i') }).first().click();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10000 });
}

async function selectDestination(page, projectName, areaPathValue) {
  const projectInput = page.getByLabel(/team project/i);
  await projectInput.waitFor({ state: 'visible', timeout: 15000 });
  const cur = (await projectInput.inputValue().catch(() => '')).trim();
  if (cur !== projectName) {
    await projectInput.click();
    if (cur) {
      await projectInput.selectText().catch(() => {});
      await page.keyboard.press('Backspace');
    }
    const opt = page.getByRole('option', { name: projectName, exact: true });
    await opt.waitFor({ state: 'visible', timeout: 10000 });
    await opt.click();
  }
  const areaInput = page.getByLabel(/area path/i);
  await areaInput.waitFor({ state: 'visible', timeout: 10000 });
  const curArea = (await areaInput.inputValue().catch(() => '')).trim();
  if (curArea === areaPathValue) return;
  await areaInput.click();
  if (curArea) {
    await areaInput.selectText().catch(() => {});
    await page.keyboard.press('Backspace');
  }
  const exact = page.getByRole('option', { name: areaPathValue, exact: true });
  try {
    await exact.waitFor({ state: 'visible', timeout: 8000 });
    await exact.click();
  } catch {
    await areaInput.fill(areaPathValue);
    await areaInput.press('Escape');
  }
}

async function openStep2(page, filePath, projectName, areaPathValue) {
  await page.goto(`${WEB_URL}/jobs/new`, { waitUntil: 'networkidle' });
  await page.locator('input[type="file"]').setInputFiles(filePath);
  await page.waitForFunction(() => {
    const b = Array.from(document.querySelectorAll('button')).find((x) => /check and start/i.test(x.textContent || ''));
    return b && !b.disabled;
  }, { timeout: 20000 });
  await page.getByRole('button', { name: /check and start/i }).click();
  await selectDestination(page, projectName, areaPathValue);
}

async function startJob(page) {
  const startBtn = page.getByRole('button', { name: /^start analysis$/i });
  await startBtn.waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForFunction(() => {
    const b = Array.from(document.querySelectorAll('button')).find((x) => /^\s*start analysis\s*$/i.test(x.textContent || ''));
    return b && !b.disabled;
  }, { timeout: 90000 });
  await startBtn.click();
  await page.waitForFunction(() => /^\/jobs\/[0-9a-f-]+$/i.test(location.pathname), { timeout: 30000 });
  return page.url().match(/\/jobs\/([0-9a-f-]+)/i)[1];
}

async function waitForDiffReady(page, jobId) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const { status, json } = await apiJson(page, `/jobs/${jobId}`);
    if (status === 200 && json && ['diff_ready', 'failed', 'succeeded'].includes(json.status)) return json;
    await page.waitForTimeout(300);
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function resolveAnyWriteGates(page) {
  const collapsed = page.locator('section[aria-label="Integrity warnings"] > button[aria-expanded="false"]');
  if (await collapsed.isVisible().catch(() => false)) {
    await collapsed.click();
    await page.waitForTimeout(250);
  }
  for (let i = 0; i < 6; i += 1) {
    const ack = page
      .getByRole('button', { name: /^(Accept \d+ without a Customer ID|I checked items without Customer ID|Approve all .* skips|Keep all without|Mark handled|Fine as is)$/i })
      .first();
    if (!(await ack.isVisible().catch(() => false))) break;
    await ack.click();
    await page.waitForTimeout(300);
  }
}

function seedAssets(jobId, { figures, tables, figureBytesHex }) {
  const where = {};
  const relevance = {};
  const tableHtml = {};
  const tableCaptions = {};
  for (const f of figures) {
    where[f] = 'position_unknown';
    relevance[f] = 'uncertain';
  }
  for (const t of tables) {
    where[t.id] = 'document_context';
    relevance[t.id] = 'uncertain';
    tableHtml[t.id] = t.html;
    tableCaptions[t.id] = t.caption;
  }
  const warning = {
    kind: 'assets_unattached',
    severity: 'needs_review',
    nodeIds: [],
    raw: `${figures.length} figures and ${tables.length} tables of the document are not inside any requirement or section.`,
    detail: { figure_ids: figures, table_ids: tables.map((t) => t.id), where, relevance, table_html: tableHtml, table_captions: tableCaptions, resolutions: {} },
  };
  const sql = `
    UPDATE "Job" SET warnings = COALESCE(warnings, '[]'::jsonb) || $warn_tag$${JSON.stringify([warning])}$warn_tag$::jsonb WHERE id = '${jobId}';
    ${figures
      .map(
        (fid) => `INSERT INTO "JobFigureFile" (id, "jobId", "figureId", bytes, "mimeType")
         VALUES ('${jobId}-${fid}', '${jobId}', '${fid}', decode('${figureBytesHex[fid]}', 'hex'), 'image/png')
         ON CONFLICT ("jobId", "figureId") DO UPDATE SET bytes = EXCLUDED.bytes;`,
      )
      .join('\n')}
  `;
  psql(sql);
}

// Live-region recorder: every text change inside an aria-live / status / alert / log region, in order.
const LIVE_RECORDER = `
(() => {
  window.__live = [];
  const keys = new WeakMap();
  let nextKey = 1;
  const keyOf = (el) => { if (!keys.has(el)) keys.set(el, nextKey++); return keys.get(el); };
  const sel = '[aria-live],[role="status"],[role="alert"],[role="log"]';
  const record = (region) => {
    const text = (region.textContent || '').replace(/\\s+/g, ' ').trim();
    const key = keyOf(region);
    const prev = [...window.__live].reverse().find((r) => r.key === key);
    if (prev && prev.text === text) return;
    window.__live.push({
      t: Date.now(), key, text: text.slice(0, 240),
      role: region.getAttribute('role'),
      live: region.getAttribute('aria-live') || (region.getAttribute('role') === 'alert' ? 'assertive' : region.getAttribute('role') === 'status' || region.getAttribute('role') === 'log' ? 'polite' : null),
      testid: region.getAttribute('data-testid') || '',
    });
  };
  new MutationObserver((muts) => {
    for (const m of muts) {
      const el = m.target.nodeType === 3 ? m.target.parentElement : m.target;
      const region = el && el.closest ? el.closest(sel) : null;
      if (region) record(region);
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) {
          if (n.matches(sel)) record(n);
          n.querySelectorAll && n.querySelectorAll(sel).forEach(record);
        }
      }
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
})();
`;

async function axOf(cdp, page, selector) {
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) return null;
  const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
  const n = nodes.find((x) => !x.ignored) || nodes[0];
  const prop = (name) => n.properties?.find((p) => p.name === name)?.value?.value;
  return { role: n.role?.value, name: n.name?.value, value: n.value?.value, description: n.description?.value, expanded: prop('expanded'), selected: prop('selected') };
}

async function focusedAx(cdp, page) {
  const sel = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    if (!el.id) el.id = `__ax_${Math.random().toString(36).slice(2)}`;
    return `#${CSS.escape(el.id)}`;
  });
  return sel ? axOf(cdp, page, sel) : null;
}

async function tabUntil(page, predicate, max = 120, key = 'Tab') {
  const seen = [];
  for (let i = 0; i < max; i += 1) {
    if (await page.evaluate(predicate)) return i;
    await page.keyboard.press(key);
    seen.push(await page.evaluate(() => {
      const el = document.activeElement;
      return `${el?.tagName}${el?.id ? '#' + el.id : ''}[${el?.getAttribute('role') || ''}] ${(el?.getAttribute('aria-label') || el?.textContent || '').trim().slice(0, 40)}${el?.disabled ? ' (disabled)' : ''}`;
    }));
  }
  throw new Error(`tabUntil: predicate never met after ${max} presses; focus went: ${seen.slice(-12).join(' | ')}`);
}

const treeState = (page) =>
  page.evaluate(() => {
    const scroller = document.querySelector('[role="tree"] > div[tabindex="-1"]');
    const sel = document.querySelector('[role="treeitem"][aria-selected="true"]');
    const tree = document.querySelector('[role="tree"]');
    const r = sel?.getBoundingClientRect();
    const t = scroller?.getBoundingClientRect();
    return {
      treeScrollTop: scroller ? scroller.scrollTop : -1,
      selectedText: (sel?.querySelector('p')?.textContent || '').trim(),
      selectedInView: Boolean(r && t && r.top >= t.top - 1 && r.bottom <= t.bottom + 1),
      expanded: Array.from(document.querySelectorAll('[role="treeitem"][aria-expanded="true"]')).map((e) => e.querySelector('p')?.textContent?.trim()),
      filterValue: document.getElementById('proposed-tree-filter')?.value ?? null,
      focusInTree: Boolean(tree && (tree === document.activeElement || tree.contains(document.activeElement))),
    };
  });

async function scenarioRoundTrip(browser, report) {
  console.log('[roundtrip] same-job table + image + not-needed round trip with destination read-back');
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  try {
    await signInAndConfigureModel(page);
    const parentId = (await mcpCall('ado_create_work_item', { project: SYS_PROJECT, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.Description': 'Seeded parent', 'System.AreaPath': SYS_AREA } })).id;
    const siblingId = (await mcpCall('ado_create_work_item', { project: SYS_PROJECT, type: 'Epic', fields: { 'System.Title': 'Electrical_Requirements', 'System.Description': 'Seeded sibling', 'System.AreaPath': SYS_AREA } })).id;
    await mcpCall('ado_link_parent_child', { childId: siblingId, parentId });

    await openStep2(page, path.join(FIXTURE_DIR, 'Thermal_Control_Spec.docx'), SYS_PROJECT, SYS_AREA);
    await page.getByTestId('parent-work-item-picker').waitFor({ state: 'visible', timeout: 20000 });
    const manual = page.getByRole('button', { name: 'Attach under existing parent' });
    if (await manual.isVisible().catch(() => false)) await manual.click();
    await page.getByLabel('Find parent').fill(String(parentId));
    await page.getByTestId('lookup-parent-id-btn').click();
    await page.getByTestId(`select-parent-${parentId}`).click();
    await page.getByTestId('locked-parent-summary').waitFor({ state: 'visible', timeout: 10000 });
    const jobId = await startJob(page);
    const job = await waitForDiffReady(page, jobId);
    assert(job.status === 'diff_ready', `round-trip job status ${job.status}`);
    const reqs = job.dryRunDiff.filter((d) => d.type === 'Requirement');
    const r1 = reqs.find((r) => r.customerId === 'THRM-01');
    const r2 = reqs.find((r) => r.customerId === 'THRM-02');
    assert(r1 && r2, `THRM-01/02 missing: ${JSON.stringify(reqs.map((r) => r.customerId))}`);

    const tableHtml = '<table><thead><tr><th>Axis</th><th>Peak Load</th></tr></thead><tbody><tr><td>Z-Axis</td><td>12.5 g</td></tr></tbody></table>';
    seedAssets(jobId, {
      figures: ['fig_diag', 'fig_logo'],
      tables: [{ id: 'tbl_load', caption: 'Peak structural loads', html: tableHtml }],
      figureBytesHex: { fig_diag: PNG_A_HEX, fig_logo: PNG_B_HEX },
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[role="tree"]').waitFor({ state: 'visible', timeout: 15000 });

    // Requirement fields for this job.
    await page.getByRole('button', { name: /Requirement fields \(optional\)/i }).click();
    await page.getByLabel('Requirement type value').fill('Functional');
    await page.getByLabel('Discipline value').fill('Mechanical');
    await page.getByTestId('apply-requirement-fields-btn').click();
    await page.waitForTimeout(500);

    // Asset decisions through the UI.
    const assets = page.getByTestId('unattached-assets');
    await assets.waitFor({ state: 'visible', timeout: 10000 });
    const header = assets.locator('button[aria-expanded="false"]').first();
    if (await header.isVisible().catch(() => false)) await header.click();
    const attachTo = async (assetId, re) => {
      const row = page.getByTestId(`unattached-asset-${assetId}`);
      await row.getByRole('combobox', { name: 'Attach to' }).click();
      await page.getByRole('option', { name: re }).first().click();
      await row.getByRole('button', { name: 'Attach' }).click();
      await page.getByText('Attached.', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
    };
    await attachTo('tbl_load', /THRM-01/);
    await attachTo('fig_diag', /THRM-02/);
    // A decided row leaves the open list for the "decided" group: its decision buttons go; the record is checked through the API below.
    // Known (Low): a click while the previous decision is still saving is ignored, with nothing said; so the click is repeated here.
    for (let i = 0; i < 4; i++) {
      const notNeeded = page.locator('[data-asset-action="fig_logo:not_needed"]');
      if (!(await notNeeded.isVisible().catch(() => false))) break;
      await notNeeded.click().catch(() => {});
      await notNeeded.waitFor({ state: 'detached', timeout: 4000 }).catch(() => {});
    }
    await page.locator('[data-asset-action="fig_logo:not_needed"]').waitFor({ state: 'detached', timeout: 5000 });
    const jobAfterDecisions = (await apiJson(page, `/jobs/${jobId}`)).json;
    const resolutions = (jobAfterDecisions.warnings || []).find((w) => w.kind === 'assets_unattached')?.detail?.resolutions;
    assert(resolutions?.tbl_load?.decision === 'attached' && resolutions?.fig_diag?.decision === 'attached' && resolutions?.fig_logo?.decision === 'not_needed', `resolutions ${JSON.stringify(resolutions)}`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-roundtrip-assets-decided.png') });

    // Review the plan and write.
    await postJson(`${PROXY_URL}/__control/clear-faults`);
    await resolveAnyWriteGates(page);
    const writeBtn = page.getByRole('button', { name: /^(Write|Finish writing)\b.*Azure DevOps$/i }).first();
    await writeBtn.waitFor({ state: 'visible', timeout: 30000 });
    await writeBtn.click();
    const dlg = page.getByRole('dialog');
    await dlg.waitFor({ state: 'visible', timeout: 10000 });
    const confirmText = (await dlg.innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-roundtrip-confirm-dialog.png') });
    const ack = dlg.getByRole('checkbox', { name: /cannot be undone from req2ado/i });
    if (await ack.isVisible().catch(() => false)) await ack.click();
    await dlg.getByRole('button', { name: /^(Write|Finish writing)\b/i }).click();
    await page.getByTestId('post-write-verify-bar').waitFor({ state: 'visible', timeout: 60000 });
    await page.getByTestId('post-write-validate-btn').click();
    const validateMsg = page.getByText(/All \d+ checked work items match what was written/i);
    await validateMsg.waitFor({ state: 'visible', timeout: 15000 });
    const validateText = await validateMsg.innerText();
    const after = (await apiJson(page, `/jobs/${jobId}`)).json;
    assert(after.status === 'succeeded', `write status ${after.status}`);

    // Destination read-back.
    const writtenIds = (after.writtenItems || []).map((w) => w.adoId);
    const items = await mcpCall('ado_get_work_items_batch', { ids: [...writtenIds, siblingId] });
    const created = items.filter((w) => writtenIds.includes(w.id));
    const epic = created.filter((w) => w.type === 'Epic');
    const req1 = created.find((w) => w.fields['Custom.CustomerId'] === 'THRM-01');
    const req2 = created.find((w) => w.fields['Custom.CustomerId'] === 'THRM-02');
    const sibling = items.find((w) => w.id === siblingId);
    const stats = await getJson(`${PROXY_URL}/__control/stats`);
    const uploads = stats.uploads || [];
    const figureRows = psql(`SELECT "figureId" FROM "JobFigureFile" WHERE "jobId" = '${jobId}' ORDER BY 1;`).trim().split('\n').filter(Boolean);
    const allDescriptions = created.map((w) => w.fields['System.Description'] || '').join('\n');

    const checks = {
      documentEpicCount: epic.length,
      documentEpicParentId: epic[0]?.parentId,
      expectedParentId: parentId,
      siblingParentId: sibling?.parentId,
      areaPaths: [...new Set(created.map((w) => w.fields['System.AreaPath']))],
      requirementFields: [req1, req2].map((r) => ({ id: r?.id, customerId: r?.fields['Custom.CustomerId'], requirementType: r?.fields['Microsoft.VSTS.CMMI.RequirementType'], discipline: r?.fields['Custom.Discipline'] })),
      thrm01HasTable: /<table[\s\S]*Z-Axis[\s\S]*12\.5 g[\s\S]*<\/table>/.test(req1?.fields['System.Description'] || ''),
      thrm02HasTable: /<table/.test(req2?.fields['System.Description'] || ''),
      tableWrittenCount: (allDescriptions.match(/12\.5 g/g) || []).length,
      uploads,
      expectedFigureSha256: sha256Hex(PNG_A_HEX),
      excludedFigureSha256: sha256Hex(PNG_B_HEX),
      remainingFigureFiles: figureRows,
      logoMentionedInDescriptions: /fig_logo/.test(allDescriptions),
    };
    assert(checks.documentEpicCount === 1 && checks.documentEpicParentId === parentId, `document Epic parent ${checks.documentEpicParentId} != ${parentId}`);
    assert(checks.siblingParentId === parentId, 'pre-existing sibling Epic must keep its parent');
    assert(checks.areaPaths.length === 1 && checks.areaPaths[0] === SYS_AREA, `area paths ${JSON.stringify(checks.areaPaths)}`);
    for (const r of checks.requirementFields) assert(r.requirementType === 'Functional' && r.discipline === 'Mechanical', `fields ${JSON.stringify(r)}`);
    assert(checks.thrm01HasTable && !checks.thrm02HasTable && checks.tableWrittenCount === 1, 'table must be on THRM-01 only, once');
    assert(uploads.length === 1, `expected exactly 1 upload, got ${JSON.stringify(uploads)}`);
    assert(uploads[0].workItemId === req2.id && uploads[0].mimeType === 'image/png' && uploads[0].project === SYS_PROJECT, `upload target ${JSON.stringify(uploads[0])} vs THRM-02 #${req2.id}`);
    assert(uploads[0].sha256 === checks.expectedFigureSha256 && /fig_diag/.test(uploads[0].fileName), `uploaded bytes/name ${JSON.stringify(uploads[0])}`);
    assert(!uploads.some((u) => u.sha256 === checks.excludedFigureSha256 || /fig_logo/.test(u.fileName)), 'not-needed figure must not be uploaded');
    assert(figureRows.length === 1 && figureRows[0] === 'fig_logo', `figure files left: ${JSON.stringify(figureRows)}`);
    assert(!checks.logoMentionedInDescriptions, 'not-needed figure must not appear in any description');

    report.scenarios.roundTrip = { passed: true, jobId, confirmDialogText: confirmText.slice(0, 900), validateText, ...checks };
  } finally {
    await context.close();
  }
}

async function ingestLargeJob(browser, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await signInAndConfigureModel(page);
  await openStep2(page, path.join(FIXTURE_DIR, 'Large_Review_Spec.docx'), 'Project', 'Project\\Frontend');
  const jobId = await startJob(page);
  const job = await waitForDiffReady(page, jobId);
  assert(job.status === 'diff_ready', `large job ${job.status}`);
  const reqs = job.dryRunDiff.filter((d) => d.type === 'Requirement');
  // 30 assets: 15 figures, 15 tables.
  const figures = Array.from({ length: 15 }, (_, i) => `fig_${i}`);
  const tables = Array.from({ length: 15 }, (_, i) => ({
    id: `tbl_${i}`,
    caption: `Unattached Parameters Table ${i + 1}`,
    html: `<table><thead><tr><th>Param</th><th>Value</th></tr></thead><tbody><tr><td>Limit ${i + 1}</td><td>${10 + i} ms</td></tr></tbody></table>`,
  }));
  seedAssets(jobId, { figures, tables, figureBytesHex: Object.fromEntries(figures.map((f) => [f, PNG_A_HEX])) });
  report.fixture = {
    jobId,
    totalNodes: job.dryRunDiff.length,
    epics: job.dryRunDiff.filter((d) => d.type === 'Epic').length,
    features: job.dryRunDiff.filter((d) => d.type === 'Feature').length,
    requirements: reqs.length,
    unattachedAssets: 30,
    idCases: Object.fromEntries(
      ['SYS-43-07', 'SYS-0007', 'SYS-04.2/A-01', 'SYS-21-03', 'SYS-42-03'].map((id) => {
        const r = reqs.find((x) => x.customerId === id);
        return [id, r ? { stored: r.customerId, title: r.title } : null];
      }),
    ),
  };
  await context.close();
  return { jobId, job };
}

async function scenarioIdSearch(browser, report, jobId, job) {
  console.log('[id-search] requirement ID search on the large job');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    await signInAndConfigureModel(page);
    await page.goto(`${WEB_URL}/jobs/${jobId}`, { waitUntil: 'networkidle' });
    await page.locator('[role="tree"]').waitFor({ state: 'visible', timeout: 15000 });
    const filter = page.getByLabel('Filter by title or customer ID');
    const placeholder = await filter.getAttribute('placeholder');
    const reqs = job.dryRunDiff.filter((d) => d.type === 'Requirement');
    const deep = reqs.find((r) => r.customerId === 'SYS-43-07');
    assert(deep && !deep.title.includes('SYS-43-07'), `SYS-43-07 must exist with the ID absent from its title: ${JSON.stringify(deep)}`);

    const rowsFor = async (q) => {
      await filter.fill(q);
      await page.waitForTimeout(200);
      return page.evaluate(() =>
        Array.from(document.querySelectorAll('[role="treeitem"]')).map((el) => ({
          title: el.querySelector('p')?.textContent?.trim(),
          text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 200),
          context: el.querySelector('[data-testid="row-parent-context"]')?.textContent?.trim() || null,
        })),
      );
    };
    const cases = {};
    const expectOnly = async (q, id) => {
      const rows = await rowsFor(q);
      cases[q] = rows.map((r) => r.text);
      assert(rows.length === 1 && rows[0].text.includes(id), `query "${q}" -> ${JSON.stringify(rows.map((r) => r.text))}`);
      return rows[0];
    };
    const full = await expectOnly('SYS-43-07', 'SYS-43-07');
    // Item titles carry no section number (owner rule: clean titles), so the parent context names the group by its title.
    assert(full.context === 'in Module Group 4.3', `parent context ${full.context}`);
    await expectOnly('43-07', 'SYS-43-07');
    await expectOnly('sys 43 07', 'SYS-43-07');
    if (report.fixture.idCases['SYS-0007']) {
      await expectOnly('SYS-0007', 'SYS-0007');
      await expectOnly('0007', 'SYS-0007');
    }
    if (report.fixture.idCases['SYS-04.2/A-01']) {
      await expectOnly('SYS-04.2/A-01', 'SYS-04.2/A-01');
      await expectOnly('.2/a-01', 'SYS-04.2/A-01');
    }
    const noRows = await rowsFor('SYS-99-99');
    const noMatchText = (await page.getByTestId('tree-filter-empty').innerText()).trim();
    cases['SYS-99-99'] = { rows: noRows.length, message: noMatchText };
    assert(noRows.length === 0 && noMatchText === 'Nothing matches "SYS-99-99".', `no-match state: ${JSON.stringify(cases['SYS-99-99'])}`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03b-id-filter-no-match.png') });
    const titleRows = await rowsFor('Watchdog');
    cases.Watchdog = titleRows.map((r) => r.text);
    assert(titleRows.some((r) => r.text.includes('SYS-43-07')), 'title search still works');
    const indexRows = await rowsFor('2.1');
    cases['2.1'] = indexRows.map((r) => r.text);
    assert(indexRows.some((r) => r.title === '2.1 Module Group 2.1' || /Module Group 2\.1/.test(r.text)), 'index search still works');
    const dupRows = (await rowsFor('Power-Up Self Test')).filter((r) => r.title && /Power-Up Self Test/i.test(r.title));
    cases['Power-Up Self Test'] = dupRows.map((r) => `${r.text} | ${r.context}`);
    assert(dupRows.length === 2 && dupRows[0].title === dupRows[1].title, 'two same-titled requirements');
    assert(new Set(dupRows.map((r) => r.context)).size === 2 && dupRows.every((r) => /^in .*Module Group (2\.1|4\.2)$/.test(r.context)), `contexts ${JSON.stringify(dupRows.map((r) => r.context))}`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-id-filter-duplicate-titles.png') });

    // Stored IDs unchanged after searching.
    const jobNow = (await apiJson(page, `/jobs/${jobId}`)).json;
    const storedNow = Object.fromEntries(Object.keys(report.fixture.idCases).map((id) => [id, jobNow.dryRunDiff.find((d) => d.customerId === id)?.customerId ?? null]));
    for (const [id, v] of Object.entries(report.fixture.idCases)) if (v) assert(storedNow[id] === id, `stored ID changed: ${id} -> ${storedNow[id]}`);

    // Select the match while filtered, clear the filter: the branch opens and the row is in view in its real place.
    await rowsFor('SYS-43-07');
    await page.locator('[role="treeitem"]', { hasText: 'SYS-43-07' }).first().click();
    await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 });
    await filter.fill('');
    await page.waitForTimeout(400);
    const afterClear = await treeState(page);
    const branch43 = await page.locator('[role="treeitem"]', { hasText: 'Module Group 4.3' }).first().getAttribute('aria-expanded');
    assert(afterClear.selectedText === deep.title, `selection after clear: ${afterClear.selectedText}`);
    assert(afterClear.selectedInView, 'selected row must be scrolled into view after clearing the filter');
    assert(branch43 === 'true', 'branch 4.3 must be expanded after clearing the filter');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-id-filter-cleared-row-in-branch.png') });

    // Narrow and mid widths: the label, the field and the parent context on filtered rows, scrolled into view.
    const widths = {};
    for (const [w, h] of [[375, 812], [768, 1024], [1024, 768]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(300);
      const f = page.getByLabel('Filter by title or customer ID');
      await f.fill('Power-Up Self Test');
      await page.waitForTimeout(300);
      await page.evaluate(() => document.getElementById('proposed-tree-filter')?.scrollIntoView({ block: 'start' }));
      await page.waitForTimeout(200);
      const m = await page.evaluate(() => {
        const label = document.querySelector('label[for="proposed-tree-filter"]')?.getBoundingClientRect();
        const input = document.getElementById('proposed-tree-filter')?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          labelBesideField: Boolean(label && input && Math.abs(label.top + label.height / 2 - (input.top + input.height / 2)) < 6 && label.right <= input.left),
          contexts: Array.from(document.querySelectorAll('[data-testid="row-parent-context"]')).map((e) => {
            const r = e.getBoundingClientRect();
            return { text: e.textContent.trim(), visible: r.width > 0 && r.height > 0, clipped: e.scrollWidth > e.clientWidth + 1 };
          }),
        };
      });
      widths[w] = m;
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `05-id-filter-${w}.png`) });
      assert(m.overflow <= 0, `${w}px horizontal overflow ${m.overflow}`);
      assert(m.labelBesideField, `${w}px label not beside its field`);
    }
    const narrowOverflow = widths[375].overflow;
    const narrowContexts = widths[375].contexts;
    // Desktop placeholder fit.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    const placeholderFits = await page.evaluate(() => {
      const el = document.getElementById('proposed-tree-filter');
      if (!el) return null;
      el.value = '';
      const c = document.createElement('canvas').getContext('2d');
      const cs = getComputedStyle(el);
      c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const textW = c.measureText(el.placeholder).width;
      const inner = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return { textW: Math.round(textW), inner: Math.round(inner), fits: textW <= inner };
    });

    report.scenarios.idSearch = { passed: true, placeholder, cases, storedNow, afterClear, branch43, narrowOverflow, narrowContexts, widths, placeholderFits };
  } finally {
    await context.close();
  }
}

async function scenarioOperatorProxy(browser, report, jobId) {
  console.log('[operator] automated proxy of the new-operator task');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const steps = [];
  const step = (name, detail) => steps.push({ name, ...detail });
  try {
    await signInAndConfigureModel(page);
    await page.goto(`${WEB_URL}/jobs/${jobId}`, { waitUntil: 'networkidle' });
    await page.locator('[role="tree"]').waitFor({ state: 'visible', timeout: 15000 });

    // 1. Find the requirement.
    const filter = page.getByLabel('Filter by title or customer ID');
    await filter.fill('SYS-43-07');
    await page.waitForTimeout(200);
    const match = page.locator('[role="treeitem"]', { hasText: 'SYS-43-07' });
    step('find requirement', { visibleMatches: await match.count(), parentContext: await match.first().getByTestId('row-parent-context').innerText() });
    await match.first().click();
    await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 5000 });
    await page.keyboard.press('Escape');
    await filter.fill('');
    await page.waitForTimeout(300);
    const reviewPlace = await treeState(page);
    step('back to branch', { selectedInView: reviewPlace.selectedInView, expanded43: reviewPlace.expanded.includes('Module Group 4.3') });

    // 2. Attach the table to it.
    const panelBtn = page.getByRole('button', { name: /figures or tables need a decision before writing/i });
    const before = (await panelBtn.innerText()).replace(/\s+/g, ' ');
    await panelBtn.click();
    const row = page.getByTestId('unattached-asset-tbl_0');
    await row.getByRole('combobox', { name: 'Attach to' }).click();
    const opts = (await page.getByRole('option').allTextContents()).filter((t) => /SYS-43-07/.test(t));
    await page.getByRole('option', { name: /SYS-43-07/ }).first().click();
    await row.getByRole('button', { name: 'Attach' }).click();
    await page.getByText('Attached.', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });
    const afterBtn = page.getByRole('button', { name: /figures or tables need a decision before writing/i });
    const afterText = (await afterBtn.innerText()).replace(/\s+/g, ' ');
    const settledText = (await page.getByTestId('unattached-asset-tbl_0').innerText()).replace(/\s+/g, ' ');
    step('attach table', { targetOptions: opts, countBefore: before, countAfter: afterText, savedCue: 'toast "Attached." + count drop + row moved to decided', decidedRowText: settledText.slice(0, 160) });
    await afterBtn.click();

    // 3. Open that requirement's chat and come back.
    const placeBefore = await treeState(page);
    await page.locator('[role="treeitem"][aria-selected="true"]').click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const dialogHeading = (await dialog.locator('h2,h1').first().innerText().catch(() => '')).trim();
    await dialog.getByRole('button', { name: /ask assistant/i }).click();
    await dialog.getByLabel('Message to assistant').fill('Is this requirement testable as written?');
    await page.keyboard.press('Enter');
    await dialog.getByTestId('proposal-summary').waitFor({ state: 'visible', timeout: 20000 });
    const back = dialog.getByRole('button', { name: 'Back to item' });
    const hasBack = await back.isVisible().catch(() => false);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
    const placeAfter = await treeState(page);
    step('chat and return', { dialogHeading, backToItemVisible: hasBack, scrollBefore: placeBefore.treeScrollTop, scrollAfter: placeAfter.treeScrollTop, sameSelection: placeBefore.selectedText === placeAfter.selectedText, expanded43: placeAfter.expanded.includes('Module Group 4.3') });
    assert(placeBefore.selectedText === placeAfter.selectedText && Math.abs(placeBefore.treeScrollTop - placeAfter.treeScrollTop) <= 4, 'operator returns to the same place');

    // 4. What to check before Write.
    const writeArea = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /^(Write|Fix)\b/.test((b.textContent || '').trim()));
      const describedBy = btn?.getAttribute('aria-describedby');
      const desc = describedBy ? describedBy.split(' ').map((id) => document.getElementById(id)?.textContent?.trim()).join(' | ') : '';
      const bar = btn?.closest('[data-dock]') || btn?.parentElement?.parentElement;
      return { button: btn?.textContent?.trim(), describedBy: desc, barText: (bar?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400) };
    });
    step('pre-write cues', writeArea);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-operator-proxy-final.png') });
    report.scenarios.operatorProxy = { passed: true, steps };
  } finally {
    await context.close();
  }
}

async function scenarioKeyboardAx(browser, report, jobId) {
  console.log('[keyboard] keyboard-only transitions with accessibility tree and live-region log');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(LIVE_RECORDER);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('Accessibility.enable');
  const out = {};
  try {
    await signInAndConfigureModel(page);
    await page.goto(`${WEB_URL}/jobs/${jobId}`, { waitUntil: 'networkidle' });
    await page.locator('[role="tree"]').waitFor({ state: 'visible', timeout: 15000 });
    await page.evaluate(() => { window.__live = []; document.activeElement?.blur(); });

    // T1: filter by keyboard, reach the tree, identify the selected requirement, open Node details.
    const tabsToFilter = await tabUntil(page, () => document.activeElement?.id === 'proposed-tree-filter', 200);
    const filterAx = await focusedAx(cdp, page);
    await page.keyboard.type('SYS-4');
    const tabsToTree = await tabUntil(page, () => document.activeElement?.getAttribute('role') === 'tree', 60);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    const activeId = await page.evaluate(() => document.activeElement?.getAttribute('aria-activedescendant'));
    const treeAx = await focusedAx(cdp, page);
    const activeAx = activeId ? await axOf(cdp, page, `#${activeId.replace(/([^a-zA-Z0-9_-])/g, '\\$1')}`) : null;
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const dialogFocusAx = await focusedAx(cdp, page);
    const dialogAx = await axOf(cdp, page, '[role="dialog"]');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
    const afterT1 = await treeState(page);
    out.t1 = { tabsToFilter, filterAx, tabsToTree, treeAx, activeDescendant: activeAx, dialogAx, dialogFocusAx, focusReturnedToTree: afterT1.focusInTree };
    assert(activeAx?.role === 'treeitem' && activeAx.name && /Requirement|Feature|Epic/.test(activeAx.description || ''), `active row AX ${JSON.stringify(activeAx)}`);
    assert(dialogAx?.role === 'dialog' && afterT1.focusInTree, 'details dialog opens from Enter and focus returns to tree');
    const placeT1 = afterT1;

    // T2: reach the Write blocker, make a decision that fails, then one that saves.
    const tabsToBlocker = await tabUntil(page, () => /^Fix \d+ items?/.test(document.activeElement?.textContent?.trim() || ''), 300);
    const blockerAx = await focusedAx(cdp, page);
    await page.keyboard.press('Enter');
    try {
      await page.waitForFunction(() => Boolean(document.activeElement?.id?.startsWith('unattached-asset-select-')), null, { timeout: 5000 });
    } catch {
      const where = await page.evaluate(() => {
        const el = document.activeElement;
        return { tag: el?.tagName, id: el?.id, text: (el?.textContent || '').trim().slice(0, 80), panelExpanded: document.querySelector('[data-testid="unattached-assets"] button[aria-expanded]')?.getAttribute('aria-expanded'), selects: document.querySelectorAll('[id^="unattached-asset-select-"]').length };
      });
      throw new Error(`Fix-items did not focus the first asset field; focus is on ${JSON.stringify(where)}`);
    }
    const assetSelectAx = await focusedAx(cdp, page);
    const assetId = await page.evaluate(() => document.activeElement.id.replace('unattached-asset-select-', ''));
    await page.keyboard.press('Enter');
    await page.getByRole('option').first().waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'option', { timeout: 5000 });
    const listboxFocusAx = await focusedAx(cdp, page);
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(100);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(250);
    const chosenAx = await focusedAx(cdp, page);
    const chosenTrigger = await page.evaluate(() => ({ title: document.activeElement?.getAttribute('title'), text: document.activeElement?.textContent?.trim() }));
    assert(chosenAx?.role === 'combobox' && !/Choose an item/.test(chosenAx?.name || ''), `keyboard choice not applied: ${JSON.stringify(chosenAx)}`);
    await tabUntil(page, () => document.activeElement?.textContent?.trim() === 'Attach', 6);
    await postJson(`${WEB_URL}/__control/fail-next-asset-resolve`, { count: 1 });
    const liveMark = await page.evaluate(() => window.__live.length);
    await page.keyboard.press('Enter');
    await page.getByTestId(`unattached-asset-${assetId}-error`).waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(300);
    const failAnnouncements = await page.evaluate((m) => window.__live.slice(m), liveMark);
    const focusAfterFail = await focusedAx(cdp, page);
    const liveMark2 = await page.evaluate(() => window.__live.length);
    await page.keyboard.press('Enter');
    await page.waitForFunction((id) => !document.getElementById(`unattached-asset-select-${id}`), assetId, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(800);
    const saveAnnouncements = await page.evaluate((m) => window.__live.slice(m), liveMark2);
    const focusAfterSave = await focusedAx(cdp, page);
    out.t2 = { tabsToBlocker, blockerAx, assetSelectAx, listboxFocusAx, chosenAx, chosenTrigger, assetId, failAnnouncements, focusAfterFail, saveAnnouncements, focusAfterSave };
    assert(failAnnouncements.some((a) => a.role === 'alert' && /not saved/i.test(a.text)), `failure must be announced: ${JSON.stringify(failAnnouncements)}`);
    assert(saveAnnouncements.some((a) => a.live && a.live !== 'off' && /Attached\./.test(a.text)), `save must be announced: ${JSON.stringify(saveAnnouncements)}`);

    // T3: back to the tree, open the item, its chat, send, and listen.
    await page.keyboard.press('Escape');
    const tabsBackToTree = await tabUntil(page, () => document.activeElement?.getAttribute('role') === 'tree', 300, 'Shift+Tab');
    const stateBeforeChat = await treeState(page);
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const tabsToAsk = await tabUntil(page, () => /ask assistant/i.test(document.activeElement?.textContent || ''), 40);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Message to assistant', { timeout: 5000 });
    const composerAx = await focusedAx(cdp, page);
    const liveMark3 = await page.evaluate(() => window.__live.length);
    await page.keyboard.type('Make this testable');
    await page.keyboard.press('Enter');
    await dialog.getByTestId('proposal-summary').waitFor({ state: 'visible', timeout: 20000 });
    await page.waitForTimeout(500);
    const chatAnnouncements = await page.evaluate((m) => window.__live.slice(m), liveMark3);
    const audible = chatAnnouncements.filter((a) => a.live && a.live !== 'off');
    const chatStatus = audible.filter((a) => a.testid === 'chat-live-status').map((a) => a.text);
    const otherAudible = audible.filter((a) => a.testid !== 'chat-live-status');
    out.t3 = { tabsBackToTree, tabsToAsk, composerAx, chatStatus, otherAudible, totalAudible: audible.length };
    assert(chatStatus.length >= 1 && chatStatus.length <= 3, `chat status announcements ${JSON.stringify(chatStatus)}`);
    assert(otherAudible.length === 0, `no per-token announcements: ${JSON.stringify(otherAudible.slice(0, 5))}`);

    // T4: return from chat to the item, then to the tree.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    const focusAfterChatClose = await focusedAx(cdp, page);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
    await page.waitForTimeout(150);
    const stateAfter = await treeState(page);
    out.t4 = { focusAfterChatClose, stateBeforeChat, stateAfter };
    assert(/ask assistant/i.test(focusAfterChatClose?.name || ''), `focus after closing chat: ${JSON.stringify(focusAfterChatClose)}`);
    assert(stateAfter.focusInTree && stateAfter.selectedText === stateBeforeChat.selectedText, 'focus and selection back in the tree');
    assert(stateAfter.filterValue === 'SYS-4' && stateAfter.filterValue === placeT1.filterValue, `filter kept: ${stateAfter.filterValue}`);
    assert(Math.abs(stateAfter.treeScrollTop - stateBeforeChat.treeScrollTop) <= 4, 'tree position kept');
    assert(JSON.stringify(stateAfter.expanded) === JSON.stringify(stateBeforeChat.expanded), 'expanded branches kept');
    report.scenarios.keyboardAx = { passed: true, ...out };
  } catch (err) {
    report.scenarios.keyboardAx = { passed: false, error: String(err.message || err), partial: out, live: await page.evaluate(() => window.__live).catch(() => null) };
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'keyboard-failure.png') }).catch(() => {});
    throw err;
  } finally {
    await context.close();
  }
}

async function scenarioReviewToWrite(browser, report) {
  console.log('[regression] clean review-to-write');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    await signInAndConfigureModel(page);
    await openStep2(page, path.join(FIXTURE_DIR, 'Standalone_Spec.docx'), 'Project', 'Project\\Frontend');
    const jobId = await startJob(page);
    await waitForDiffReady(page, jobId);
    await page.getByLabel('Filter by title or customer ID').fill('STND-02');
    await page.waitForTimeout(200);
    const filtered = await page.locator('[role="treeitem"]').count();
    await page.getByLabel('Filter by title or customer ID').fill('');
    await resolveAnyWriteGates(page);
    await page.getByRole('button', { name: /^Write\b.*Azure DevOps$/i }).first().click();
    const dlg = page.getByRole('dialog');
    const ack = dlg.getByRole('checkbox', { name: /cannot be undone from req2ado/i });
    if (await ack.isVisible().catch(() => false)) await ack.click();
    await dlg.getByRole('button', { name: /^Write\b/i }).click();
    await page.getByTestId('post-write-verify-bar').waitFor({ state: 'visible', timeout: 30000 });
    await page.getByTestId('post-write-validate-btn').click();
    await page.getByText(/All \d+ checked work items match what was written/i).waitFor({ state: 'visible', timeout: 15000 });
    report.scenarios.reviewToWrite = { passed: true, jobId, filteredRowsForSTND02: filtered };
  } finally {
    await context.close();
  }
}


async function openDetails(page, filterText, rowName) {
  const filter = page.getByLabel('Filter by title or customer ID');
  await filter.fill(filterText);
  await page.waitForTimeout(250);
  const row = page.getByRole('treeitem', { name: rowName }).first();
  await row.click();
  const dialog = page.getByRole('dialog');
  // A click on a row opens it; only when it does not, Enter does (Enter inside the dialog would press its focused Edit button).
  if (!(await dialog.isVisible().catch(() => false))) {
    await page.waitForTimeout(300);
    if (!(await dialog.isVisible().catch(() => false))) await page.keyboard.press('Enter');
  }
  await dialog.waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(600);
  return dialog;
}

// One flow, Epic -> Feature -> Requirement through the dialog's own child list, at 1440: what each shows first, the counts, the compact
// note, Suggest from its items (a proposal, nothing applied), the assistant, and the return to the tree row on close.
async function nodeDetailsFlow(page, out, check) {
  await page.setViewportSize({ width: 1440, height: 960 });
  const flow = (out.flow = {});
  const before = async (a, b) => a.evaluate((x, y) => !!(x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING), await b.elementHandle());
  let dialog = await openDetails(page, 'Mechanical Requirements', /Mechanical Requirements/);
  await page.getByLabel('Filter by title or customer ID').fill('');
  await page.waitForTimeout(300);
  dialog = page.getByRole('dialog');
  let under = dialog.getByTestId('under-it');
  flow.epicCounts = await under.innerText();
  check('flow: Epic counts as a sentence', /2 Features and 4 requirements will be written/.test(flow.epicCounts), flow.epicCounts);
  const addNote = dialog.getByRole('button', { name: /add note for the author/i });
  check('flow: Epic children before notes', (await addNote.count()) === 1 && (await before(under, addNote)), null);
  check('flow: no open note box', (await dialog.getByLabel('Add a question or note for the author').count()) === 0, null);
  // Epic -> Feature through its child list
  await under.getByRole('button', { name: /General and Scope/ }).click();
  await page.waitForTimeout(800);
  flow.featureText = (await dialog.innerText()).slice(0, 1500);
  check('flow: reached the Feature', /General and Scope/.test(flow.featureText) && /2 requirements will be written/.test(flow.featureText), null);
  const suggest = dialog.getByRole('button', { name: /suggest from its items/i });
  check('flow: Suggest from its items offered', (await suggest.count()) === 1, null);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'nd-after-flow-feature-1440.png') });
  if (await suggest.count()) {
    await suggest.click();
    await page.waitForTimeout(5000);
    flow.chatText = (await dialog.innerText()).slice(0, 3000);
    check('flow: the restate request was sent', /summarizes what the items nested directly under it cover/.test(flow.chatText), null);
    check('flow: nothing applied by the suggestion', (await dialog.getByTestId('empty-description').count()) === 1, null);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'nd-after-flow-suggest-1440.png') });
  }
  // Feature -> Requirement through its child list (the assistant stays open beside it)
  under = dialog.getByTestId('under-it');
  await under.getByRole('button', { name: /004\.1-01/ }).click();
  await page.waitForTimeout(800);
  const reqText = await dialog.innerText();
  flow.requirementText = reqText.slice(0, 1500);
  check('flow: reached the Requirement', /004\.1-01/.test(reqText), null);
  check('flow: row columns shown', /Verification: Inspection/.test(reqText) && /Status\/owner: Approved \/ Mech Lead/.test(reqText), null);
  const quality = dialog.getByTestId('quality-row');
  flow.requirementSourceHasQuote = /From a table in the source|Source wording/.test(await dialog.innerText());
  check('flow: Source column has no quote', !flow.requirementSourceHasQuote, null);
  const reqNote = dialog.getByRole('button', { name: /add note for the author/i });
  check('flow: Requirement quality line before notes', (await quality.count()) > 0 && (await reqNote.count()) === 1 && (await before(quality, reqNote)), null);
  await reqNote.click();
  const box = dialog.getByLabel('Add a question or note for the author');
  check('flow: note box opens focused', await box.evaluate((el) => el === document.activeElement), null);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'nd-after-flow-requirement-1440.png') });
  // Close (Escape leaves the note box first, then the dialog), and land on this item's row in the tree
  for (let i = 0; i < 3 && (await dialog.isVisible().catch(() => false)); i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
  flow.dialogClosed = !(await dialog.isVisible().catch(() => false));
  flow.focusAfterClose = await page.evaluate(() => {
    const el = document.activeElement;
    return el ? `${el.getAttribute('role') || el.tagName}: ${(el.getAttribute('aria-label') || el.textContent || '').slice(0, 160)}` : null;
  });
  flow.selectedAfterClose = await page.evaluate(() => (document.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent || '').slice(0, 160));
  // Focus goes back to the row the dialog was opened from (as with J / K); the tree's selection follows the last item shown.
  check('flow: back in the tree on its opener row', flow.dialogClosed && /treeitem/.test(flow.focusAfterClose || '') && /Mechanical Requirements/.test(flow.focusAfterClose || ''), flow.focusAfterClose);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'nd-after-flow-tree-1440.png') });
}

// The stand-in model gives no scores, so to see the scored quality row one requirement gets a score in the isolated test database only.
async function scoredRowScreens(page, jobId, out, check) {
  const sql = `update "Job" set "dryRunDiff" = (select jsonb_agg(case when e->>'customerId' = '004.2-01' then e || '{"qualityScore": 82, "qualityCategoryScores": {"Clarity": 100, "Verifiability": 75, "Atomicity": 100}, "qualityConfidence": "high", "groundingScore": 0.9}'::jsonb when e->>'customerId' = '004.2-02' then e || '{"qualityScore": 100, "qualityCategoryScores": {"Clarity": 100, "Verifiability": 100}, "qualityConfidence": "high"}'::jsonb else e end) from jsonb_array_elements("dryRunDiff"::jsonb) e) where id = '${jobId}'`;
  execFileSync('docker', ['exec', 'req2ado-accept-pg', 'psql', '-U', 'req2ado', '-d', 'req2ado', '-c', sql]);
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('[role="tree"]').waitFor({ state: 'visible', timeout: 15000 });
  out.scored = {};
  for (const [width, height] of [[1440, 960], [768, 1024], [375, 812]]) {
    await page.setViewportSize({ width, height });
    for (const cid of ['004.2-01', '004.2-02']) {
      const dialog = await openDetails(page, cid, cid === '004.2-01' ? /004\.2-01|dry mass/i : /004\.2-02|envelope|dimension/i);
      const row = dialog.getByTestId('quality-row');
      out.scored[`${cid}@${width}`] = await row.innerText();
      if (cid === '004.2-01') {
        await row.getByRole('button', { name: /details/i }).click();
        await page.waitForTimeout(400);
        out.scored[`details@${width}`] = (await dialog.getByRole('region', { name: 'Quality details' }).innerText()).slice(0, 600);
        out.overflow[`scored-details@${width}`] = await page.evaluate(() => { const d = document.querySelector('[role="dialog"]'); return [document.documentElement.scrollWidth - document.documentElement.clientWidth, d ? d.scrollWidth - d.clientWidth : -1]; });
        check(`no horizontal overflow scored details@${width}`, out.overflow[`scored-details@${width}`][0] <= 0 && out.overflow[`scored-details@${width}`][1] <= 0, out.overflow[`scored-details@${width}`]);
      }
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `nd-after-scored-${cid}-${width}.png`) });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
    }
  }
  check('scored row: score, band, weakest', /82\/100/.test(out.scored['004.2-01@1440']) && /Solid/.test(out.scored['004.2-01@1440']) && /Weakest: Verifiability 75\/100/.test(out.scored['004.2-01@1440']), out.scored['004.2-01@1440']);
  check('scored row: no weakest at maximum', /100\/100/.test(out.scored['004.2-02@1440']) && !/Weakest/.test(out.scored['004.2-02@1440']), out.scored['004.2-02@1440']);
  await page.getByLabel('Filter by title or customer ID').fill('');
}

async function scenarioVerifyFixes(browser, report) {
  console.log('[verifyFixes] fresh synthetic job: source, tables, text, scores, Node details');
  const out = { checks: {} };
  report.scenarios.verifyFixes = out;
  const check = (name, ok, detail) => {
    out.checks[name] = { ok: !!ok, detail };
  };
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  try {
    await signInAndConfigureModel(page);
    await openStep2(page, path.join(FIXTURE_DIR, 'Node_Details_Spec.docx'), SYS_PROJECT, SYS_AREA);
    const jobId = await startJob(page);
    const job = await waitForDiffReady(page, jobId);
    out.jobId = jobId;
    out.status = job.status;
    const items = job.dryRunDiff || [];
    out.items = items.map((d) => ({
      localId: d.localId, type: d.type, action: d.action, title: d.title, customerId: d.customerId ?? null,
      statement: d.statement ?? null, description: d.description, tableIds: d.tableIds, parentLocalId: d.parentLocalId,
      sourceRef: d.sourceRef ? { blockId: d.sourceRef.blockId, start: d.sourceRef.startOffset, end: d.sourceRef.endOffset, page: d.sourceRef.page, sectionPath: d.sourceRef.sectionPath } : null,
      qualityScore: d.qualityScore ?? null, mappingArtifact: d.mappingArtifact ?? false,
    }));
    const byCid = Object.fromEntries(items.filter((d) => d.customerId).map((d) => [d.customerId, d]));
    const sections = items.filter((d) => d.type !== 'Requirement');
    // Text and identifiers
    for (const cid of ['SCP-01', '004.1-01', '004.1-02', '004.2-01', '004.2-02']) {
      const d = byCid[cid];
      check(`present ${cid}`, !!d, d ? null : Object.keys(byCid));
      if (!d) continue;
      check(`description without ID ${cid}`, !String(d.description || '').trimStart().startsWith(cid), String(d.description || '').slice(0, 140));
      check(`statement intact ${cid}`, typeof d.statement === 'string' && d.statement.length > 0, d.statement);
    }
    check('row columns as lines 004.1-01', /Verification: Inspection/.test(byCid['004.1-01']?.description || '') && /Status\/owner: Approved \/ Mech Lead/.test(byCid['004.1-01']?.description || ''), byCid['004.1-01']?.description);
    for (const cid of ['004.1-01', '004.1-02', '004.2-01', '004.2-02']) check(`no own table ${cid}`, (byCid[cid]?.tableIds || []).length === 0, byCid[cid]?.tableIds);
    check('section titles without numbers', sections.every((s) => !/^\s*\d+(\.\d+)*\.?\s/.test(s.title)), sections.map((s) => s.title));
    const sec = (t) => sections.find((s) => s.title === t && !s.mappingArtifact) || sections.find((s) => s.title === t);
    check('empty description: Mechanical Requirements', (sec('Mechanical Requirements')?.description ?? null) === '', sec('Mechanical Requirements')?.description);
    check('empty description: General and Scope', (sec('General and Scope')?.description ?? null) === '', sec('General and Scope')?.description);
    check('own text kept: Mass, Dimensions and Structure', /Mass and envelope budgets/.test(sec('Mass, Dimensions and Structure')?.description || ''), sec('Mass, Dimensions and Structure')?.description);
    const bridges = items.filter((d) => d.mappingArtifact && d.type === 'Feature');
    check('bridge Feature has no title echo', bridges.length > 0 && bridges.every((b) => (b.description || '') === ''), bridges.map((b) => [b.title, b.description]));
    check('section path keeps numbers', (byCid['004.2-01']?.sourceRef?.sectionPath || []).some((p) => /^4\.2 /.test(p)), byCid['004.2-01']?.sourceRef?.sectionPath);
    // Source evidence through the API the dialog uses
    out.sources = {};
    for (const cid of ['SCP-01', '004.1-01', '004.1-02', '004.2-01', '004.2-02']) {
      const d = byCid[cid];
      if (!d) continue;
      const r = await apiJson(page, `/jobs/${jobId}/diff/${encodeURIComponent(d.localId)}/source`);
      out.sources[cid] = { status: r.status, body: r.json ?? r.text?.slice(0, 400) };
    }
    const srcText = (cid) => JSON.stringify(out.sources[cid]?.body ?? '');
    for (const cid of ['004.1-01', '004.1-02', '004.2-01', '004.2-02']) {
      const others = ['004.1-01', '004.1-02', '004.2-01', '004.2-02'].filter((o) => o !== cid);
      check(`source shows own row ${cid}`, srcText(cid).includes(cid) && !others.some((o) => srcText(cid).includes(o)) && !/synthetic specification covers/.test(srcText(cid)), out.sources[cid]);
    }
    check('source of prose requirement SCP-01', /SCP-01 The subsystem documentation/.test(srcText('SCP-01')), out.sources['SCP-01']);
    // Scores: before/after of a suggested change, and a rescore
    const target = byCid['004.2-01'];
    if (target) {
      const rc = await apiJson(page, `/jobs/${jobId}/diff/${encodeURIComponent(target.localId)}/rewrite-check`, { method: 'POST', body: JSON.stringify({ proposedTitle: target.title, proposedDescription: `${target.description} Verified by weighing.` }) });
      out.rewriteCheck = { status: rc.status, body: rc.json ?? rc.text?.slice(0, 400) };
      check('rewrite-check scores both texts', rc.status < 300 && rc.json && rc.json.before?.score != null && rc.json.after?.score != null, out.rewriteCheck);
      const rs = await apiJson(page, `/jobs/${jobId}/diff/${encodeURIComponent(target.localId)}/rescore`, { method: 'POST', body: JSON.stringify({}) });
      out.rescore = { status: rs.status, body: rs.json ?? rs.text?.slice(0, 400) };
      check('rescore answers', rs.status < 300, out.rescore);
    }
    // Node details, current state: Epic, Feature, Requirement at 1440 and 375
    out.dialogs = {};
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[role="tree"]').waitFor({ state: 'visible', timeout: 15000 });
    const targets = [
      ['epic', 'Mechanical Requirements', /Mechanical Requirements/],
      ['feature', 'General and Scope', /General and Scope/],
      ['requirement', '004.2-01', /004\.2-01|dry mass/i],
    ];
    out.overflow = {};
    for (const [width, height] of [[1440, 960], [768, 1024], [375, 812]]) {
      await page.setViewportSize({ width, height });
      for (const [kind, filterText, rowName] of targets) {
        const dialog = await openDetails(page, filterText, rowName);
        const text = (await dialog.innerText()).replace(/\n{2,}/g, '\n');
        out.dialogs[`${kind}@${width}`] = text.slice(0, 2500);
        out.overflow[`${kind}@${width}`] = await page.evaluate(() => { const d = document.querySelector('[role="dialog"]'); const xs = [document.documentElement.scrollWidth - document.documentElement.clientWidth, d ? d.scrollWidth - d.clientWidth : -1]; for (const el of d ? d.querySelectorAll('*') : []) { if (el.scrollWidth - el.clientWidth > 1 && getComputedStyle(el).overflowX !== 'hidden' && getComputedStyle(el).overflowX !== 'clip' && !/truncate/.test(el.className)) xs.push(`${el.tagName}.${String(el.className).slice(0, 40)}:${el.scrollWidth - el.clientWidth}`); } return xs; });
        if (process.env.ND_PREFIX === 'after') check(`no horizontal overflow ${kind}@${width}`, out.overflow[`${kind}@${width}`][0] <= 0 && out.overflow[`${kind}@${width}`][1] <= 0, out.overflow[`${kind}@${width}`]);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `nd-${process.env.ND_PREFIX || 'before'}-${kind}-${width}.png`) });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden', timeout: 5000 });
      }
    }
    await page.getByLabel('Filter by title or customer ID').fill('');
    if (process.env.ND_PREFIX === 'after') await nodeDetailsFlow(page, out, check);
    if (process.env.ND_PREFIX === 'after') await scoredRowScreens(page, jobId, out, check);
  } finally {
    await context.close();
  }
  out.passed = Object.values(out.checks).every((c) => c.ok);
}


// Launch scenarios (owner mission 2026-12-14), against the isolated stack: an activation scope (STRUCTURE_ENGINE_SCOPE) holds SYS_AREA's
// branch, so SysProject's root is outside it. Every scenario counts the page's own requests (one Start = one POST /jobs, readings asked
// once) and the ADO write calls the recording proxy saw (none from the wizard).
const IN_SCOPE_OTHER = 'SysProject\\System Requirements - SysRS';
const OUT_OF_SCOPE = 'SysProject';
const ADO_WRITES = /create_work_item|update_work_item|link_parent_child|delete|upload/;
function track(page) {
  const seen = { structure: 0, study: 0, rules: 0, submits: [] };
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (r.method() !== 'POST') return;
    if (u.pathname.endsWith('/jobs/preview/structure/stream')) seen.structure += 1;
    else if (u.pathname.endsWith('/jobs/preview/study')) seen.study += 1;
    else if (u.pathname.endsWith('/jobs/preview/rules')) seen.rules += 1;
    else if (/\/jobs$/.test(u.pathname)) seen.submits.push(r.postDataBuffer()?.toString('latin1') || '');
  });
  return seen;
}
const field = (body, name) => {
  const m = body.match(new RegExp(`name="${name}"\\r?\\n\\r?\\n([^\\r\\n]*)`));
  return m ? m[1] : undefined;
};
// What the server made of a Start: the job row's parent and rulebook, and whether the queued job carries the claimed structure reading.
function createdJob(page) {
  const jobId = page.url().match(/\/jobs\/([0-9a-f-]+)/i)[1];
  const [parent, rulebookHash] = psql(`select coalesce("parentWorkItemId"::text, ''), coalesce("fileRulebookHash", '') from "Job" where id = '${jobId}';`).trim().split('|');
  const keys = execFileSync('docker', ['exec', 'req2ado-accept-redis', 'redis-cli', '--scan', '--pattern', `bull:*:${jobId}`]).toString().trim().split('\n').filter(Boolean);
  const data = keys.map((k) => execFileSync('docker', ['exec', 'req2ado-accept-redis', 'redis-cli', 'hget', k, 'data']).toString()).join('');
  return { jobId, parent: parent || null, rulebook: Boolean(rulebookHash), structureReading: data.includes('"structureReading"'), queued: keys.length };
}
async function adoWrites() {
  const stats = await getJson(`${PROXY_URL}/__control/stats`);
  return (stats.calls || []).filter((c) => ADO_WRITES.test(c.op || '')).length;
}
async function startButton(page) {
  return page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('button')).find((x) => /looks right|reading the file|starting/i.test(x.textContent || ''));
    return b ? { text: (b.textContent || '').trim(), disabled: b.disabled } : null;
  });
}
async function pageChecks(page) {
  return page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    dockPosition: getComputedStyle(document.querySelector('[data-dock]')).position,
    waits: document.querySelector('[data-testid="start-waits"]')?.textContent || null,
    engineNote: document.querySelector('[data-testid="engine-change-note"]')?.textContent || null,
    underParent: document.querySelector('[data-testid="build-preview-parent"]')?.textContent || null,
    structureStep: document.querySelector('[data-testid="reading-step-structure"]')?.textContent || null,
  }));
}
async function waitStartOpen(page, timeout = 120000) {
  await page.waitForFunction(() => {
    const b = Array.from(document.querySelectorAll('button')).find((x) => /looks right/i.test(x.textContent || ''));
    return b && !b.disabled;
  }, { timeout });
}

async function scenarioLaunch(browser, report) {
  const out = {};
  report.scenarios.launch = out;
  const fail = [];
  const check = (name, ok, detail) => { out.checks = out.checks || {}; out.checks[name] = { ok: Boolean(ok), detail }; if (!ok) fail.push(name); };
  const parentId = (await mcpCall('ado_create_work_item', { project: SYS_PROJECT, type: 'Epic', fields: { 'System.Title': 'Launch Parent Epic', 'System.Description': 'Synthetic parent', 'System.AreaPath': SYS_AREA } })).id;
  out.parentId = parentId;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  await signInAndConfigureModel(page);
  const shot = (name) => page.screenshot({ path: path.join(SCREENSHOT_DIR, `launch-${name}.png`), fullPage: true });

  // 1. Standalone intake: file in, destination, top-level, Start once.
  {
    const seen = track(page);
    const writes = await adoWrites();
    await openStep2(page, path.join(FIXTURE_DIR, 'Standalone_Spec.docx'), SYS_PROJECT, SYS_AREA);
    await waitStartOpen(page);
    await shot('1-standalone-ready-1440');
    await page.getByRole('button', { name: /looks right/i }).click();
    await page.getByRole('button', { name: /looks right/i }).click({ timeout: 1500 }).catch(() => {}); // a second press must not make a second job
    await page.waitForFunction(() => /^\/jobs\/[0-9a-f-]+$/i.test(location.pathname), { timeout: 30000 });
    await page.waitForTimeout(1500);
    check('1.oneJob', seen.submits.length === 1, seen.submits.length);
    const job1 = createdJob(page);
    check('1.readingSent', job1.structureReading && job1.parent === null, job1);
    check('1.readingsOnce', seen.structure === 1 && seen.rules === 0, { structure: seen.structure, rules: seen.rules, study: seen.study });
    check('1.noAdoWrites', (await adoWrites()) === writes, null);
  }

  // 2 + 3. A slow reading: the parent is looked up and locked while it runs; the area path changes twice inside the same engine.
  {
    await page.waitForTimeout(11000); // the server allows 6 document studies a minute per user
    await postJson(`${STUB_URL}/__control/set-delay`, { msPerKchar: Number(process.env.LAUNCH_SLOW_MS_PER_KCHAR || 400) });
    const seen = track(page);
    const writes = await adoWrites();
    const t0 = Date.now();
    await openStep2(page, path.join(FIXTURE_DIR, 'Large_Review_Spec.docx'), SYS_PROJECT, SYS_AREA);
    await page.getByRole('button', { name: 'Attach under existing parent' }).click();
    await page.getByLabel('Find parent').fill(String(parentId));
    await page.getByTestId('lookup-parent-id-btn').click();
    await page.getByTestId(`select-parent-${parentId}`).click({ timeout: 15000 });
    const during = await pageChecks(page);
    out.parentLockedAfterMs = Date.now() - t0;
    check('2.lockedWhileReading', /reading|part|found|waiting/i.test(during.structureStep || '') && (await page.getByTestId('locked-parent-summary').count()) === 1, during.structureStep);
    check('2.underParentWhileReading', (during.underParent || '').includes(`#${parentId}`), during.underParent);
    const btn = await startButton(page);
    check('2.startHeldWithReason', btn?.disabled && Boolean(during.waits), { btn, waits: during.waits });
    await shot('2-parent-during-reading-1440');
    await selectDestination(page, SYS_PROJECT, IN_SCOPE_OTHER);
    await page.waitForTimeout(1500);
    check('3.parentKeptSameEngine', (await page.getByTestId('locked-parent-summary').count()) === 1, null);
    await selectDestination(page, SYS_PROJECT, SYS_AREA);
    await postJson(`${STUB_URL}/__control/set-delay`, { msPerKchar: null });
    await waitStartOpen(page, 600000);
    out.slowReadingMs = Date.now() - t0;
    const ready = await pageChecks(page);
    check('2.underParentWhenReady', (ready.underParent || '').includes(`#${parentId}`), ready.underParent);
    check('3.noReReadOnDestinationChange', seen.structure === 1 && seen.study <= 1 && seen.rules === 0, { structure: seen.structure, study: seen.study, rules: seen.rules });
    await shot('2-parent-ready-1440');
    await page.getByRole('button', { name: /looks right/i }).click();
    await page.waitForFunction(() => /^\/jobs\/[0-9a-f-]+$/i.test(location.pathname), { timeout: 30000 });
    await page.waitForTimeout(1500);
    check('2.oneJob', seen.submits.length === 1, seen.submits.length);
    const job2 = createdJob(page);
    check('2.parentSubmitted', job2.parent === String(parentId) && job2.structureReading, job2);
    check('2.noAdoWrites', (await adoWrites()) === writes, null);
  }

  // 4. The engine boundary: an area path outside the scope needs the layout reading (asked once, said why); back inside, nothing new;
  //    a job started outside never carries the structure reading.
  {
    await page.waitForTimeout(11000);
    const seen = track(page);
    const writes = await adoWrites();
    await openStep2(page, path.join(FIXTURE_DIR, 'Standalone_Spec.docx'), SYS_PROJECT, SYS_AREA);
    await waitStartOpen(page);
    await selectDestination(page, SYS_PROJECT, OUT_OF_SCOPE);
    await page.getByTestId('engine-change-note').waitFor({ timeout: 15000 });
    const outside = await pageChecks(page);
    check('4.saysWhy', /legacy engine/.test(outside.engineNote || ''), outside.engineNote);
    await waitStartOpen(page);
    await shot('4-engine-boundary-1440');
    await selectDestination(page, SYS_PROJECT, SYS_AREA);
    await page.waitForTimeout(1500);
    const back = await pageChecks(page);
    check('4.saysBack', /Semantic Structure Engine/.test(back.engineNote || ''), back.engineNote);
    await selectDestination(page, SYS_PROJECT, OUT_OF_SCOPE);
    await waitStartOpen(page);
    check('4.onlyMissingReading', seen.structure === 1 && seen.rules === 1, { structure: seen.structure, rules: seen.rules });
    await page.getByRole('button', { name: /looks right/i }).click();
    await page.waitForFunction(() => /^\/jobs\/[0-9a-f-]+$/i.test(location.pathname), { timeout: 30000 });
    await page.waitForTimeout(1500);
    check('4.oneJob', seen.submits.length === 1, seen.submits.length);
    const job4 = createdJob(page);
    check('4.noStaleReading', job4.queued > 0 && !job4.structureReading, job4);
    check('4.noAdoWrites', (await adoWrites()) === writes, null);
  }

  // 6. Widths and the keyboard: 1440 / 768 / 375 while reading and when ready; at 375 the Start bar is in the flow and each reason's action
  //    moves focus to its control.
  {
    await page.waitForTimeout(11000);
    await postJson(`${STUB_URL}/__control/set-delay`, { msPerKchar: 150 });
    out.widths = {};
    await page.goto(`${WEB_URL}/jobs/new`, { waitUntil: 'networkidle' });
    await page.locator('input[type="file"]').setInputFiles(path.join(FIXTURE_DIR, 'Large_Review_Spec.docx'));
    await page.getByRole('button', { name: /check and start/i }).click({ timeout: 20000 });
    await page.getByLabel(/team project/i).waitFor();
    for (const width of [1440, 768, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 });
      await page.waitForTimeout(400);
      out.widths[`${width}-reading`] = await pageChecks(page);
      await shot(`6-reading-${width}`);
    }
    // 375, keyboard only: with "Attach under existing parent" chosen and no parent locked, Tab to "Choose the parent", Enter, and focus
    // lands in the parent picker. (The page remembers the last destination, so the parent is the reason left to fix.)
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole('button', { name: 'Attach under existing parent' }).click();
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    let reached = false;
    for (let i = 0; i < 80 && !reached; i += 1) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate(() => /Choose the (project|area path|parent)/.test(document.activeElement?.textContent || ''));
    }
    check('6.keyboardReachesFix', reached, null);
    if (reached) {
      await page.keyboard.press('Enter');
      const focusedLabel = await page.evaluate(() => `${document.activeElement?.closest('#dest-project, #dest-area, #dest-parent')?.id}:${document.activeElement?.tagName}`);
      check('6.fixMovesFocus', /dest-(project|area|parent):INPUT/.test(focusedLabel || ''), focusedLabel);
      await shot('6-keyboard-fix-375');
    }
    await page.getByRole('button', { name: 'Top-level in area path' }).click();
    {
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await selectDestination(page, SYS_PROJECT, SYS_AREA);
    await postJson(`${STUB_URL}/__control/set-delay`, { msPerKchar: null });
    await waitStartOpen(page, 600000);
    for (const width of [1440, 768, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 });
      await page.waitForTimeout(400);
      out.widths[`${width}-ready`] = await pageChecks(page);
      await shot(`6-ready-${width}`);
      if (width === 375) {
        await page.locator('[data-dock]').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'launch-6-ready-375-end.png') });
      }
    }
    const w = out.widths;
    check('6.noHorizontalOverflow', Object.values(w).every((x) => x.overflowX <= 0), Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v.overflowX])));
    check('6.dockInFlowAt375', w['375-ready'].dockPosition !== 'sticky' && w['1440-ready'].dockPosition === 'sticky', { 375: w['375-ready'].dockPosition, 1440: w['1440-ready'].dockPosition });
  }
  out.consoleErrors = errors;
  await context.close();
  out.passed = fail.length === 0;
  if (fail.length) throw new Error(`launch checks failed: ${fail.join(', ')}`);
}

// Plan S0: what each reader needs outside Python. A case whose dependency is missing where ingestion runs is CONDITIONAL (not run, never
// counted as passed). Probed in the isolated ingestion container when it runs, else on this host (the local venv's readers use the host's).
const READER_DEPENDENCIES = {
  '.doc': ['soffice'],
  '.xls': ['soffice'],
  '.png': ['tesseract'],
  '.jpg': ['tesseract'],
  '.jpeg': ['tesseract'],
  '.tif': ['tesseract'],
  '.tiff': ['tesseract'],
};
// Probed and reported, but not required by the samples (a text PDF reads without them; a scanned one needs both).
const OPTIONAL_DEPENDENCIES = ['pdftoppm'];
const INGESTION_CONTAINER = process.env.INGESTION_CONTAINER || 'req2ado-accept-ingestion';

export function probeReaderDependencies(run = execFileSync) {
  let where = 'host';
  try {
    const state = run('docker', ['inspect', '-f', '{{.State.Running}}', INGESTION_CONTAINER], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (String(state).trim() === 'true') where = `container ${INGESTION_CONTAINER}`;
  } catch { /* no such container: ingestion runs on this host */ }
  const versionArgs = { soffice: ['--version'], tesseract: ['--version'], pdftoppm: ['-v'] };
  const found = {};
  for (const tool of ['soffice', 'tesseract', ...OPTIONAL_DEPENDENCIES]) {
    const argv = where === 'host' ? [tool, ...versionArgs[tool]] : ['docker', 'exec', INGESTION_CONTAINER, tool, ...versionArgs[tool]];
    try {
      // pdftoppm -v prints to stderr and may exit non-zero on old poppler: the binary answering is enough.
      const outText = run(argv[0], argv.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
      found[tool] = { present: true, version: String(outText).split('\n')[0].trim().slice(0, 80) };
    } catch (err) {
      const said = `${err?.stdout || ''}${err?.stderr || ''}`.trim();
      found[tool] = err?.code === 'ENOENT' || /not found|no such file|executable file not found/i.test(said) || !said
        ? { present: false }
        : { present: true, version: said.split('\n')[0].slice(0, 80) };
    }
  }
  return { where, tools: found };
}

const SAMPLE_REQUIREMENTS = [
  'The unit shall operate from 28 V DC.',
  'The unit shall draw no more than 40 W.',
  'The enclosure shall weigh no more than 3 kg.',
  'The enclosure shall be sealed to IP65.',
].sort();

/** One file's verdict: 'passed', 'failed' (with reasons) or 'conditional' (a reader dependency is missing; not run). */
export function formatVerdict(name, res, deps) {
  const ext = path.extname(name).toLowerCase();
  const missing = (READER_DEPENDENCIES[ext] || []).filter((tool) => !deps.tools[tool]?.present);
  if (missing.length) return { verdict: 'conditional', reasons: missing.map((tool) => `${tool} missing (${deps.where})`) };
  const reasons = [];
  if (res.error) reasons.push(`error: ${res.error}`);
  if (res.failedReading) reasons.push(`reading failed: ${res.failedReading}`);
  else if (res.secondsToStart === null || res.secondsToStart === undefined) reasons.push('Start never opened before the deadline');
  // Plan S7: a format passes when its job reaches review with items proposed.
  if (!res.failedReading && res.jobStatus !== undefined && res.jobStatus !== 'diff_ready') reasons.push(`job did not reach review (${res.jobStatus})`);
  if (res.jobStatus === 'diff_ready' && !(res.items > 0)) reasons.push('no items proposed');
  // Plan S7: input/output correctness. Every Sample_* file carries the same content (generate-format-samples.py): two chapters and four
  // coded requirements. Its review must propose exactly those four requirement sentences, under the two chapters, with no code in a title.
  if (/^Sample_/.test(name) && res.jobStatus === 'diff_ready' && Array.isArray(res.tree)) {
    const rows = res.tree.map((line) => { const [type, , , title] = line.split('|'); return { type, title: (title || '').trim() }; });
    const reqs = rows.filter((r) => r.type === 'Requirement').map((r) => r.title).sort();
    const missing = SAMPLE_REQUIREMENTS.filter((t) => !reqs.includes(t));
    const extra = reqs.filter((t) => !SAMPLE_REQUIREMENTS.includes(t));
    if (missing.length) reasons.push(`requirements missing: ${missing.join(' / ')}`);
    if (extra.length) reasons.push(`requirement titles not in the file's requirements: ${extra.join(' / ')}`);
    const chapters = rows.filter((r) => r.type === 'Epic').map((r) => r.title);
    for (const chapter of ['Power Supply', 'Enclosure']) if (!chapters.includes(chapter)) reasons.push(`chapter "${chapter}" is not an Epic (Epics: ${chapters.join(', ') || 'none'})`);
  }
  for (const [width, overflow] of Object.entries(res.overflow || {})) if (overflow > 1) reasons.push(`horizontal overflow ${overflow}px at ${width}`);
  return reasons.length ? { verdict: 'failed', reasons } : { verdict: 'passed', reasons: [] };
}

// Plan S7 / section 6: one job's whole life on the isolated stack, with the stub model. The large document is read in parts after Start; part
// 3 (the part holding the marker) gets two unusable answers, so the job fails there and says so; the page is reloaded mid-run and shows the
// same state; Retry runs the same job again from its kept file and it reaches review. A Start repeated with the same intake key (a lost
// response) returns the first job. A deterministic stub: this proves the flow and the recovery, NOT a real model's readiness.
const LARGE_MARKER = 'QZXMARKERPARTTHREE';
async function jobRow(jobId) {
  const row = psql(`SELECT status, attempt, COALESCE("failureClass",''), COALESCE("failedStage",''), COALESCE(jsonb_array_length("dryRunDiff"),-1), "destinationVersion", COALESCE("parentWorkItemId",-1) FROM "Job" WHERE id = '${jobId}';`).trim();
  const [status, attempt, failureClass, failedStage, items, destinationVersion, parent] = row.split('|');
  return { status, attempt: Number(attempt), failureClass, failedStage, items: Number(items), destinationVersion: Number(destinationVersion), parentWorkItemId: Number(parent) === -1 ? null : Number(parent) };
}

async function stateOf(page) {
  return page.evaluate(() => ({
    // Since the processing-screen update (2026-12-14) a running job shows its phase panel (the reading's part line, or the progress banner's
    // stage line) and the state card only once the job has failed or stopped.
    heading: (
      document.querySelector('[data-testid="job-state-heading"]')?.textContent ||
      document.querySelector('[data-testid="structure-reading-line"]')?.textContent ||
      (document.querySelector('[data-testid="stage-line"]') ? `Running: ${document.querySelector('[data-testid="stage-line"]').textContent}` : '')
    ).trim(),
    lines: Array.from(document.querySelectorAll('[data-testid="job-state"] [role="status"], [data-testid="structure-reading"] [role="status"] p')).map((e) => (e.textContent || '').trim()),
    phases: Array.from(document.querySelectorAll('[data-testid^="job-phase-"]')).map((e) => `${e.getAttribute('data-testid').slice(10)}=${e.getAttribute('data-done')}`),
    // The rail's steps by name (the tabs of "Run phases"), to check the list never changes shape during a run (finding 2026-12-14).
    steps: Array.from(document.querySelectorAll('[role="tablist"][aria-label="Run phases"] [role="tab"]')).map((e) => (e.innerText || '').trim().split('\n')[0].trim()),
    queued: /Queued\. It starts when a slot is free\./.test(document.body.innerText),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  }));
}

async function scenarioJobLifecycle(browser, report) {
  const out = { timeline: [], checks: {} };
  const check = (name, ok, detail) => { out.checks[name] = { ok: Boolean(ok), detail }; if (!ok) console.log(`[lifecycle] CHECK FAILED ${name}: ${JSON.stringify(detail)}`); };
  const file = path.join(OUT, 'large', 'Large_Parts_Spec.docx');
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e).slice(0, 200)));
  await signInAndConfigureModel(page);
  // Part 3 is the third structure call; its re-ask is the fourth (parts are read one after another). Both are unusable.
  await postJson(`${STUB_URL}/__control/unusable-structure-calls`, { from: 3, count: 2 });
  // An instant stub reads every part inside one poll: slowed, the reading's part line is on screen long enough to be seen and reloaded.
  await postJson(`${STUB_URL}/__control/set-delay`, { msPerKchar: Number(process.env.LIFECYCLE_MS_PER_KCHAR || 150) });
  await openStep2(page, file, SYS_PROJECT, SYS_AREA);
  const t0 = Date.now();
  const jobId = await startJob(page);
  out.secondsToJobPage = (Date.now() - t0) / 1000;
  out.jobId = jobId;
  check('Start opened without waiting for a reading (under 10 s)', out.secondsToJobPage < 10, out.secondsToJobPage);
  let reloaded = false;
  let shots = false;
  let last = '';
  const deadline = Date.now() + Number(process.env.LIFECYCLE_DEADLINE_MS || 240000);
  let failedState = null;
  while (Date.now() < deadline) {
    const snap = await stateOf(page);
    const key = JSON.stringify([snap.heading, snap.lines, snap.phases, snap.steps, snap.queued]);
    if (key !== last) { out.timeline.push({ at: ((Date.now() - t0) / 1000).toFixed(1), ...snap }); last = key; }
    if (!shots && /Finding sections and requirements: part \d+ of \d+/.test(snap.heading)) {
      shots = true;
      out.midRun = {};
      // Desktop only (owner, 2026-12-14).
      out.midRun[1440] = await stateOf(page);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'lifecycle-reading-1440.png') });
      check('mid-run: one reading panel, no horizontal overflow at 1440', out.midRun[1440].overflow <= 1 && !out.midRun[1440].heading.startsWith('Running:'), out.midRun[1440]);
    }
    if (!reloaded && /Finding sections and requirements: part [2-9]/.test(snap.heading)) {
      // The job runs in the background: a reload (or leaving and coming back) shows the same job in the same state.
      reloaded = true;
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(1500);
      out.afterReload = await stateOf(page);
      check('after a reload the page shows the job still reading (or past it)', /Finding sections|^Running:|Analysis stopped/.test(out.afterReload.heading) || out.afterReload.queued, out.afterReload);
    }
    if (/^Analysis stopped/.test(snap.heading)) { failedState = snap; break; }
    await page.waitForTimeout(500);
  }
  // The steps are the same from the first frame to the stop: never "Parse" first and "File read" + "Sections" later.
  const stepLists = [...new Set(out.timeline.map((t) => (t.steps || []).join(' > ')).filter(Boolean))];
  out.stepLists = stepLists;
  check('the rail shows one list of steps for the whole run, with the reading as its own step', stepLists.length === 1 && /Sections/.test(stepLists[0] || ''), stepLists);
  check('the forced part failure stops the job, naming part 3', /could not read part 3 of the file/.test(failedState?.heading || ''), failedState?.heading);
  const failedRow = await jobRow(jobId);
  out.failedRow = failedRow;
  check('the job row: failed at structure, structure_read_failed, no tree', failedRow.status === 'failed' && failedRow.failedStage === 'structure' && failedRow.failureClass === 'structure_read_failed' && failedRow.items <= 0, failedRow);
  const failedText = await page.locator('[data-testid="job-state"]').innerText();
  check('says what was kept and what was not', /Kept: the file\./.test(failedText) && /No tree was built\./.test(failedText), failedText.slice(0, 400));
  const readingTotal = (out.timeline.map((t) => t.heading.match(/part \d+ of (\d+)/)).filter(Boolean).at(-1) || [])[1];
  out.parts = Number(readingTotal || 0);
  check('the reading was in about six parts', out.parts >= 5 && out.parts <= 8, out.parts);
  {
    const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('failed state: no horizontal overflow at 1440', ov <= 1, ov);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'lifecycle-failed-1440.png') });
  }
  // Retry: the same job, attempt 2, from the kept file. The marker's two unusable answers are used up, so it reads cleanly now.
  await page.getByRole('button', { name: 'Retry reading' }).click();
  const retryDeadline = Date.now() + Number(process.env.LIFECYCLE_DEADLINE_MS || 240000);
  let done = null;
  let reloadedInRetry = false;
  while (Date.now() < retryDeadline) {
    const row = await jobRow(jobId);
    if (['diff_ready', 'failed'].includes(row.status) && row.attempt === 2) { done = row; break; }
    const snap = await stateOf(page);
    if (!reloadedInRetry && /Finding sections and requirements: part [3-9]/.test(snap.heading)) {
      // A reload while the reading runs: the same job, still reading, the progress taken up again from the server.
      reloadedInRetry = true;
      const tReload = Date.now();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[data-testid="job-state-heading"], [data-testid="structure-reading-line"], [data-testid="stage-line"], [data-testid="tree-tab"], [role="tablist"]').first().waitFor({ timeout: 10000 }).catch(() => {});
      const firstFrame = await stateOf(page);
      // The first frame is built from the job row alone; the event stream then replays the current stage and the reading's progress.
      await page.waitForFunction(() => /Finding sections and requirements: part \d+ of \d+/.test(document.querySelector('[data-testid="structure-reading-line"]')?.textContent || '') || Boolean(document.querySelector('[data-testid="stage-line"]')), null, { timeout: 5000 }).catch(() => {});
      out.reloadDuringReading = { ...(await stateOf(page)), firstFrame, secondsToState: (Date.now() - tReload) / 1000 };
      if (!out.reloadDuringReading.heading) await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'lifecycle-reload-empty.png'), fullPage: true });
      check('the first frame after a reload already says the file is being read (from the job row)', /^Finding sections and requirements/.test(firstFrame.heading), firstFrame);
      check('a reload during the reading shows the job still reading, with its progress', /Finding sections and requirements: part \d+ of \d+|^Running:/.test(out.reloadDuringReading.heading), out.reloadDuringReading);
    }
    const key = JSON.stringify([snap.heading, snap.lines, snap.phases, snap.queued]);
    if (key !== last) { out.timeline.push({ at: ((Date.now() - t0) / 1000).toFixed(1), ...snap }); last = key; }
    await page.waitForTimeout(700);
  }
  await postJson(`${STUB_URL}/__control/set-delay`, { msPerKchar: null });
  out.retryRow = done;
  check('Retry reaches review on the same job as attempt 2', done?.status === 'diff_ready' && done.attempt === 2 && done.items > 0, done);
  const audit = psql(`SELECT message FROM "AuditEntry" WHERE "jobId" = '${jobId}' ORDER BY "createdAt";`).trim().split('\n');
  check('the audit names the retry', audit.some((m) => m === 'Retry: attempt 2'), audit.slice(-8));
  // What the review proposes for this document: 12 chapters, 20 coded requirements each.
  const counts = psql(`SELECT e->>'type', count(*) FROM "Job" j, jsonb_array_elements(j."dryRunDiff") e WHERE j.id = '${jobId}' GROUP BY 1 ORDER BY 1;`).trim();
  out.itemCounts = counts;
  const requirements = Number((counts.split('\n').find((l) => l.startsWith('Requirement|')) || 'x|0').split('|')[1]);
  check('every coded requirement of the document is proposed (240)', requirements === 240, counts);
  const codeTitles = Number(psql(`SELECT count(*) FROM "Job" j, jsonb_array_elements(j."dryRunDiff") e WHERE j.id = '${jobId}' AND e->>'title' ~ '^SUB[0-9]+-[0-9]+';`).trim());
  check('no item title starts with its source code', codeTitles === 0, codeTitles);
  check('a reload happened during the retried reading', reloadedInRetry, reloadedInRetry);
  // The tree as proposed (Epics and Features with their parents), for the hierarchy rule: the file's own tree is the output tree.
  out.containers = psql(`SELECT e->>'type', e->>'localId', COALESCE(e->>'parentLocalId','-'), e->>'title' FROM "Job" j, jsonb_array_elements(j."dryRunDiff") e WHERE j.id = '${jobId}' AND e->>'type' <> 'Requirement' ORDER BY ord;`.replace('ORDER BY ord', '')).trim().split('\n').slice(0, 30);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  // Plan S8: the review header says where the items land and what is proposed, at every supported width.
  out.review = {};
  for (const width of [1440]) {
    out.review[width] = await page.evaluate(() => ({
      counts: (document.querySelector('[data-testid="review-counts"]')?.textContent || '').trim(),
      destination: (document.querySelector('[data-testid="destination-bar"], [data-testid="destination-parent"]')?.textContent || '').trim(),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      changeDestination: Boolean(document.querySelector('[data-testid="change-destination"]')),
    }));
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `lifecycle-review-${width}.png`), fullPage: false });
    check(`review header: no horizontal overflow at ${width}`, out.review[width].overflow <= 1, out.review[width].overflow);
  }
  // Header wording since f88c9e34 (one set of numbers, utils/reviewTotals): "<total> proposed: <n> to create (<per type>) · ...".
  check('review header counts what is proposed', out.review[1440].counts === '264 proposed: 264 to create (12 Epics · 12 Features · 240 Requirements)' || /^\d+ proposed: \d+ to create \(\d+ Epics? · \d+ Features? · 240 Requirements\)/.test(out.review[1440].counts), out.review[1440].counts);
  // Plan S6 in the browser: a new parent in review changes the destination version and keeps the review (no reading again).
  if (out.review[1440].changeDestination) {
    await page.getByTestId('change-destination').click();
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await page.waitForTimeout(600); // the dialog grows from its button: shot once it has opened
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'lifecycle-destination-dialog-1440.png') });
    out.destinationDialog = await page.getByRole('dialog').innerText();
    check('in review the area path is fixed and says why', /In review it is fixed, because the duplicate check was made for it\./.test(out.destinationDialog), out.destinationDialog.slice(0, 300));
    await page.keyboard.press('Escape');
  } else {
    check('the review offers to change where the items land', false, out.review[1440]);
  }
  // A lost response: the same intake key sent twice returns the same job.
  const key = `accept-${crypto.randomUUID()}`;
  const send = () => page.evaluate(async ({ k, area, project }) => {
    const form = new FormData();
    form.append('file', new File(['# T\n\n## 1 Power\n\nPWR-01 The unit shall operate from 28 V DC.\n'], 'lost-response.md', { type: 'text/markdown' }));
    form.append('areaPath', area); form.append('adoProject', project); form.append('mode', 'baseline'); form.append('intakeKey', k);
    const res = await fetch('/api/jobs', { method: 'POST', body: form, credentials: 'include' });
    return { status: res.status, json: await res.json().catch(() => null) };
  }, { k: key, area: SYS_AREA, project: SYS_PROJECT });
  const first = await send();
  const second = await send();
  out.lostResponse = { first, second };
  const jobs = Number(psql(`SELECT count(*) FROM "Job" WHERE "intakeKey" = '${key}';`).trim());
  check('a repeated Start with the same intake key returns the same job, and only one exists', first.json?.jobId && first.json.jobId === second.json?.jobId && jobs === 1, { first, second, jobs });
  out.consoleErrors = consoleErrors;
  check('no page errors', consoleErrors.length === 0, consoleErrors);
  await context.close();
  out.passed = Object.values(out.checks).every((c) => c.ok);
  report.scenarios.jobLifecycle = out;
  console.log(`[lifecycle] ${out.passed ? 'PASSED' : 'FAILED'}: ${Object.entries(out.checks).filter(([, c]) => !c.ok).map(([n]) => n).join('; ')}`);
  if (!out.passed) throw new Error(`lifecycle checks failed: ${Object.entries(out.checks).filter(([, c]) => !c.ok).map(([n]) => n).join('; ')}`);
}

// The new-job page, for one small sample of every supported format: what it says while it reads (a timeline of every status line and the Start
// button), what it shows when ready (the tree preview, the study panel, the card), and the page-wide checks (overflow, em dashes, console).
async function scenarioWizardFormats(browser, report) {
  const dir = process.env.FORMATS_DIR || path.join(OUT, 'formats');
  const only = (process.env.FORMATS || '').split(',').filter(Boolean);
  const files = fs.readdirSync(dir).filter((f) => !f.startsWith('.') && (only.length === 0 || only.includes(f))).sort().map((f) => path.join(dir, f));
  // Self-test (plan S0): a file no reader can open must come out as a failed case and fail the scenario.
  if (process.env.FORMATS_INJECT_FAILURE === '1') {
    const injected = path.join(OUT, 'formats-injected');
    fs.mkdirSync(injected, { recursive: true });
    const broken = path.join(injected, 'Injected_Broken.docx');
    fs.writeFileSync(broken, Buffer.from('this is not a zip archive, so no Word reader can open it\n'));
    files.push(broken);
  }
  const deps = probeReaderDependencies();
  console.log(`[formats] reader dependencies (${deps.where}): ${Object.entries(deps.tools).map(([t, v]) => `${t}=${v.present ? 'yes' : 'MISSING'}`).join(' ')}`);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
  page.on('pageerror', (e) => consoleErrors.push(String(e).slice(0, 200)));
  await signInAndConfigureModel(page);
  const out = { dependencies: deps, files: {} };
  let ran = 0;
  for (const filePath of files) {
    const name = path.basename(filePath);
    const precheck = formatVerdict(name, {}, deps);
    if (precheck.verdict === 'conditional') {
      out.files[name] = { verdict: 'conditional', reasons: precheck.reasons };
      console.log(`[formats] ${name}: CONDITIONAL (${precheck.reasons.join('; ')})`);
      continue;
    }
    const index = ran++;
    // The server allows 6 document studies a minute per user: spaced out, so no file meets that limit.
    if (index > 0) await page.waitForTimeout(Number(process.env.FORMAT_PAUSE_MS || 11000));
    const res = { timeline: [], errorsBefore: consoleErrors.length };
    const t0 = Date.now();
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      // Plan S0 evidence: this file's structure reading gets two unusable answers (first try and the re-ask), so it fails for real.
      if (name === process.env.FORMATS_FORCE_READ_FAILURE) await postJson(`${STUB_URL}/__control/unusable-next-structure`, { count: 2 });
      await openStep2(page, filePath, SYS_PROJECT, SYS_AREA);
      if (index === 0) {
        // Plan S5 layout: the one setup screen (destination with state and iteration, the parent finder), at every supported width.
        res.setup = {};
        for (const width of [1440, 768, 375]) {
          await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 });
          await page.waitForTimeout(300);
          res.setup[width] = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth - window.innerWidth }));
          await page.screenshot({ path: path.join(SCREENSHOT_DIR, `setup-${width}.png`), fullPage: true });
          if (res.setup[width].overflow > 1) res.overflow = { ...(res.overflow || {}), [`setup@${width}`]: res.setup[width].overflow };
        }
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      // Plan S7: Start waits only for the file to be opened (no reading before Start); the job reads it in the background.
      const tStart = Date.now();
      const jobId = await startJob(page);
      res.secondsToStart = (Date.now() - tStart) / 1000;
      res.jobId = jobId;
      let last = '';
      let midShots = false;
      let row = null;
      const deadline = Date.now() + Number(process.env.FORMAT_DEADLINE_MS || 150000);
      while (Date.now() < deadline) {
        row = await jobRow(jobId);
        const snap = await stateOf(page);
        const key = JSON.stringify([row.status, snap.heading, snap.lines, snap.phases]);
        if (key !== last) { res.timeline.push({ at: ((Date.now() - t0) / 1000).toFixed(1), status: row.status, ...snap }); last = key; }
        if (!midShots && /Finding sections and requirements: part/.test(snap.heading)) {
          midShots = true;
          res.midReading = {};
          for (const width of [1440, 768, 375]) {
            await page.setViewportSize({ width, height: width === 375 ? 812 : 1000 });
            await page.waitForTimeout(250);
            res.midReading[width] = await stateOf(page);
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, `fmt-midreading-${name}-${width}.png`), fullPage: width !== 1440 });
          }
          await page.setViewportSize({ width: 1440, height: 1000 });
        }
        if (['diff_ready', 'failed'].includes(row.status)) {
          if (row.status === 'failed') res.failedReading = snap.heading || row.failureClass || 'failed';
          break;
        }
        await page.waitForTimeout(700);
      }
      res.jobStatus = row?.status;
      res.items = row?.items;
      // The proposed tree (type, parent, title), to compare formats that carry the same content.
      res.tree = psql(`SELECT e->>'type', e->>'localId', COALESCE(e->>'parentLocalId','-'), left(e->>'title', 60) FROM "Job" j, jsonb_array_elements(j."dryRunDiff") e WHERE j.id = '${jobId}';`).trim().split('\n');
      res.failureClass = row?.failureClass;
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(1200);
      res.ready = await page.evaluate(() => {
        const text = document.body.innerText;
        return {
          stateHeading: (document.querySelector('[data-testid="job-state-heading"]')?.textContent || '').trim(),
          emDashes: (text.match(/—/g) || []).length,
          words: text.split(/\s+/).filter(Boolean).length,
        };
      });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `fmt-ready-${name}-1440.png`), fullPage: true });
      res.overflow = res.overflow || {};
      for (const w of [768, 375]) {
        await page.setViewportSize({ width: w, height: 900 });
        await page.waitForTimeout(250);
        res.overflow[w] = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `fmt-ready-${name}-${w}.png`), fullPage: true });
      }
    } catch (err) {
      res.error = String(err.message || err).slice(0, 300);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `fmt-error-${name}.png`), fullPage: true }).catch(() => {});
    }
    res.consoleErrors = consoleErrors.slice(res.errorsBefore);
    delete res.errorsBefore;
    Object.assign(res, formatVerdict(name, res, deps));
    out.files[name] = res;
    console.log(`[formats] ${name}: ${res.verdict.toUpperCase()}${res.reasons.length ? ` (${res.reasons.join('; ')})` : ''}, Start after ${res.secondsToStart}s, job ${res.jobStatus}, items ${res.items}`);
  }
  await context.close();
  const by = (v) => Object.entries(out.files).filter(([, r]) => r.verdict === v).map(([n]) => n);
  out.failed = by('failed');
  out.conditional = by('conditional');
  out.passedFiles = by('passed');
  out.passed = out.failed.length === 0;
  report.scenarios.wizardFormats = out;
  console.log(`[formats] passed ${out.passedFiles.length}, failed ${out.failed.length}, conditional ${out.conditional.length}`);
  if (out.failed.length) throw new Error(`format cases failed: ${out.failed.map((n) => `${n} (${out.files[n].reasons.join('; ')})`).join(', ')}`);
}


// Real-model verification (owner approval 2026-12-14): the application's own path (POST /jobs, as Start sends it) to review, one job at a
// time, on whatever model the stack is wired to. Each case is checked against a truth defined here from the generator's specification,
// not from the product's output. Timings come from the job row and its phase markers.
const SAMPLE_TRUTH = {
  epics: ['Power Supply', 'Enclosure'],
  features: [],
  requirements: { 'PWR-01': 'The unit shall operate from 28 V DC.', 'PWR-02': 'The unit shall draw no more than 40 W.', 'ENC-01': 'The enclosure shall weigh no more than 3 kg.', 'ENC-02': 'The enclosure shall be sealed to IP65.' },
};
function largeReviewTruth() {
  const epics = []; const features = []; const requirements = {}; const featureOf = {}; const epicOf = {};
  for (let b = 1; b <= 5; b++) {
    epics.push(`Subsystem Branch ${b} Specifications`);
    for (let s = 1; s <= 4; s++) {
      features.push(`Module Group ${b}.${s}`);
      for (let r = 1; r <= 10; r++) {
        let code = `SYS-${b}${s}-${String(r).padStart(2, '0')}`;
        if (b === 1 && s === 2 && r === 7) code = 'SYS-0007';
        else if (b === 4 && s === 2 && r === 1) code = 'SYS-04.2/A-01';
        requirements[code] = null;
        featureOf[code] = `Module Group ${b}.${s}`;
        epicOf[code] = `Subsystem Branch ${b} Specifications`;
      }
    }
  }
  return { epics, features, requirements, featureOf, epicOf };
}
function largePartsTruth() {
  const epics = []; const requirements = {};
  const epicOf = {};
  for (let c = 1; c <= 12; c++) { epics.push(`Subsystem ${c}`); for (let n = 1; n <= 20; n++) { requirements[`SUB${c}-${String(n).padStart(3, '0')}`] = null; epicOf[`SUB${c}-${String(n).padStart(3, '0')}`] = `Subsystem ${c}`; } }
  return { epics, features: [], requirements, epicOf };
}
function truthFor(file) {
  const base = path.basename(file);
  if (base === 'Large_Review_Spec.docx') return largeReviewTruth();
  if (base === 'Large_Parts_Spec.docx') return largePartsTruth();
  if (/^Sample_/.test(base)) return SAMPLE_TRUTH;
  const side = file.replace(/\.[^.]+$/, '.truth.json');
  return fs.existsSync(side) ? JSON.parse(fs.readFileSync(side, 'utf8')) : null;
}
const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
export function compareToTruth(diff, truth) {
  const created = diff.filter((d) => d.action !== 'dedup_skip');
  const byType = (t) => created.filter((d) => d.type === t);
  const epics = byType('Epic'); const features = byType('Feature'); const reqs = byType('Requirement');
  const ids = reqs.map((r) => r.customerId).filter(Boolean);
  const want = Object.keys(truth.requirements);
  const counts = {}; for (const id of ids) counts[id] = (counts[id] || 0) + 1;
  const missing = want.filter((id) => !counts[id]);
  const duplicated = Object.keys(counts).filter((id) => counts[id] > 1);
  const invented = Object.keys(counts).filter((id) => !want.includes(id));
  const noId = reqs.filter((r) => !r.customerId).map((r) => r.title);
  const wrongText = want.filter((id) => truth.requirements[id] && counts[id]).filter((id) => {
    const r = reqs.find((x) => x.customerId === id); return norm(r.title) !== norm(truth.requirements[id]) && !norm(r.description || '').includes(norm(truth.requirements[id]));
  });
  const epicTitles = epics.map((e) => e.title);
  const missingEpics = truth.epics.filter((t) => !epicTitles.some((x) => norm(x) === norm(t)));
  const featureTitles = features.map((f) => f.title);
  const sourceFeatures = features.filter((f) => !String(f.localId).startsWith('synth_'));
  const synthFeatures = features.filter((f) => String(f.localId).startsWith('synth_'));
  const missingFeatures = truth.features.filter((t) => !featureTitles.some((x) => norm(x) === norm(t)));
  // Each requirement under its own Feature and Epic, where the truth says which (a right count can hide a wrong place).
  const byLocal = new Map(created.map((d) => [d.localId, d]));
  const epicAbove = (d) => { let p = byLocal.get(d.parentLocalId); while (p && p.type !== 'Epic') p = byLocal.get(p.parentLocalId); return p?.title; };
  const wrongFeature = truth.featureOf ? reqs.filter((r) => r.customerId && truth.featureOf[r.customerId] && norm(byLocal.get(r.parentLocalId)?.title) !== norm(truth.featureOf[r.customerId])).map((r) => r.customerId) : [];
  const wrongEpic = truth.epicOf ? reqs.filter((r) => r.customerId && truth.epicOf[r.customerId] && norm(epicAbove(r)) !== norm(truth.epicOf[r.customerId])).map((r) => r.customerId) : [];
  // The item's own ID or a leading code/section number in its title (a standard the statement cites, such as MIL-DTL-38999, is its text).
  const codeInTitle = created.filter((d) => /^[A-Z]{2,}\d*-\d/.test(d.title || '') || /^\d+(\.\d+)*\s/.test(d.title || '') || (d.customerId && String(d.title || '').includes(d.customerId))).map((d) => d.title);
  // Every Requirement's chain reaches an Epic through a Feature (the hierarchy rule); only Epics are roots.
  const byId = new Map(created.map((d) => [d.localId, d]));
  const roots = created.filter((d) => !d.parentLocalId || !byId.has(d.parentLocalId));
  const badRoots = roots.filter((d) => d.type !== 'Epic').map((d) => `${d.type}:${d.title}`);
  return {
    counts: { epics: epics.length, features: features.length, sourceFeatures: sourceFeatures.length, syntheticFeatures: synthFeatures.length, requirements: reqs.length, skippedAsDuplicate: diff.length - created.length },
    expected: { epics: truth.epics.length, features: truth.features.length, requirements: want.length },
    missing, duplicated, invented, requirementsWithoutId: noId.length, wrongText, missingEpics, missingFeatures, wrongFeature: wrongFeature.slice(0, 20), wrongFeatureCount: wrongFeature.length, wrongEpic: wrongEpic.slice(0, 20), codeInTitle: codeInTitle.slice(0, 10), badRoots: badRoots.slice(0, 10),
    synthetic: synthFeatures.map((f) => f.title).slice(0, 20),
    ok: wrongFeature.length === 0 && wrongEpic.length === 0 && missing.length === 0 && duplicated.length === 0 && invented.length === 0 && noId.length === 0 && wrongText.length === 0 && missingEpics.length === 0 && missingFeatures.length === 0 && reqs.length === want.length && badRoots.length === 0 && codeInTitle.length === 0,
  };
}
// The database stores UTC without a zone mark: read it as UTC, never as this machine's local time.
const ts = (v) => (v ? new Date(/[zZ]$|[+-]\d\d:?\d\d$/.test(String(v)) ? String(v) : `${String(v).replace(' ', 'T')}Z`).getTime() : null);
const secs = (a, b) => (a !== null && b !== null ? Math.round((b - a) / 100) / 10 : null);
async function scenarioRealModel(browser, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const out = (report.scenarios.realModel = report.scenarios.realModel || { cases: {} });
  await signInAndConfigureModel(page);
  const cases = (process.env.REAL_CASES || '').split(',').filter(Boolean);
  const deadlineMs = Number(process.env.REAL_CASE_TIMEOUT_S || 2400) * 1000;
  for (const file of cases) {
    const name = path.basename(file);
    const res = { file: name };
    out.cases[name] = res; report.save?.();
    const callsBefore = (await getJson(`${STUB_URL}/__control/upstream-calls`).catch(() => ({ calls: [] }))).calls?.length || 0;
    try {
      const bytes = fs.readFileSync(file).toString('base64');
      const sent = await page.evaluate(async ({ b64, n, area, project, mode }) => {
        const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const form = new FormData();
        form.append('file', new File([bin], n)); form.append('areaPath', area); form.append('adoProject', project); form.append('mode', mode);
        form.append('intakeKey', crypto.randomUUID());
        const r = await fetch('/api/jobs', { method: 'POST', body: form, credentials: 'include' });
        return { status: r.status, json: await r.json().catch(() => null) };
      }, { b64: bytes, n: name, area: SYS_AREA, project: SYS_PROJECT, mode: process.env.REAL_MODE || 'baseline' });
      const jobId = sent.json?.jobId;
      if (!jobId) throw new Error(`Start refused: ${JSON.stringify(sent)}`);
      res.jobId = jobId;
      const t0 = Date.now(); let row = null;
      while (Date.now() - t0 < deadlineMs) {
        row = JSON.parse(psql(`SELECT row_to_json(j) FROM (SELECT status, attempt, model, "createdAt", "startedAt", "diffReadyAt", "failureClass", "failedStage", "failureMessage" FROM "Job" WHERE id='${jobId}') j;`).trim() || 'null');
        if (row && ['diff_ready', 'failed', 'cancelled'].includes(row.status)) break;
        await new Promise((r) => setTimeout(r, 5000));
      }
      const phases = psql(`SELECT phase || '|' || attempt || '|' || status || '|' || "finishedAt" FROM "JobPhase" WHERE "jobId"='${jobId}' ORDER BY "finishedAt";`).trim().split('\n').filter(Boolean).map((l) => { const [phase, attempt, status, at] = l.split('|'); return { phase, attempt: Number(attempt), status, at }; });
      const done = (p) => ts(phases.filter((x) => x.phase === p && x.status === 'done').pop()?.at ?? null);
      const created = ts(row?.createdAt); const started = ts(row?.startedAt); const ready = ts(row?.diffReadyAt);
      res.status = row?.status; res.attempt = row?.attempt; res.model = row?.model; res.failure = row?.status === 'failed' ? { class: row.failureClass, stage: row.failedStage, reason: row.failureMessage } : null;
      res.timings = {
        queueWait: secs(created, started), parse: secs(started, done('parse')), structure: secs(done('parse'), done('structure')),
        treeAndChecks: secs(done('structure'), ready), total: secs(created, ready ?? (row?.status === 'failed' ? Date.now() : null)),
      };
      res.phases = phases;
      if (row?.status === 'diff_ready') {
        const job = (await apiJson(page, `/jobs/${jobId}`)).json;
        const truth = truthFor(file);
        res.items = job.dryRunDiff.length;
        res.truth = truth ? compareToTruth(job.dryRunDiff, truth) : null;
        res.tree = job.dryRunDiff.filter((d) => d.type !== 'Requirement').map((d) => `${d.type}|${d.localId}|${d.parentLocalId}|${d.title}`).slice(0, 80);
      } else if (!row || !['failed', 'cancelled'].includes(row.status)) {
        res.status = `timeout (${row?.status})`;
      }
      // The reading log line per part (category and problem codes only; no text).
      res.readingLog = execFileSync('bash', ['-c', `grep -h "structure reading" "${process.env.ACCEPT_LOG_DIR || path.join(OUT, 'logs')}/ingestion.log" | grep -v "^$" | tail -5 || true`]).toString().trim().split('\n').slice(-5);
    } catch (err) {
      res.error = String(err.message || err);
    }
    const calls = ((await getJson(`${STUB_URL}/__control/upstream-calls`).catch(() => ({ calls: [] }))).calls || []).slice(callsBefore);
    const bySchema = {};
    for (const c of calls) { const k = c.schema || '(none)'; bySchema[k] = bySchema[k] || { n: 0, ms: 0, maxMs: 0, failed: 0 }; bySchema[k].n++; bySchema[k].ms += c.ms; bySchema[k].maxMs = Math.max(bySchema[k].maxMs, c.ms); if (c.status !== 200) bySchema[k].failed++; }
    res.modelCalls = { count: calls.length, seconds: Math.round(calls.reduce((a, c) => a + c.ms, 0) / 1000), bySchema };
    console.log(`[real] ${name}: ${res.status} model=${res.model} total=${res.timings?.total}s structure=${res.timings?.structure}s truth=${res.truth ? (res.truth.ok ? 'OK' : 'MISMATCH') : 'n/a'} ${res.truth ? JSON.stringify(res.truth.counts) : ''} ${res.failure ? JSON.stringify(res.failure) : ''}`);
    report.save?.();
  }
  await context.close();
  out.passed = Object.values(out.cases).every((c) => c.status === 'diff_ready' && (c.truth === null || c.truth?.ok));
  if (!out.passed) throw new Error('real-model cases did not all match their truth');
}


// Customer-shaped acceptance (owner, 2026-12-14; synthetic data only): Mechanical_Requirements.docx into
// SysRS\TECHNICAL DESCRIPTION under an existing subsystem Epic, with sibling Epics, a same-name decoy, an item of a type that cannot be a
// parent and a deleted ID. The parent is found and confirmed by identity and ancestry; a wrong parent chosen at setup is corrected while the
// job runs (the reading is kept); the review is checked against the fixture's truth file; the write is interrupted twice (a failed create,
// a lost link response) and finished; every created item and link is read back from the mock Azure DevOps.
async function scenarioCustomerShaped(browser, report) {
  const file = process.env.CUSTOMER_FIXTURE || path.join(OUT, 'customer', 'Mechanical_Requirements.docx');
  const truth = JSON.parse(fs.readFileSync(file.replace(/\.docx$/, '.truth.json'), 'utf8'));
  const out = { checks: {} };
  report.scenarios.customerShaped = out;
  const check = (name, ok, detail) => { out.checks[name] = { ok: Boolean(ok), detail }; if (!ok) console.log(`[customer] CHECK FAILED ${name}: ${JSON.stringify(detail).slice(0, 400)}`); };
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  try {
    await signInAndConfigureModel(page);
    const make = async (type, title, area) => (await mcpCall('ado_create_work_item', { project: SYS_PROJECT, type, fields: { 'System.Title': title, 'System.Description': 'Seeded', 'System.AreaPath': area } })).id;
    const subsystem = await make('Epic', '[SUBSYSTEM] Radar Subsystem', SYS_AREA);
    const electrical = await make('Epic', 'Electrical_Requirements', SYS_AREA);
    const software = await make('Epic', 'Software_Requirements', SYS_AREA);
    await mcpCall('ado_link_parent_child', { childId: electrical, parentId: subsystem });
    await mcpCall('ado_link_parent_child', { childId: software, parentId: subsystem });
    const decoy = await make('Epic', 'Mechanical_Requirements', OUT_OF_SCOPE); // same name as the file, another area path
    const sameTitle = await make('Epic', '[SUBSYSTEM] Radar Subsystem', IN_SCOPE_OTHER); // same title, another area path
    const wrongType = await make('Requirement', 'Radar bracket torque', SYS_AREA);
    const deleted = 987654;
    out.seeded = { subsystem, electrical, software, decoy, sameTitle, wrongType, deleted };
    const writesBefore = (await adoWrites());

    await openStep2(page, file, SYS_PROJECT, SYS_AREA);
    await page.getByTestId('parent-work-item-picker').waitFor({ state: 'visible', timeout: 20000 });
    const manual = page.getByRole('button', { name: 'Attach under existing parent' });
    if (await manual.isVisible().catch(() => false)) await manual.click();
    // 1. The filename suggestion: the same-name decoy is in another area path, so nothing is picked for the operator.
    const suggestion = page.locator('[data-testid^="parent-suggestion-"]').first();
    await suggestion.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
    out.filenameSuggestion = { id: await suggestion.getAttribute('data-testid').catch(() => null), text: (await suggestion.innerText().catch(() => '')).replace(/\s+/g, ' ') };
    check('filename suggestion never picks the same-name decoy from another area path', out.filenameSuggestion.id !== 'parent-suggestion-single' && !(await page.getByTestId('locked-parent-summary').isVisible().catch(() => false)), out.filenameSuggestion);
    const find = async (text) => {
      await page.getByLabel('Find parent').fill(String(text));
      await page.getByTestId('lookup-parent-id-btn').click();
      await page.waitForTimeout(1200);
      return (await page.getByTestId('parent-work-item-picker').innerText()).replace(/\s+/g, ' ');
    };
    // 2. A work item of a type that cannot be a parent, and a deleted one: said, never selectable.
    out.wrongType = await find(wrongType);
    check('an item of the wrong type cannot be chosen as the parent', !(await page.getByTestId(`select-parent-${wrongType}`).isEnabled().catch(() => false)), out.wrongType.slice(0, 400));
    out.deleted = await find(deleted);
    check('a deleted or unknown ID is reported, nothing chosen', !(await page.getByTestId(`select-parent-${deleted}`).isVisible().catch(() => false)) && /not found|no work item|does not exist|could not find/i.test(out.deleted), out.deleted.slice(0, 400));
    // 3. Title words: the same title in two area paths. Only the one in this area path is offered, with its ancestry.
    out.titleSearch = await find('Radar Subsystem');
    check('the in-scope subsystem is offered by title', await page.getByTestId(`select-parent-${subsystem}`).isVisible().catch(() => false), out.titleSearch.slice(0, 500));
    check('the same-title Epic in another area path is not offered', !(await page.getByTestId(`select-parent-${sameTitle}`).isVisible().catch(() => false)), out.titleSearch.slice(0, 500));
    // 4. Setup chooses the sibling Epic by mistake; corrected while the job runs (below).
    await find(electrical);
    await page.getByTestId(`select-parent-${electrical}`).click();
    await page.getByTestId('locked-parent-summary').waitFor({ state: 'visible', timeout: 10000 });
    out.setupParent = (await page.getByTestId('locked-parent-summary').innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'customer-setup-1440.png') });
    const jobId = await startJob(page);
    out.jobId = jobId;
    // 5. While it runs: the parent changes to the subsystem, confirmed by its identity and ancestry. The file is not read again.
    await page.getByTestId('change-destination').waitFor({ state: 'visible', timeout: 30000 });
    const rowBefore = await jobRow(jobId);
    await page.getByTestId('change-destination').click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });
    const dm = dialog.getByRole('button', { name: 'Attach under existing parent' });
    if (await dm.isVisible().catch(() => false)) await dm.click();
    // The dialog opens on the parent chosen at setup, locked; replacing it starts from "Change parent".
    const changeParent = dialog.getByRole('button', { name: 'Change parent' });
    if (await changeParent.isVisible().catch(() => false)) await changeParent.click();
    await dialog.getByLabel('Find parent').fill(String(subsystem));
    await dialog.getByTestId('lookup-parent-id-btn').click();
    await dialog.getByTestId(`select-parent-${subsystem}`).click();
    const lockedInDialog = (await dialog.getByTestId('locked-parent-summary').innerText()).replace(/\s+/g, ' ');
    check('the chosen parent shows its identity', lockedInDialog.includes(`#${subsystem}`) || lockedInDialog.includes(String(subsystem)), lockedInDialog);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'customer-change-parent-1440.png') });
    await dialog.getByTestId('save-destination').click();
    await dialog.waitFor({ state: 'hidden', timeout: 15000 });
    const rowAfter = await jobRow(jobId);
    out.change = { before: rowBefore, after: rowAfter };
    check('the parent change while running bumps the destination version and keeps the attempt (no new reading)', rowAfter.parentWorkItemId === subsystem && rowAfter.destinationVersion === (rowBefore.destinationVersion ?? 0) + 1 && rowAfter.attempt === rowBefore.attempt, out.change);
    const job = await waitForDiffReady(page, jobId);
    const phases = psql(`SELECT phase || ':' || attempt FROM "JobPhase" WHERE "jobId"='${jobId}' ORDER BY 1;`).trim().split('\n');
    check('the file was read once (one structure phase, attempt 1)', phases.filter((p) => p.startsWith('structure:')).length === 1 && phases.includes('structure:1'), phases);
    check('no Azure DevOps write before the explicit approval', (await adoWrites()) === writesBefore, { writes: (await adoWrites()) - writesBefore });
    // 6. The review against the truth file.
    const diff = job.dryRunDiff;
    out.truth = compareToTruth(diff, truth);
    check('review matches the truth: Epic, 11 Features, every requirement once with its exact ID', out.truth.ok, out.truth);
    check('no generated items', out.truth.counts.syntheticFeatures === 0 && !diff.some((d) => d.mappingArtifact), out.truth.synthetic);
    const byLocal = new Map(diff.map((d) => [d.localId, d]));
    const wrongFeature = diff.filter((d) => d.type === 'Requirement').filter((d) => byLocal.get(d.parentLocalId)?.title !== truth.featureOf[d.customerId]).map((d) => d.customerId);
    check('each requirement is under its own section\'s Feature', wrongFeature.length === 0, wrongFeature);
    const excluded = diff.filter((d) => truth.excludedChapters.some((c) => d.title === c));
    check('introductory chapters are not items', excluded.length === 0, excluded.map((d) => d.title));
    const typeMismatch = Object.entries(truth.requirementType).filter(([id, t]) => diff.find((d) => d.customerId === id)?.requirementType !== t);
    const discMismatch = Object.entries(truth.discipline).filter(([id, t]) => diff.find((d) => d.customerId === id)?.discipline !== t);
    check('Requirement Type and Discipline come from their columns', typeMismatch.length === 0 && discMismatch.length === 0, { typeMismatch, discMismatch });
    const statusInDescription = Object.entries(truth.statusOwner).filter(([id, so]) => !(diff.find((d) => d.customerId === id)?.description || '').includes(so)).map(([id]) => id);
    check('Status/Owner stays in the description, not the title', statusInDescription.length === 0, statusInDescription);
    check('source evidence on every requirement', diff.filter((d) => d.type === 'Requirement').every((d) => d.sourceRef && (d.sourceRef.sectionPath || []).length > 0), diff.filter((d) => d.type === 'Requirement' && !(d.sourceRef?.sectionPath || []).length).map((d) => d.customerId));
    for (const w of [1440, 768, 375]) {
      await page.setViewportSize({ width: w, height: w === 375 ? 812 : 960 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `customer-review-${w}.png`) });
      out[`overflow${w}`] = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    check('no horizontal overflow on review', out.overflow1440 <= 1 && out.overflow768 <= 1 && out.overflow375 <= 1, [out.overflow1440, out.overflow768, out.overflow375]);
    // 7. The write, interrupted twice, then finished.
    const writeOnce = async (label) => {
      await resolveAnyWriteGates(page);
      const writeBtn = page.getByRole('button', { name: /^(Write|Finish writing)\b.*Azure DevOps$/i }).first();
      await writeBtn.waitFor({ state: 'visible', timeout: 30000 });
      await writeBtn.click();
      const dlg = page.getByRole('dialog');
      await dlg.waitFor({ state: 'visible', timeout: 10000 });
      out[`confirm_${label}`] = (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 700);
      const ack = dlg.getByRole('checkbox', { name: /cannot be undone from req2ado/i });
      if (await ack.isVisible().catch(() => false)) await ack.click();
      await dlg.getByRole('button', { name: /^(Write|Finish writing)\b/i }).click();
      for (let i = 0; i < 60; i++) {
        const st = (await jobRow(jobId)).status;
        if (st !== 'writing') return st;
        await page.waitForTimeout(1000);
      }
      return 'writing';
    };
    const faults = process.env.CUSTOMER_FAULTS !== '0'; // CUSTOMER_FAULTS=0: the same write without interruptions, to compare
    if (faults) await postJson(`${PROXY_URL}/__control/fail-on-create`, { nth: 6 });
    out.write1 = await writeOnce('1');
    await postJson(`${PROXY_URL}/__control/clear-faults`);
    await page.reload({ waitUntil: 'networkidle' });
    if (faults) await postJson(`${PROXY_URL}/__control/lose-response-on-link`, { nth: 3 });
    out.write2 = out.write1 === 'succeeded' ? 'skipped' : await writeOnce('2');
    await postJson(`${PROXY_URL}/__control/clear-faults`);
    await page.reload({ waitUntil: 'networkidle' });
    out.write3 = out.write2 === 'succeeded' || out.write1 === 'succeeded' ? 'skipped' : await writeOnce('3');
    const after = (await apiJson(page, `/jobs/${jobId}`)).json;
    // Write identities that more than one item shares (a shared one lets a retry take one item for another).
    const diffNow = after.dryRunDiff || [];
    const shared = (key) => Object.entries(diffNow.reduce((acc, d) => { if (d[key]) (acc[d[key]] ||= []).push(d.customerId || d.title); return acc; }, {})).filter(([, v]) => v.length > 1).map(([, v]) => v);
    out.sharedWriteIdentity = { sourceHash: shared('sourceHash'), identityHashV2: shared('identityHashV2'), reuse: diffNow.filter((d) => d.action === 'reuse').map((d) => [d.customerId || d.title, d.existingAdoId]) };
    console.log(`[customer] shared write identities: ${JSON.stringify(out.sharedWriteIdentity)}`);
    check('the interrupted write finishes on retry', after.status === 'succeeded', { write1: out.write1, write2: out.write2, write3: out.write3, status: after.status });
    // A duplicate submission of the same approval creates nothing more.
    const dup = await apiJson(page, `/jobs/${jobId}/confirm`, { method: 'POST', body: JSON.stringify({ diffVersion: after.diffVersion, destinationVersion: after.destinationVersion }) });
    out.duplicateConfirm = { status: dup.status, body: (dup.text || '').slice(0, 200) };
    // 8. Read back every created item and link.
    const writtenIds = (after.writtenItems || []).map((w) => w.adoId);
    const items = await mcpCall('ado_get_work_items_batch', { ids: [...writtenIds, electrical, software, decoy, sameTitle] });
    const created = items.filter((w) => writtenIds.includes(w.id));
    const epic = created.filter((w) => w.type === 'Epic');
    const features = created.filter((w) => w.type === 'Feature');
    const reqs = created.filter((w) => w.type === 'Requirement');
    const byAdo = new Map(created.map((w) => [w.id, w]));
    const reqIds = reqs.map((r) => r.fields['Custom.CustomerId']);
    out.readBack = {
      epics: epic.map((e) => ({ title: e.fields['System.Title'], parentId: e.parentId })),
      features: features.map((f) => ({ title: f.fields['System.Title'], parentId: f.parentId })),
      requirements: reqs.length,
      areaPaths: [...new Set(created.map((w) => w.fields['System.AreaPath']))],
      siblings: items.filter((w) => [electrical, software].includes(w.id)).map((w) => w.parentId),
      decoyChildren: items.filter((w) => w.parentId === decoy).length,
    };
    check('read-back: one document Epic under the subsystem Epic', epic.length === 1 && epic[0].parentId === subsystem && epic[0].fields['System.Title'] === truth.epics[0], out.readBack.epics);
    check('read-back: the 11 Features under it, titled as the sections', features.length === truth.features.length && features.every((f) => f.parentId === epic[0]?.id) && truth.features.every((t) => features.some((f) => f.fields['System.Title'] === t)), out.readBack.features);
    // Independently of what the job recorded: every Requirement ADO holds in this area path, so a lost item and an unrecorded (orphan)
    // creation are told apart.
    const inAreaIds = await mcpCall('ado_query_ids', { fieldMatch: { 'System.AreaPath': SYS_AREA, 'System.WorkItemType': 'Requirement' } });
    const inArea = (await mcpCall('ado_get_work_items_batch', { ids: inAreaIds })).filter((w) => w.type === 'Requirement');
    out.readBack.adoRequirementsInArea = inArea.map((w) => ({ id: w.id, customerId: w.fields['Custom.CustomerId'], recorded: writtenIds.includes(w.id), parentId: w.parentId }));
    out.readBack.unrecorded = out.readBack.adoRequirementsInArea.filter((w) => !w.recorded);
    check('read-back: ADO holds no Requirement the job did not record (no orphan creations)', out.readBack.unrecorded.length === 0, out.readBack.unrecorded);
    const wrongParent = reqs.filter((r) => byAdo.get(r.parentId)?.fields['System.Title'] !== truth.featureOf[r.fields['Custom.CustomerId']]).map((r) => r.fields['Custom.CustomerId']);
    check('read-back: every requirement once, exact ID, under its Feature', reqs.length === Object.keys(truth.requirements).length && new Set(reqIds).size === reqIds.length && Object.keys(truth.requirements).every((id) => reqIds.includes(id)) && wrongParent.length === 0, { count: reqs.length, wrongParent, missing: Object.keys(truth.requirements).filter((id) => !reqIds.includes(id)) });
    const fieldMismatch = reqs.filter((r) => {
      const id = r.fields['Custom.CustomerId'];
      return (truth.requirementType[id] && r.fields['Microsoft.VSTS.CMMI.RequirementType'] !== truth.requirementType[id]) || (truth.discipline[id] && r.fields['Custom.Discipline'] !== truth.discipline[id]);
    }).map((r) => ({ id: r.fields['Custom.CustomerId'], type: r.fields['Microsoft.VSTS.CMMI.RequirementType'], discipline: r.fields['Custom.Discipline'] }));
    check('read-back: Requirement Type and Discipline written as the file states', fieldMismatch.length === 0, fieldMismatch);
    check('read-back: one area path; siblings keep their parent; the decoy is untouched', out.readBack.areaPaths.length === 1 && out.readBack.areaPaths[0] === SYS_AREA && out.readBack.siblings.every((p) => p === subsystem) && out.readBack.decoyChildren === 0, out.readBack);
    const totalAfterDup = (await mcpCall('ado_get_work_items_batch', { ids: writtenIds })).length;
    check('a duplicate approval creates nothing more', ![200, 201].includes(dup.status) || totalAfterDup === writtenIds.length, out.duplicateConfirm);
    check('no page errors', consoleErrors.length === 0, consoleErrors);
  } finally {
    await context.close();
  }
  out.passed = Object.values(out.checks).every((c) => c.ok);
  console.log(`[customer] ${out.passed ? 'PASSED' : 'FAILED'}: ${Object.entries(out.checks).filter(([, c]) => !c.ok).map(([n]) => n).join('; ')}`);
  if (!out.passed) throw new Error('customer-shaped checks failed');
}

async function run() {
  const report = { startedAt: new Date().toISOString(), environment: 'isolated mock ADO (SQLite) + recording proxy + deterministic LLM stub, Chromium headless', scenarios: {} };
  const save = () => fs.writeFileSync(RESULTS_PATH, JSON.stringify(report, null, 2));
  Object.defineProperty(report, 'save', { value: save, enumerable: false });
  await postJson(`${PROXY_URL}/__control/reset`);
  await postJson(`${PROXY_URL}/__control/configure-destinations`, {
    projects: [
      { id: '1', name: 'Project' },
      { id: '3', name: SYS_PROJECT },
    ],
    areasByProject: {
      Project: { path: 'Project', children: [{ path: 'Project\\Frontend', children: [] }] },
      SysProject: {
        path: 'SysProject',
        children: [{ path: 'SysProject\\System Requirements - SysRS', children: [{ path: SYS_AREA, children: [] }] }],
      },
    },
    fieldsByProject: {
      SysProject: [
        { referenceName: 'System.Title', allowedValues: [], alwaysRequired: false },
        { referenceName: 'System.Description', allowedValues: [], alwaysRequired: false },
        { referenceName: 'System.State', allowedValues: [], alwaysRequired: false },
        { referenceName: 'System.AreaPath', allowedValues: [], alwaysRequired: false },
        { referenceName: 'Microsoft.VSTS.CMMI.RequirementType', allowedValues: ['Business Objective', 'Feature', 'Functional', 'Interface', 'Operational', 'Quality of Service', 'Safety', 'Scenario', 'Security'], alwaysRequired: true },
        { referenceName: 'Custom.CustomerId', allowedValues: [], alwaysRequired: false },
        { referenceName: 'Custom.Discipline', allowedValues: ['Mechanical', 'Electrical', 'Software'], alwaysRequired: false },
      ],
    },
  });
  const browser = await chromium.launch({ executablePath: CHROMIUM_EXECUTABLE, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const failures = [];
  const attempt = async (name, fn) => {
    if (!want(name)) return;
    try {
      await fn();
    } catch (err) {
      console.error(`[${name}] FAILED`, err);
      report.scenarios[name] = { ...(report.scenarios[name] || {}), passed: false, error: String(err.message || err) };
      failures.push(name);
    }
    save();
  };
  try {
    await attempt('roundTrip', () => scenarioRoundTrip(browser, report));
    let large = null;
    if (['idSearch', 'operatorProxy', 'keyboardAx'].some(want)) {
      large = await ingestLargeJob(browser, report);
      save();
    }
    await attempt('idSearch', () => scenarioIdSearch(browser, report, large.jobId, large.job));
    await attempt('operatorProxy', () => scenarioOperatorProxy(browser, report, large.jobId));
    await attempt('keyboardAx', () => scenarioKeyboardAx(browser, report, large.jobId));
    await attempt('reviewToWrite', () => scenarioReviewToWrite(browser, report));
    await attempt('verifyFixes', () => scenarioVerifyFixes(browser, report));
    await attempt('jobLifecycle', () => scenarioJobLifecycle(browser, report));
    await attempt('wizardFormats', () => scenarioWizardFormats(browser, report));
    await attempt('launch', () => scenarioLaunch(browser, report));
    await attempt('customerShaped', () => scenarioCustomerShaped(browser, report));
    await attempt('realModel', () => scenarioRealModel(browser, report));
  } finally {
    await browser.close();
  }
  report.failures = failures;
  report.finishedAt = new Date().toISOString();
  save();
  console.log(failures.length ? `[CLOSURE] FAILED: ${failures.join(', ')}` : '[CLOSURE] ALL CHECKS PASSED');
  process.exit(failures.length ? 1 : 0);
}

function selfTest() {
  const deps = { where: 'test', tools: { soffice: { present: false }, tesseract: { present: true } } };
  const cases = [
    [formatVerdict('a.docx', { secondsToStart: 12, overflow: { 768: 0, 375: 0 } }, deps).verdict, 'passed'],
    [formatVerdict('a.docx', { error: 'boom' }, deps).verdict, 'failed'],
    [formatVerdict('a.docx', { secondsToStart: null }, deps).verdict, 'failed'],
    [formatVerdict('a.docx', { secondsToStart: null, failedReading: 'Reading failed' }, deps).reasons[0], 'reading failed: Reading failed'],
    [formatVerdict('a.docx', { secondsToStart: 3, overflow: { 375: 40 } }, deps).verdict, 'failed'],
    [formatVerdict('a.doc', { secondsToStart: 3 }, deps).verdict, 'conditional'],
    [formatVerdict('a.png', { secondsToStart: 3 }, deps).verdict, 'passed'],
  ];
  const bad = cases.filter(([got, wanted]) => got !== wanted);
  console.log(bad.length ? `[self-test] FAILED: ${JSON.stringify(bad)}` : `[self-test] ${cases.length} verdict checks passed`);
  const probe = probeReaderDependencies();
  console.log(`[self-test] reader dependencies (${probe.where}): ${JSON.stringify(probe.tools)}`);
  process.exit(bad.length ? 1 : 0);
}

if (process.env.SELF_TEST === '1') selfTest();
else run().catch((err) => {
  console.error('[CLOSURE-CRASH]', err);
  process.exit(2);
});
