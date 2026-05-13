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
function parseTemplate(buffer) {
  const zip = new PizZip(buffer);
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    // Don't throw on unknown tags — we just want to extract them
    errorLogging: false,
  });

  // Get raw XML to extract tags manually (more reliable than docxtemplater's internal)
  const xmlContent = zip.files['word/document.xml'].asText();

  // Match all {something} patterns
  const rawTags = [...xmlContent.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);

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
