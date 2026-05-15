const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll } = require('./d1');

const EMU_PER_MM = 36000;

async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  const templateBuffer = await download(templateR2Key);
  const zip = new PizZip(templateBuffer);

  // ── Step 1: inject images into the RAW template BEFORE docxtemplater runs ──
  // This is safer than post-render manipulation because the XML is predictable —
  // {type:image:fieldname} is still intact and easy to locate paragraph-by-paragraph.
  for (const imgField of imageFields) {
    try {
      await injectImageBeforeRender(zip, imgField);
    } catch (err) {
      console.error(`Pre-render image injection failed for ${imgField.field_name}:`, err.message);
    }
  }

  // ── Step 2: render all text/date/select fields with docxtemplater ──
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => '',
  });

  doc.render(fieldData);

  return doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function injectImageBeforeRender(zip, imgField) {
  const { field_name, r2_key, coords } = imgField;

  const widthEmu  = Math.round(coords.width  * EMU_PER_MM);
  const heightEmu = Math.round(coords.height * EMU_PER_MM);
  const widthPx   = Math.round((coords.width  / 25.4) * 96);
  const heightPx  = Math.round((coords.height / 25.4) * 96);

  // Download and resize image
  const rawBuffer = await download(r2_key);
  const imgBuffer = await sharp(rawBuffer)
    .resize(widthPx, heightPx, { fit: 'fill' })
    .png()
    .toBuffer();

  // Add image into the zip
  const imgPath = `word/media/img_${field_name}.png`;
  zip.file(imgPath, imgBuffer);

  // Add relationship
  const rId      = `rIdImg_${field_name}`;
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml  = zip.file(relsPath).asText();
  const newRel   = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img_${field_name}.png"/>`;
  zip.file(relsPath, relsXml.replace('</Relationships>', `${newRel}</Relationships>`));

  // Build the drawing XML
  const drawingXml = `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="img_${field_name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="img_${field_name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;

  // Find the raw tag in document.xml — it looks like: {type:image:fieldname}
  // The tag may be split across XML runs by Word, so we search for the paragraph
  // containing "type:image:fieldname" and replace the whole paragraph.
  const docPath = 'word/document.xml';
  const docXml  = zip.file(docPath).asText();

  // The raw tag text we're looking for inside the XML
  const tagText = `type:image:${field_name}`;

  // Split on </w:p> — each chunk is at most one paragraph's worth of XML
  const parts = docXml.split('</w:p>');
  let found = false;

  const replacementPara = `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r>${drawingXml}</w:r></w:p>`;

  const newParts = parts.map((part) => {
    if (!found && part.includes(tagText)) {
      found = true;
      // Find the start of this paragraph and preserve anything before it
      const paraStart = part.lastIndexOf('<w:p');
      if (paraStart === -1) return replacementPara;
      const before = part.slice(0, paraStart);
      return before + replacementPara;
    }
    // Restore the closing tag we split on (last chunk is always empty)
    return part === '' ? '' : part + '</w:p>';
  });

  if (!found) {
    console.warn(`Tag "type:image:${field_name}" not found in template XML`);
  }

  zip.file(docPath, newParts.join(''));
}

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