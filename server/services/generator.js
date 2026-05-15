const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const sharp = require('sharp');
const { download } = require('./r2');
const { queryAll } = require('./d1');

// EMU (English Metric Units) per mm — the unit docx XML uses for dimensions/positions
const EMU_PER_MM = 36000;

/**
 * Inject images directly into the docx XML after docxtemplater renders text fields.
 *
 * Strategy:
 *   1. Render all text/date/number/select fields with docxtemplater normally.
 *   2. For each image field, find the placeholder paragraph that contains
 *      {field_name} (which docxtemplater left as an empty string since we
 *      pass nullGetter → ''), replace the entire paragraph XML with a
 *      properly positioned <w:drawing> block embedding the image as a
 *      base64 relationship.
 *
 * Coordinates from image_coords are in mm (x, y from top-left of page,
 * width, height). We use inline drawing sized to width×height; the x/y
 * position is handled by the template author placing the placeholder at
 * the right spot — we just size the image correctly so it fills the box.
 */
async function generateDocument(templateR2Key, fieldData, imageFields = []) {
  const templateBuffer = await download(templateR2Key);
  const zip = new PizZip(templateBuffer);

  // ── Step 1: render text fields ──────────────────────────────────────────
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => '',
  });

  // Pass only non-image field data so docxtemplater doesn't choke on image tags
  const textData = { ...fieldData };
  for (const img of imageFields) {
    // Set to empty string — the placeholder paragraph stays but is empty
    textData[img.field_name] = '';
  }

  doc.render(textData);

  // Get the rendered zip back
  const renderedZip = doc.getZip();

  // ── Step 2: inject each image into the XML ───────────────────────────────
  for (const imgField of imageFields) {
    try {
      await injectImage(renderedZip, imgField);
    } catch (err) {
      console.error(`Image injection failed for ${imgField.field_name}:`, err.message);
    }
  }

  return renderedZip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Inject a single image into the rendered zip.
 * Finds the paragraph containing the (now-empty) placeholder text and
 * replaces it with a <w:drawing> inline image at the correct size.
 */
async function injectImage(zip, imgField) {
  const { field_name, r2_key, coords } = imgField;

  // Download + resize to the exact canvas dimensions
  const rawBuffer = await download(r2_key);
  const widthEmu  = Math.round(coords.width  * EMU_PER_MM);
  const heightEmu = Math.round(coords.height * EMU_PER_MM);

  // Convert mm → px at 96 dpi for the resize target
  const widthPx  = Math.round((coords.width  / 25.4) * 96);
  const heightPx = Math.round((coords.height / 25.4) * 96);

  const imgBuffer = await sharp(rawBuffer)
    .resize(widthPx, heightPx, { fit: 'fill' })
    .png()
    .toBuffer();

  const base64 = imgBuffer.toString('base64');

  // Add image as a relationship in word/_rels/document.xml.rels
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml  = zip.file(relsPath).asText();
  const rId      = `rIdImg_${field_name}`;

  // Add the image file into the zip
  const imgPath = `word/media/img_${field_name}.png`;
  zip.file(imgPath, imgBuffer);

  // Insert relationship before closing tag
  const newRel = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img_${field_name}.png"/>`;
  const updatedRels = relsXml.replace('</Relationships>', `${newRel}</Relationships>`);
  zip.file(relsPath, updatedRels);

  // Build the <w:drawing> XML for an inline image
  const drawingXml = `<w:drawing>
    <wp:inline distT="0" distB="0" distL="0" distR="0">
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

  // Find and replace the placeholder paragraph in document.xml
  // docxtemplater rendered {field_name} as '' — so we look for a <w:t/> or <w:t></w:t>
  // inside a paragraph that previously held the tag. We search for the field_name
  // in the raw XML as a nearby marker won't exist post-render, so we embed a
  // sentinel comment during text render phase instead.
  //
  // Simpler reliable approach: scan paragraphs for ones that are now completely
  // empty (only whitespace <w:t>) and were adjacent to our field. Since docxtemplater
  // clears the tag text to '', we tag them with a data attribute during the
  // nullGetter phase — but that's complex. Instead we use a two-pass approach:
  // before rendering we mark the paragraph, after we find the marker.
  //
  // Actually the cleanest: we keep the field_name as the tag value in a comment node.
  // But we already rendered. So: find paragraphs containing ONLY empty runs.
  // This is reliable because template authors put image placeholders in their own paragraph.

  const docPath = 'word/document.xml';
  let docXml = zip.file(docPath).asText();

  // Replace a run containing exactly our sentinel value.
  // After docxtemplater renders {field_name} with '' the run becomes <w:t></w:t> or <w:t/>.
  // We can't distinguish WHICH empty paragraph is ours if there are multiple image fields.
  // Solution: we re-run with the field_name as the value (not '') so it's findable,
  // then replace. But we already rendered...
  //
  // Best practical solution: embed a unique invisible sentinel as the tag value,
  // then find+replace it. We'll use a Unicode private use area char as sentinel.
  // Since we already rendered with '' above, let's instead use a different approach:
  // render each image field with a unique sentinel string, find it, replace with drawing.

  // Find the sentinel we placed (see renderWithSentinels below — this function
  // is called from generateDocument which uses sentinels, not empty strings).
  const sentinel = `\u{E000}IMG_${field_name}\u{E001}`;

  // The sentinel appears inside a <w:t> element. Replace the entire parent <w:p> 
  // that contains the sentinel with a paragraph holding the drawing.
  const sentinelEscaped = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const paraRegex = new RegExp(`<w:p[ >][^]*?${sentinelEscaped}[^]*?</w:p>`, 'g');

  const replacementPara = `<w:p>
    <w:pPr><w:jc w:val="left"/></w:pPr>
    <w:r>${drawingXml}</w:r>
  </w:p>`;

  const newDocXml = docXml.replace(paraRegex, replacementPara);

  if (newDocXml === docXml) {
    console.warn(`Sentinel not found in document XML for field: ${field_name}`);
  }

  zip.file(docPath, newDocXml);
}

/**
 * Generate document — uses sentinels for image placeholders so we can
 * reliably locate them post-render and swap in real images.
 */
async function generateDocument_v2(templateR2Key, fieldData, imageFields = []) {
  const templateBuffer = await download(templateR2Key);
  const zip = new PizZip(templateBuffer);

  // Build sentinel map: field_name → unique private-use unicode sentinel
  const sentinelMap = {};
  for (const img of imageFields) {
    sentinelMap[img.field_name] = `\u{E000}IMG_${img.field_name}\u{E001}`;
  }

  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: (part) => {
      // If this tag is an image field, return our sentinel so we can find it later
      if (sentinelMap[part.value]) return sentinelMap[part.value];
      return '';
    },
  });

  doc.render(fieldData);

  const renderedZip = doc.getZip();

  // Inject each image by finding its sentinel in the XML
  for (const imgField of imageFields) {
    try {
      await injectImage(renderedZip, imgField);
    } catch (err) {
      console.error(`Image injection failed for ${imgField.field_name}:`, err.message);
    }
  }

  return renderedZip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Build the full image fields array for generation.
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

module.exports = { generateDocument: generateDocument_v2, buildImageFields };
