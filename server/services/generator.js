const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const ImageModule = require('docxtemplater-image-module-free');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll } = require('./d1');

/**
 * Generate a .docx buffer from a template and field data.
 *
 * Image fields use docxtemplater-image-module-free so that {type:image:fieldName}
 * tags are replaced with actual embedded images rather than base64 text.
 *
 * @param {string} templateR2Key - R2 key for the template .docx
 * @param {object} fieldData     - { field_name: value, ... }  (text / date / etc.)
 * @param {object[]} imageFields - [{ field_name, r2_key, coords: { width, height } }]
 * @returns {Buffer} generated .docx buffer
 */
async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  // Download template from R2
  const templateBuffer = await download(templateR2Key);

  // Pre-fetch and resize every image so getImage() can be synchronous
  // (the free image module does not support async getImage)
  const imageBuffers = {}; // field_name → Buffer (resized JPEG)
  for (const imgField of imageFields) {
    try {
      const imgBuffer = await download(imgField.r2_key);
      const coords = imgField.coords;

      // Convert mm → pixels at 96 dpi
      const widthPx  = Math.round((coords.width  / 25.4) * 96);
      const heightPx = Math.round((coords.height / 25.4) * 96);

      imageBuffers[imgField.field_name] = await sharp(imgBuffer)
        .resize(widthPx, heightPx, { fit: 'fill' })
        .jpeg({ quality: 90 })
        .toBuffer();
    } catch (err) {
      console.error(`Image processing failed for ${imgField.field_name}:`, err.message);
    }
  }

  // Build a map of field_name → { width, height } in cm (docxtemplater uses cm)
  const coordsMap = {};
  for (const imgField of imageFields) {
    coordsMap[imgField.field_name] = {
      // coords are stored in mm; image module wants cm
      width:  imgField.coords.width  / 10,
      height: imgField.coords.height / 10,
    };
  }

  // Configure image module
  const imageModule = new ImageModule({
    // Called with the tag value — we stored field_name as the tag value
    getImage(tagValue) {
      const buf = imageBuffers[tagValue];
      if (!buf) throw new Error(`No image buffer for field: ${tagValue}`);
      return buf;
    },
    getSize(img, tagValue) {
      const c = coordsMap[tagValue];
      if (c) return [c.width, c.height]; // [widthCm, heightCm]
      // Fallback: 5×5 cm
      return [5, 5];
    },
  });

  const zip = new PizZip(templateBuffer);

  // Build the data object.
  // Text/date/number/select fields are passed as-is.
  // Image fields: the tag value must equal the field_name so getImage() can look it up.
  const data = { ...fieldData };
  for (const imgField of imageFields) {
    if (imageBuffers[imgField.field_name]) {
      data[imgField.field_name] = imgField.field_name; // tag value = key into imageBuffers
    }
  }

  const doc = new Docxtemplater(zip, {
    modules: [imageModule],
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => '',
  });

  doc.render(data);

  return doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Build the full image fields array for generation.
 * Loads image coords from D1 and image r2_keys from document_images.
 */
async function buildImageFields(templateId, documentId) {
  const imageFieldDefs = await queryAll(
    `SELECT f.field_name, ic.width, ic.height, ic.x, ic.y, ic.page
     FROM fields f
     JOIN image_coords ic ON ic.field_id = f.id
     WHERE f.template_id = ? AND f.field_type = 'image'`,
    [templateId]
  );

  if (!imageFieldDefs.length) return [];

  const uploadedImages = await queryAll(
    'SELECT field_name, r2_key FROM document_images WHERE document_id = ?',
    [documentId]
  );

  const uploadedMap = Object.fromEntries(uploadedImages.map(i => [i.field_name, i.r2_key]));

  return imageFieldDefs
    .filter(f => uploadedMap[f.field_name])
    .map(f => ({
      field_name: f.field_name,
      r2_key: uploadedMap[f.field_name],
      coords: { width: f.width, height: f.height, x: f.x, y: f.y, page: f.page },
    }));
}

module.exports = { generateDocument, buildImageFields };