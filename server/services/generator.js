const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll } = require('./d1');

const EMU_PER_MM = 36000;
const log = (msg) => console.log(`[GENERATOR] ${new Date().toISOString()} — ${msg}`);

async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  log(`START — template: ${templateR2Key}, imageFields: ${imageFields.length}`);
  const t0 = Date.now();

  const templateBuffer = await download(templateR2Key);
  log(`Template downloaded — ${templateBuffer.length} bytes (${Date.now() - t0}ms)`);

  const zip = new PizZip(templateBuffer);

  for (const imgField of imageFields) {
    log(`Injecting image field: "${imgField.field_name}"`);
    try {
      await injectImageBeforeRender(zip, imgField);
    } catch (err) {
      log(`ERROR injecting "${imgField.field_name}": ${err.message}`);
      console.error(err);
    }
  }

  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => '',
  });

  doc.render(fieldData);

  const output = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  log(`DONE — output: ${output.length} bytes — total: ${Date.now() - t0}ms`);
  return output;
}

async function injectImageBeforeRender(zip, imgField) {
  const { field_name, r2_key, coords } = imgField;

  const widthEmu  = Math.round(coords.width  * EMU_PER_MM);
  const heightEmu = Math.round(coords.height * EMU_PER_MM);
  const widthPx   = Math.round((coords.width  / 25.4) * 96);
  const heightPx  = Math.round((coords.height / 25.4) * 96);

  // Download and process image
  const rawBuffer = await download(r2_key);
  const imgBuffer = await sharp(rawBuffer)
    .resize(widthPx, heightPx, { fit: 'fill' })
    .png()
    .toBuffer();

  // Add image file to zip
  zip.file(`word/media/img_${field_name}.png`, imgBuffer);

  // Add relationship
  const rId      = `rIdImg_${field_name}`;
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml  = zip.file(relsPath).asText();
  const newRel   = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img_${field_name}.png"/>`;
  zip.file(relsPath, relsXml.replace('</Relationships>', `${newRel}</Relationships>`));

  // Inline image drawing XML — this replaces the entire text box shape
  const inlineDrawing = `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="img_${field_name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="img_${field_name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;

  const docPath  = 'word/document.xml';
  const docXml   = zip.file(docPath).asText();
  const tagText  = `type:image:${field_name}`;
  const tagIndex = docXml.indexOf(tagText);

  if (tagIndex === -1) {
    log(`  WARNING: tag "${tagText}" not found in document.xml`);
    return;
  }

  log(`  Tag found at index ${tagIndex}`);

  // The tag is inside a text box shape. The full shape is wrapped in either
  // <w:drawing> or <mc:AlternateContent>. We need to replace the entire
  // parent drawing element — not just the inner paragraph.
  //
  // Walk backwards from the tag to find the opening <w:drawing or <mc:AlternateContent
  const beforeTag = docXml.slice(0, tagIndex);

  // Try <w:drawing first (most common), then <mc:AlternateContent
  let shapeStart = -1;
  let shapeOpenTag = '';
  let shapeCloseTag = '';

  const drawingIdx = beforeTag.lastIndexOf('<w:drawing');
  const altContentIdx = beforeTag.lastIndexOf('<mc:AlternateContent');

  if (drawingIdx !== -1 && drawingIdx > altContentIdx) {
    shapeStart   = drawingIdx;
    shapeOpenTag = '<w:drawing';
    shapeCloseTag = '</w:drawing>';
  } else if (altContentIdx !== -1) {
    shapeStart    = altContentIdx;
    shapeOpenTag  = '<mc:AlternateContent';
    shapeCloseTag = '</mc:AlternateContent>';
  }

  if (shapeStart === -1) {
    log(`  WARNING: could not find parent shape element for "${field_name}"`);
    return;
  }

  // Find the matching closing tag after the tag position
  const shapeEnd = docXml.indexOf(shapeCloseTag, tagIndex);
  if (shapeEnd === -1) {
    log(`  WARNING: could not find closing "${shapeCloseTag}" for "${field_name}"`);
    return;
  }

  const fullShapeEnd = shapeEnd + shapeCloseTag.length;
  log(`  Replacing shape from index ${shapeStart} to ${fullShapeEnd} (was ${shapeOpenTag}...${shapeCloseTag})`);

  // Replace the entire shape with our inline image drawing
  // The drawing goes inside a <w:r> run inside the same paragraph structure
  const newDocXml = docXml.slice(0, shapeStart) + inlineDrawing + docXml.slice(fullShapeEnd);
  zip.file(docPath, newDocXml);
  log(`  Shape replaced successfully`);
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