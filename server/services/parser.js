const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');

/**
 * Parse a .docx buffer and extract all {field} tags
 * Supports:
 *   {fieldname}              → text field
 *   {type:date:fieldname}    → date field
 *   {type:number:fieldname}  → number field
 *   {type:textarea:fieldname}→ textarea field
 *   {type:select:fieldname}  → select field
 *   {type:image:fieldname}   → image field (requires canvas coords)
 */

/**
 * Word's XML editor often splits a single tag like {type:date:foo} across
 * multiple <w:r> runs. For example:
 *   <w:r><w:t>{type:</w:t></w:r><w:r><w:t>date:</w:t></w:r><w:r><w:t>foo}</w:t></w:r>
 *
 * A naive regex on the raw XML will never find the full tag.
 * docxtemplater handles this internally by reassembling runs before substitution,
 * which is why generation succeeds — but our parser was reading raw XML and missing
 * the split tags. The fix: reconstruct the logical text for each paragraph by
 * concatenating <w:t> text nodes (stripping all XML markup), then run the regex
 * on that plain text.
 */
function extractLogicalText(xmlContent) {
  // Strategy: for each paragraph (<w:p>…</w:p>), collect all <w:t> values
  // in order and join them. This mirrors how Word renders the text and is
  // exactly what docxtemplater does before tag substitution.
  const paragraphs = xmlContent.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [];
  const lines = [];

  for (const para of paragraphs) {
    // Extract all <w:t> or <w:t xml:space="preserve"> text nodes
    const texts = [...para.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(m => m[1]);
    lines.push(texts.join(''));
  }

  return lines.join('\n');
}

function parseTemplate(buffer) {
  const zip = new PizZip(buffer);
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    // Don't throw on unknown tags — we just want to extract them
    errorLogging: false,
  });

  const xmlContent = zip.files['word/document.xml'].asText();

  // Reconstruct logical text (handles tags split across XML runs by Word)
  const logicalText = extractLogicalText(xmlContent);

  // Match all {something} patterns on the reassembled text
  const rawTags = [...logicalText.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);

  // Deduplicate
  const seen = new Set();
  const fields = [];

  for (const raw of rawTags) {
    const trimmed = raw.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);

    const parsed = parseTag(trimmed);
    if (parsed) fields.push(parsed);
  }

  return fields;
}

/**
 * Parse a single tag string into a field definition
 */
function parseTag(tag) {
  // {type:image:fieldname}  or  {type:date:fieldname}  etc.
  const typedMatch = tag.match(/^type:(\w+):(.+)$/i);

  if (typedMatch) {
    const [, fieldType, fieldName] = typedMatch;
    const validTypes = ['image', 'date', 'number', 'textarea', 'select', 'text'];

    if (!validTypes.includes(fieldType.toLowerCase())) {
      return null; // ignore unknown types
    }

    return {
      field_name: fieldName.trim(),
      field_type: fieldType.toLowerCase(),
      label: toLabel(fieldName.trim()),
      raw_tag: tag,
    };
  }

  // Plain {fieldname} → text by default
  // Skip internal docxtemplater tags
  if (tag.startsWith('#') || tag.startsWith('/') || tag.startsWith('@')) {
    return null;
  }

  // Skip tags with spaces (likely not ours)
  if (/\s/.test(tag)) return null;

  return {
    field_name: tag,
    field_type: 'text',
    label: toLabel(tag),
    raw_tag: tag,
  };
}

/**
 * Convert field_name to a human-readable label
 * e.g. "first_name" → "First Name"
 */
function toLabel(name) {
  return name
    .replace(/[_-]/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim();
}

module.exports = { parseTemplate, parseTag, toLabel };
