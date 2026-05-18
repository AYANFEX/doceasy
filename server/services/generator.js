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
  const xEmu      = Math.round(coords.x * EMU_PER_MM);
  const yEmu      = Math.round(coords.y * EMU_PER_MM);

  log(`  coords — x:${coords.x}mm y:${coords.y}mm w:${coords.width}mm h:${coords.height}mm`);
  log(`  EMU    — x:${xEmu} y:${yEmu} w:${widthEmu} h:${heightEmu}`);

  const rawBuffer = await download(r2_key);
  const imgBuffer = await sharp(rawBuffer)
    .resize(widthPx, heightPx, { fit: 'fill' })
    .png()
    .toBuffer();

  zip.file(`word/media/img_${field_name}.png`, imgBuffer);

  // Register PNG content type if not already present
  const ctPath = '[Content_Types].xml';
  const ctXml  = zip.file(ctPath).asText();
  if (!ctXml.includes('Extension="png"')) {
    zip.file(ctPath, ctXml.replace(
      '<Types ',
      '<Types '
    ).replace(
      '</Types>',
      '<Default Extension="png" ContentType="image/png"/></Types>'
    ));
    log(`  Registered PNG content type`);
  }

  const rId      = `rIdImg_${field_name}`;
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml  = zip.file(relsPath).asText();
  const newRel   = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img_${field_name}.png"/>`;
  zip.file(relsPath, relsXml.replace('</Relationships>', `${newRel}</Relationships>`));

  // Anchored drawing — floats at absolute x/y position, text flows behind/around it
  // simplePos=0 means use positionH/positionV for placement (not simplePos x/y)
  // layoutInCell=0, allowOverlap=1 — behaves like a floating shape layer
  const anchoredDrawing = `<w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251658240" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${xEmu}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${yEmu}</wp:posOffset></wp:positionV><wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="1" name="img_${field_name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="img_${field_name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing>`;

  const docPath  = 'word/document.xml';
  const docXml   = zip.file(docPath).asText();
  const tagText  = `type:image:${field_name}`;
  const tagIndex = docXml.indexOf(tagText);

  if (tagIndex === -1) {
    log(`  WARNING: tag "${tagText}" not found in document.xml`);
    return;
  }

  const beforeTag   = docXml.slice(0, tagIndex);
  const altIdx      = beforeTag.lastIndexOf('<mc:AlternateContent');
  const drawingIdx  = beforeTag.lastIndexOf('<w:drawing');

  let shapeStart, shapeCloseTag;

  // ALWAYS prefer mc:AlternateContent if present — it wraps the w:drawing
  // and also contains a VML fallback. If we only replace the inner w:drawing,
  // WPS/older renderers fall back to the VML and ignore our image.
  if (altIdx !== -1 && altIdx > drawingIdx) {
    shapeStart    = altIdx;
    shapeCloseTag = '</mc:AlternateContent>';
  } else if (drawingIdx !== -1) {
    shapeStart    = drawingIdx;
    shapeCloseTag = '</w:drawing>';
  } else {
    log(`  WARNING: could not find parent shape element for "${field_name}"`);
    return;
  }

  const shapeEnd    = docXml.indexOf(shapeCloseTag, tagIndex);
  if (shapeEnd === -1) {
    log(`  WARNING: could not find closing "${shapeCloseTag}"`);
    return;
  }

  const fullShapeEnd = shapeEnd + shapeCloseTag.length;
  log(`  Replacing shape [${shapeStart}→${fullShapeEnd}] with anchored drawing`);

  // If we're replacing an mc:AlternateContent, we need BOTH Choice variants
  // so the image renders in Word (wpml14) AND WPS (wps).
  // We also keep a simple Fallback with the drawing for maximum compatibility.
  let replacement;
  if (shapeCloseTag === '</mc:AlternateContent>') {
    replacement = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="wps">${anchoredDrawing}</mc:Choice><mc:Choice Requires="wpml14">${anchoredDrawing}</mc:Choice><mc:Fallback>${anchoredDrawing}</mc:Fallback></mc:AlternateContent>`;
  } else {
    replacement = anchoredDrawing;
  }

  zip.file(docPath, docXml.slice(0, shapeStart) + replacement + docXml.slice(fullShapeEnd));
  log(`  Done`);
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