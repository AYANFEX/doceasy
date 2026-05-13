const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll, queryOne } = require('./d1');

/**
 * Generate a .docx buffer from a template and field data
 * @param {string} templateR2Key - R2 key for the template .docx
 * @param {object} fieldData - { field_name: value, ... }
 * @param {object[]} imageFields - [{ field_name, r2_key, coords: { width, height } }]
 * @returns {Buffer} generated .docx buffer
 */
async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  // Download template from R2
  const templateBuffer = await download(templateR2Key);

  const zip = new PizZip(templateBuffer);

  // Build data object for docxtemplater
  const data = { ...fieldData };

  // Process image fields — convert to base64 for docxtemplater image module
  // We use a simple inline approach: replace image tags with processed images
  const imageData = {};
  for (const imgField of imageFields) {
    try {
      const imgBuffer = await download(imgField.r2_key);
      const coords = imgField.coords;

      // Resize image to the canvas-defined dimensions (convert mm to px at 96dpi)
      const widthPx = Math.round((coords.width / 25.4) * 96);
      const heightPx = Math.round((coords.height / 25.4) * 96);

      const resized = await sharp(imgBuffer)
        .resize(widthPx, heightPx, { fit: 'fill' })
        .jpeg({ quality: 90 })
        .toBuffer();

      imageData[imgField.field_name] = resized;
    } catch (err) {
      console.error(`Image processing failed for ${imgField.field_name}:`, err.message);
    }
  }

  // Merge image data into template data
  // Image fields are stored as base64 in the tag value
  for (const [key, buf] of Object.entries(imageData)) {
    data[key] = buf.toString('base64');
  }

  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => '', // empty string for missing fields
  });

  doc.render(data);

  return doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Build the full image fields array for generation
 * Loads image coords from D1 and image r2_keys from document_images
 */
async function buildImageFields(templateId, documentId) {
  // Get all image fields for this template
  const imageFieldDefs = await queryAll(
    `SELECT f.field_name, ic.width, ic.height, ic.x, ic.y, ic.page
     FROM fields f
     JOIN image_coords ic ON ic.field_id = f.id
     WHERE f.template_id = ? AND f.field_type = 'image'`,
    [templateId]
  );

  if (!imageFieldDefs.length) return [];

  // Get uploaded image r2_keys for this document
  const uploadedImages = await queryAll(
    'SELECT field_name, r2_key FROM document_images WHERE document_id = ?',
    [documentId]
  );

  const uploadedMap = Object.fromEntries(uploadedImages.map(i => [i.field_name, i.r2_key]));

  // Combine
  return imageFieldDefs
    .filter(f => uploadedMap[f.field_name]) // only fields with uploaded images
    .map(f => ({
      field_name: f.field_name,
      r2_key: uploadedMap[f.field_name],
      coords: { width: f.width, height: f.height, x: f.x, y: f.y, page: f.page },
    }));
}

module.exports = { generateDocument, buildImageFields };
