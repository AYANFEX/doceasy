const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll } = require('./d1');

const EMU_PER_MM = 36000;

const log = (msg) => console.log(`[GENERATOR] ${new Date().toISOString()} — ${msg}`);

async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  log(`START — template: ${templateR2Key}, imageFields: ${imageFields.length}, textFields: ${Object.keys(fieldData).length}`);
  const t0 = Date.now();

  log('Downloading template from R2...');
  const templateBuffer = await download(templateR2Key);
  log(`Template downloaded — ${templateBuffer.length} bytes (${Date.now() - t0}ms)`);

  const zip = new PizZip(templateBuffer);

  // Dump the raw document.xml so we can see exactly what the tag looks like
  const rawXml = zip.file('word/document.xml').asText();
  log(`document.xml length: ${rawXml.length} chars`);

  // Log every occurrence of "image" in the XML so we can see tag format
  const imageMatches = [...rawXml.matchAll(/[^<]{0,30}image[^>]{0,30}/g)].map(m => m[0]);
  log(`"image" occurrences in raw XML (${imageMatches.length}): ${JSON.stringify(imageMatches.slice(0, 10))}`);

  for (const imgField of imageFields) {
    log(`--- Processing image field: "${imgField.field_name}", r2_key: "${imgField.r2_key}", coords: ${JSON.stringify(imgField.coords)}`);
    try {
      const t1 = Date.now();
      await injectImageBeforeRender(zip, imgField, rawXml);
      log(`Image injection done for "${imgField.field_name}" (${Date.now() - t1}ms)`);
    } catch (err) {
      log(`ERROR injecting image "${imgField.field_name}": ${err.message}`);
      console.error(err);
    }
  }

  log('Running docxtemplater render...');
  const t2 = Date.now();
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => '',
  });

  doc.render(fieldData);
  log(`docxtemplater render done (${Date.now() - t2}ms)`);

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
  log(`  EMU: ${widthEmu}x${heightEmu}, px: ${widthPx}x${heightPx}`);

  log(`  Downloading image from R2: ${r2_key}`);
  const rawBuffer = await download(r2_key);
  log(`  Image downloaded: ${rawBuffer.length} bytes`);

  const imgBuffer = await sharp(rawBuffer)
    .resize(widthPx, heightPx, { fit: 'fill' })
    .png()
    .toBuffer();
  log(`  sharp processed: ${imgBuffer.length} bytes`);

  const imgPath = `word/media/img_${field_name}.png`;
  zip.file(imgPath, imgBuffer);
  log(`  Added to zip: ${imgPath}`);

  const rId      = `rIdImg_${field_name}`;
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml  = zip.file(relsPath).asText();
  const newRel   = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img_${field_name}.png"/>`;
  zip.file(relsPath, relsXml.replace('</Relationships>', `${newRel}</Relationships>`));
  log(`  Relationship added: ${rId}`);

  const drawingXml = `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="img_${field_name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="img_${field_name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;

  const docPath = 'word/document.xml';
  const docXml  = zip.file(docPath).asText();
  const tagText = `type:image:${field_name}`;

  log(`  Searching for tag: "${tagText}" in document.xml...`);

  // Log the 200 chars around where the tag appears (if it does)
  const tagIdx = docXml.indexOf(tagText);
  if (tagIdx === -1) {
    log(`  TAG NOT FOUND — dumping first 500 chars of document.xml for inspection:`);
    log(`  ${docXml.slice(0, 500)}`);
  } else {
    log(`  Tag found at index ${tagIdx}`);
    log(`  Context: ...${docXml.slice(Math.max(0, tagIdx - 100), tagIdx + 100)}...`);
  }

  const parts = docXml.split('</w:p>');
  log(`  Total paragraphs: ${parts.length}`);
  let found = false;

  const replacementPara = `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r>${drawingXml}</w:r></w:p>`;

  const newParts = parts.map((part, i) => {
    if (!found && part.includes(tagText)) {
      found = true;
      log(`  Tag found in paragraph chunk #${i}`);
      const paraStart = part.lastIndexOf('<w:p');
      if (paraStart === -1) return replacementPara;
      const before = part.slice(0, paraStart);
      return before + replacementPara;
    }
    return part === '' ? '' : part + '</w:p>';
  });

  if (!found) {
    log(`  WARNING: tag "${tagText}" not found in any paragraph chunk`);
  } else {
    log(`  Paragraph replaced successfully`);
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
