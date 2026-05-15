const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll } = require('./d1');

const EMU_PER_MM = 36000;

async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  const templateBuffer = await download(templateR2Key);
  const zip = new PizZip(templateBuffer);

  // The docx tag is {type:image:fieldname} but DB stores just fieldname.
  // docxtemplater resolves tags by their full key, so we must use
  // "type:image:fieldname" as the key — not just "fieldname".
  const sentinelMap = {};
  for (const img of imageFields) {
    sentinelMap[`type:image:${img.field_name}`] = `\uE000IMG_${img.field_name}\uE001`;
  }

  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: (part) => {
      if (sentinelMap[part.value] !== undefined) return sentinelMap[part.value];
      return '';
    },
  });

  doc.render(fieldData);

  const renderedZip = doc.getZip();

  for (const imgField of imageFields) {
    try {
      await injectImage(renderedZip, imgField);
    } catch (err) {
      console.error(`Image injection failed for ${imgField.field_name}:`, err.message);
    }
  }

  return renderedZip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function injectImage(zip, imgField) {
  const { field_name, r2_key, coords } = imgField;

  const widthEmu  = Math.round(coords.width  * EMU_PER_MM);
  const heightEmu = Math.round(coords.height * EMU_PER_MM);
  const widthPx   = Math.round((coords.width  / 25.4) * 96);
  const heightPx  = Math.round((coords.height / 25.4) * 96);

  const rawBuffer = await download(r2_key);
  const imgBuffer = await sharp(rawBuffer)
    .resize(widthPx, heightPx, { fit: 'fill' })
    .png()
    .toBuffer();

  // Add image file into zip
  const imgPath = `word/media/img_${field_name}.png`;
  zip.file(imgPath, imgBuffer);

  // Add relationship
  const rId = `rIdImg_${field_name}`;
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml  = zip.file(relsPath).asText();
  const newRel   = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img_${field_name}.png"/>`;
  zip.file(relsPath, relsXml.replace('</Relationships>', `${newRel}</Relationships>`));

  // Build inline drawing XML
  const drawingXml = `<w:drawing>
    <wp:inline distT="0" distB="0" distL="0" distR="0"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
      <wp:extent cx="${widthEmu}" cy="${heightEmu}"/>
      <wp:effectExtent l="0" t="0" r="0" b="0"/>
      <wp:docPr id="1" name="img_${field_name}"/>
      <wp:cNvGraphicFramePr>
        <a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/>
      </wp:cNvGraphicFramePr>
      <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <pic:nvPicPr>
              <pic:cNvPr id="1" name="img_${field_name}"/>
              <pic:cNvPicPr/>
            </pic:nvPicPr>
            <pic:blipFill>
              <a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
              <a:stretch><a:fillRect/></a:stretch>
            </pic:blipFill>
            <pic:spPr>
              <a:xfrm>
                <a:off x="0" y="0"/>
                <a:ext cx="${widthEmu}" cy="${heightEmu}"/>
              </a:xfrm>
              <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
            </pic:spPr>
          </pic:pic>
        </a:graphicData>
      </a:graphic>
    </wp:inline>
  </w:drawing>`;

  // Find the exact paragraph containing our sentinel and replace ONLY that one.
  // Split on </w:p> boundaries — never match across multiple paragraphs.
  const docPath  = 'word/document.xml';
  const docXml   = zip.file(docPath).asText();
  const sentinel = `\uE000IMG_${field_name}\uE001`;

  const parts = docXml.split('</w:p>');
  let found = false;

  const replacementPara = `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r>${drawingXml}</w:r></w:p>`;

  const newParts = parts.map((part) => {
    if (!found && part.includes(sentinel)) {
      found = true;
      // Walk back to the opening <w:p of this paragraph
      const paraStart = part.lastIndexOf('<w:p');
      if (paraStart === -1) return part + '</w:p>';
      const before = part.slice(0, paraStart);
      return before + replacementPara;
    }
    return part === '' ? '' : part + '</w:p>';
  });

  if (!found) {
    console.warn(`Sentinel not found in document XML for field: ${field_name}`);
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