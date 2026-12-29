import { marked } from 'marked';
import type { DiscussionEntry } from '../writeback/dry-run.service';

// CommonMark's raw-HTML-passthrough rule treats any `<` immediately
// followed by a letter as the start of a real HTML tag -- a literal "<TBD>"
// placeholder in extracted spec text (confirmed real content pattern in
// this domain) would otherwise silently vanish from the rendered output
// instead of showing as text. Pre-escaping every `<` before parsing closes
// that off while leaving every markdown construct we actually want
// (**bold**, ~~strike~~, - lists, 1. lists) untouched, since none of them
// use `<`.
//
// EXCEPT `<table>...</table>` blocks: ingestion (tree_builder.py's
// _table_to_html) already renders these as trusted, pre-escaped HTML
// (cell text run through html.escape) specifically so ADO's rich-text
// field shows a real table, not a flattened row of text. Escaping the `<`
// here too would turn that HTML into a literal, unreadable line of `&lt;`
// noise in the final ADO work item -- these blocks must reach `marked`
// untouched so CommonMark's raw-HTML-block rule (which recognizes `table`
// as a block-level tag) passes them through as-is.
//
// `<table[^>]*>` (not a bare `<table>`) tolerates attributes on the
// opening tag: table-fidelity work has ingestion emitting real semantic
// HTML inside the block (`<thead>`, `<th>`, `colspan`/`rowspan`,
// `<caption>`) starting now, and will add `style="width:100%; ..."`
// directly on `<table>` itself in a later phase. Nested tags never
// affected matching -- the lazy `[\s\S]*?` already runs to the first
// `</table>` regardless of what's inside -- only the opening tag itself
// needed to stop assuming zero attributes.
const TABLE_BLOCK_PATTERN = /<table[^>]*>[\s\S]*?<\/table>/g;
// Only the tags and attributes _table_to_html emits (cell text is html.escape'd there, so it holds no raw `<`). A block with anything else
// (an <img onerror>, an onclick, a link) was not rendered by ingestion and is escaped like any other text.
const TRUSTED_TABLE_TAG = /<\/?(?:table|caption|colgroup|col|thead|tbody|tr|th|td|b|br)(?:\s+(?:style|colspan|rowspan)="[^"<>]*")*\s*\/?>/gi;

function isTrustedTable(block: string): boolean {
  return !block.replace(TRUSTED_TABLE_TAG, '').includes('<');
}

function escapeAngleBrackets(text: string): string {
  let result = '';
  let lastIndex = 0;
  for (const match of text.matchAll(TABLE_BLOCK_PATTERN)) {
    result += text.slice(lastIndex, match.index).replace(/</g, '&lt;');
    result += isTrustedTable(match[0]) ? match[0] : match[0].replace(/</g, '&lt;');
    lastIndex = match.index! + match[0].length;
  }
  result += text.slice(lastIndex).replace(/</g, '&lt;');
  return result;
}

/**
 * Converts a work item description (plain prose, or markdown authored via
 * chat/edit-mode -- **bold**, *italic*, ~~strikethrough~~, `-`/`1.` lists
 * with nesting) into the HTML Azure DevOps's System.Description field
 * expects. Deliberately emits plain semantic tags (<p>, <ul>, <strong>, ...)
 * with NO inline font-family or color -- ADO's own work-item form already
 * applies its own default rich-text styling (font stack, foreground/
 * background, including dark mode) to whatever markup lives in this field;
 * baking in our own font/color would fight that instead of matching it.
 * `breaks: true` turns a single '\n' (not just a blank line) into a line
 * break, matching what a reviewer typing into a plain <textarea> expects. Hebrew text also gets its direction (withDirection).
 */
export function toAdoDescriptionHtml(text: string): string {
  return withDirection(marked.parse(escapeAngleBrackets(text), { gfm: true, breaks: true, async: false }) as string);
}

// Hebrew letters and their presentation forms.
const HEBREW = /[\u0590-\u05FF\uFB1D-\uFB4F]/;

type Direction = 'rtl' | 'ltr';

// The direction of the first letter, as dir="auto" reads it; null when there is no letter to read.
function directionOf(html: string): Direction | null {
  const letter = /\p{L}/u.exec(html.replace(/<[^>]*>|&[#a-z0-9]+;/gi, ''))?.[0];
  return letter === undefined ? null : HEBREW.test(letter) ? 'rtl' : 'ltr';
}

// Every tag opened in the line is closed in it, so the line can stand in an element of its own.
function isBalanced(line: string): boolean {
  return (line.match(/<(?!br|img|hr)[a-z][^>]*>/gi)?.length ?? 0) === (line.match(/<\//g)?.length ?? 0);
}

// One block's lines. They share the block's dir, unless their directions differ: then each line gets its own, because a browser gives one
// direction to a whole paragraph.
function directedBlock(tag: string, content: string): string {
  const first = directionOf(content);
  if (!first) return `<${tag}>${content}`;
  const lines = content.split(/<br\s*\/?>\n?/);
  const mixed = lines.some((line) => (directionOf(line) ?? first) !== first);
  if (!mixed || !lines.every(isBalanced)) return `<${tag} dir="${first}">${content}`;
  const divs = lines.map((line) => `<div dir="${directionOf(line) ?? first}">${line}</div>`).join('');
  return tag === 'p' ? `<div>${divs}</div>` : `<${tag} dir="${first}">${divs}`;
}

/**
 * ADO shows its rich-text field left to right, which misplaces the punctuation and alignment of Hebrew. Text with no Hebrew is
 * returned unchanged.
 */
function withDirection(html: string): string {
  if (!HEBREW.test(html)) return html;
  return html
    .replace(/<p>([\s\S]*?)<\/p>/g, (_block, content: string) => {
      const directed = directedBlock('p', content);
      return directed.startsWith('<p') ? `${directed}</p>` : directed;
    })
    .replace(/<li>([\s\S]*?)(?=<\/li>|<ul|<ol)/g, (_block, content: string) => directedBlock('li', content))
    // A list takes its bullets' side from its first item.
    .replace(/<(ul|ol)([^>]*)>/g, (tag: string, name: string, attributes: string, offset: number, whole: string) => {
      const direction = directionOf(whole.slice(offset + tag.length));
      return direction ? `<${name}${attributes} dir="${direction}">` : tag;
    });
}

/**
 * A section ingestion generated (not the author's text): proposed acceptance criteria, or a "Needs author input" note. Held apart from
 * `description` so it reaches ADO only when the reviewer accepts it (criteria only; a needs-input note is informational and never written).
 */
export interface DiffProposal {
  kind: 'criteria' | 'needs-input';
  html: string;
}

// Ingestion appends each generated section as one flat <div data-r2a="..."> (escaped text inside, no nested div), after a newline. The shape is
// a contract with ingestion/app/leveling/acceptance_criteria.py (both sides have a test that pins it).
const PROPOSAL_SECTION_PATTERN = /\n?<div data-r2a="(criteria|needs-input)">[\s\S]*?<\/div>/g;

// The business impact ingestion drafted (ingestion/app/leveling/business_impact.py section_html): one flat <div data-r2a="impact"><p>escaped
// text</p></div> after a newline. Pinned on both sides like the proposal sections.
const IMPACT_SECTION_PATTERN = /\n?<div data-r2a="impact"><p>([\s\S]*?)<\/p><\/div>/g;

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Splits every generated section off a description: the first proposal section is the proposal, and the first business-impact section is
 * the impact, as plain text. Without them, the text is returned as given.
 */
export function splitProposal(description: string): { description: string; proposal: DiffProposal | null; impact: string | null } {
  if (typeof description !== 'string') return { description, proposal: null, impact: null }; // a malformed node: nothing to split, nothing to hide
  let proposal: DiffProposal | null = null;
  let impact: string | null = null;
  const text = description
    .replace(PROPOSAL_SECTION_PATTERN, (section: string, kind: string) => {
      proposal ??= { kind: kind as DiffProposal['kind'], html: section.replace(/^\n/, '') };
      return '';
    })
    .replace(IMPACT_SECTION_PATTERN, (_section: string, body: string) => {
      impact ??= unescapeHtml(body).trim() || null;
      return '';
    });
  return { description: text, proposal, impact };
}

/**
 * A business impact held apart from the description, reviewed in the item panel, and written to the field Start chose (target-profile.ts)
 * only when accepted. `edited` once the reviewer changed the drafted text: it is still AI-drafted in origin.
 */
// A type, not an interface: it is stored inside the diff's JSON column, which needs an index-signature-compatible shape.
export type DiffImpact = {
  text: string;
  edited?: boolean;
};

/** The value written to the business-impact field (HTML): the reviewer's text, escaped, its line breaks kept. No AI label: the description carries it. */
export function composeImpactHtml(text: string): string {
  return withDirection(`<p>${escapeHtml(text.trim()).replace(/\r?\n/g, '<br>')}</p>`);
}

/**
 * The System.Description to write for a diff entry: the author's text, plus the proposal's HTML (appended as real HTML, not escaped) only
 * when the reviewer accepted a criteria proposal. A diff made before proposals were held apart carries the section inside `description`
 * and no `proposal` key at all: it is stripped and never written.
 */
export function composeAdoDescriptionHtml(entry: { description: string; proposal?: DiffProposal | null; proposalAccepted?: boolean; isManual?: boolean }): string {
  // `proposal` is set (to null when there is none) on every entry of a current diff, and a manual entry is the reviewer's own text.
  const legacy = entry.proposal === undefined && !entry.isManual ? splitProposal(entry.description) : null;
  const text = legacy ? legacy.description : entry.description;
  const body = toAdoDescriptionHtml(text);
  const accepted = entry.proposalAccepted === true && entry.proposal?.kind === 'criteria';
  return `${accepted ? `${body}${entry.proposal!.html}` : body}${AI_LABEL_HTML}`;
}

/** The notice every item req2ado writes carries (owner decision 2026-12-14: this exact English text, no other language). */
export const AI_LABEL_TEXT = 'AI-generated content may be incorrect';
// Last in the description, after any accepted criteria: what was written still starts with the item's own text, which the "changed since
// written" check relies on (dry-run.service.ts). Set apart from the item's text by a rule, in small grey italics, so it reads as a notice and not as
// part of the description (owner finding 2026-12-17). Marked like the generated sections, so readers of an item's text can take it off exactly.
export const AI_LABEL_HTML = `<div data-r2a="ai-label"><hr><p style="color:#6b7280;font-size:12px;"><em>${AI_LABEL_TEXT}</em></p></div>`;
// ADO re-serializes what it stores (normalizeAdoStoredHtml): a space may be added before a closing tag, and a leading newline may separate it.
// Recognised in three forms, so the label comes off whichever way Azure DevOps keeps it: as written (the marked block), with the marker and the
// inline style stripped (a rule, then the notice, whatever wraps it), and as written before 2026-12-17 (a plain marked paragraph).
const NOTICE = 'AI-generated content may be incorrect';
const AI_LABEL_PATTERN = new RegExp(
  '\\s*(?:' +
    `<div data-r2a="ai-label">[\\s\\S]*?${NOTICE}[\\s\\S]*?<\\/div>` +
    `|(?:<div[^>]*>\\s*)?<hr\\s*\\/?>\\s*<p[^>]*>\\s*(?:<(?:em|i)>\\s*)?${NOTICE}\\s*(?:<\\/(?:em|i)>\\s*)?<\\/p>(?:\\s*<\\/div>)?` +
    `|<p data-r2a="ai-label">\\s*${NOTICE}\\s*<\\/p>` +
    ')\\s*$',
);

/** A stored description without the AI label, for anything that reads an item's own text (duplicate matching, "changed since written"). */
export function withoutAiLabel(html: string): string {
  return typeof html === 'string' ? html.replace(AI_LABEL_PATTERN, '') : html;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The System.History (ADO Discussion) comment for an entry's "To be discussed" rewrites. Text is escaped, not rendered as markdown:
 * it is a reviewer's note beside the verbatim description, not the description itself.
 */
export function composeAdoDiscussionHtml(entries: DiscussionEntry[]): string {
  return entries
    .map((e) => {
      const parts = ['<p><b>To be discussed</b></p>'];
      if (e.proposedTitle) parts.push(`<p><b>Proposed title:</b> ${escapeHtml(e.proposedTitle)}</p>`);
      if (e.proposedDescription) parts.push(`<p><b>Proposed description:</b></p><p>${escapeHtml(e.proposedDescription).replace(/\r?\n/g, '<br>')}</p>`);
      return `<div>${parts.join('')}</div>`;
    })
    .join('');
}

/**
 * Undoes ADO's own write-time HTML re-serialization, confirmed via a real
 * round-trip spike against a live work item (see
 * docs/superpowers/specs/2026-08-12-table-fidelity-design.md's Phase 0
 * findings): ADO does NOT store the exact bytes it's sent. It applies
 * exactly 3 cosmetic, non-semantic normalizations on every write --
 * confirmed on both a table-bearing description and a plain `<p>` one, so
 * this isn't table-specific:
 *   1. Unquotes a purely-numeric attribute value: `colspan="3"` -> `colspan=3`.
 *   2. Appends a trailing `;` to a `style="..."` value that doesn't already
 *      end with one.
 *   3. Adds one trailing space inside leaf text content immediately before
 *      a closing tag: `<td>GPU</td>` -> `<td>GPU </td>`.
 * Without reversing these, any comparison against ADO's stored value
 * (jobs.service.ts's validateCreatedTree) false-positives a "mismatch" on
 * literally every real item, since even unstyled plain-prose descriptions
 * hit normalization #3. This is intentionally a set of targeted string
 * reversals, not a general HTML canonicalizer -- broader drift in ADO's
 * serialization behavior should surface as a new confirmed mismatch here,
 * not be silently absorbed by an overly-permissive normalizer.
 */
export function normalizeAdoStoredHtml(storedHtml: string): string {
  return storedHtml
    .replace(/(colspan|rowspan)=(\d+)/g, '$1="$2"') // undo #1: ADO always emits these bare/unquoted; re-quote to match our own generator's output
    .replace(/style="([^"]*);"/g, 'style="$1"') // undo #2: strip the trailing `;` ADO always appends -- our own generator never emits one
    .replace(/ (<\/(?:td|th|p)>)/g, '$1'); // undo #3: drop ADO's added trailing space immediately before these closing tags (only td/th/p confirmed via the spike; extend if another leaf tag is ever caught by this same behavior)
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// One pass, so `&amp;lt;` becomes the text `&lt;` and is never decoded twice. Unknown entities stay as written.
function decodeEntities(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
        return String.fromCodePoint(code);
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    })
    .replace(/ /g, ' ');
}

// Decoded text re-escaped, so literal text can never be mistaken for a tag.
function canonicalText(text: string): string {
  return decodeEntities(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Entities are decoded once (re-escaped by escapeAttrValue, `& < > "`, the same way on both sides), so `&`, `&amp;` and `&#38;` in an href compare equal
// (ADO stores `?a=1&b=2` as `&amp;`), `&#39;` and `&apos;` match a literal apostrophe, and `&quot;` is how a double quote survives double-quoting.
function canonicalAttrValue(raw: string): string {
  return decodeEntities(raw).replace(/\s+/g, ' ').trim();
}

function escapeAttrValue(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const ATTRIBUTE_PATTERN = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function canonicalTag(tag: string): { text: string; name: string | null; closing: boolean; selfClosing: boolean } {
  const inner = tag.slice(1, -1);
  const head = /^(\/?)([a-zA-Z][^\s/>]*)/.exec(inner);
  if (!head) return { text: `<${inner.replace(/\s+/g, ' ').trim()}>`, name: null, closing: false, selfClosing: false };
  const name = head[2].toLowerCase();
  const rest = inner.slice(head[0].length);
  const selfClosing = /\/\s*$/.test(rest);
  let attrs = '';
  for (const m of rest.matchAll(ATTRIBUTE_PATTERN)) {
    const attrName = m[1].toLowerCase();
    // Text direction is presentation; ADO dropping it is not a change to the text.
    if (attrName === 'dir') continue;
    const rawValue = m[2] ?? m[3] ?? m[4];
    if (rawValue === undefined) {
      attrs += ` ${attrName}`;
      continue;
    }
    let value = canonicalAttrValue(rawValue);
    if (attrName === 'style') {
      value = value
        .split(';')
        .map((part) => part.trim().replace(/\s*:\s*/, ':'))
        .filter((part) => part !== '')
        .join(';');
    }
    attrs += ` ${attrName}="${escapeAttrValue(value)}"`;
  }
  return { text: `<${head[1]}${name}${attrs}${selfClosing ? '/' : ''}>`, name, closing: head[1] === '/', selfClosing };
}

/**
 * Comparison-only canonical form, applied to BOTH the expected and the ADO-stored
 * description. ADO re-serialises HTML on write beyond what normalizeAdoStoredHtml
 * reverses: it encodes apostrophes (`&#39;`), may emit `&nbsp;`, reflows whitespace
 * and rewrites style values. This erases only those cosmetic differences; words,
 * numbers and punctuation stay significant. Never use the result as stored HTML.
 *
 * Single tokenising pass: tags (`<[^<>]*>`, linear) and text are handled separately, so
 * escaped text (`&lt;b&gt;`) can never equal a real tag. Whitespace inside `<pre>` is kept.
 */
export function canonicalizeForCompare(html: string): string {
  const parts = html.split(/(<[^<>]*>)/);
  const tokens: { tag: boolean; text: string; pre: boolean }[] = [];
  let preDepth = 0;
  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      const tag = canonicalTag(part);
      if (tag.name === 'pre' && !tag.selfClosing) {
        if (tag.closing) preDepth = Math.max(0, preDepth - 1);
        else preDepth += 1;
      }
      tokens.push({ tag: true, text: tag.text, pre: false });
    } else if (part !== '') {
      tokens.push({ tag: false, text: canonicalText(part), pre: preDepth > 0 });
    }
  });
  let out = '';
  tokens.forEach((token, index) => {
    if (token.tag || token.pre) {
      out += token.text;
      return;
    }
    let text = token.text.replace(/\s+/g, ' ');
    if (index === 0 || tokens[index - 1].tag) text = text.replace(/^ /, '');
    if (index === tokens.length - 1 || tokens[index + 1].tag) text = text.replace(/ $/, '');
    out += text;
  });
  return out.trim();
}
