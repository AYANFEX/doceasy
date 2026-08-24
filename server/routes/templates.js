const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { queryAll, queryOne, run, batch } = require('../services/d1');
const { upload: r2Upload, remove: r2Remove, templateKey, download: r2Download, presignedUrl } = require('../services/r2');
const { parseTemplate } = require('../services/parser');
const { log, Actions } = require('../services/activity');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');

const router = express.Router();

const multerStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => cb(null, `${uuidv4()}-${file.originalname}`),
});

const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (req, file, cb) => {
    const isDocx = file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const isImage = file.mimetype.startsWith('image/');
    if (isDocx || isImage) cb(null, true);
    else cb(new Error('Only .docx or image files allowed'));
  },
});

// GET /api/templates — all active templates (auth required)
router.get('/', auth, async (req, res) => {
  try {
    const { category, search } = req.query;
    let sql = `
      SELECT t.*, tc.name as category_name, tc.color as category_color,
             u.name as created_by_name,
             COUNT(f.id) as field_count
      FROM templates t
      LEFT JOIN template_categories tc ON tc.id = t.category_id
      LEFT JOIN users u ON u.id = t.created_by
      LEFT JOIN fields f ON f.template_id = t.id
      WHERE t.is_active = 1
    `;
    const params = [];

    if (category) { sql += ' AND t.category_id = ?'; params.push(category); }
    if (search) { sql += ' AND t.name LIKE ?'; params.push(`%${search}%`); }

    sql += ' GROUP BY t.id ORDER BY t.created_at DESC';

    const templates = await queryAll(sql, params);

    // Generate short-lived presigned URLs for screenshots
    for (const t of templates) {
      if (t.screenshot_key) {
        try { t.screenshot_url = await presignedUrl(t.screenshot_key, 3600); }
        catch { t.screenshot_url = null; }
      } else {
        t.screenshot_url = null;
      }
    }

    res.json({ templates });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch templates' });
  }
});

// GET /api/templates/:id
router.get('/:id', auth, async (req, res) => {
  try {
    const template = await queryOne(
      `SELECT t.*, tc.name as category_name, u.name as created_by_name
       FROM templates t
       LEFT JOIN template_categories tc ON tc.id = t.category_id
       LEFT JOIN users u ON u.id = t.created_by
       WHERE t.id = ? AND t.is_active = 1`,
      [req.params.id]
    );
    if (!template) return res.status(404).json({ error: 'Template not found' });

    const fields = await queryAll(
      'SELECT * FROM fields WHERE template_id = ? ORDER BY order_index',
      [req.params.id]
    );

    // For image fields, get coords
    for (const field of fields) {
      if (field.field_type === 'image') {
        field.coords = await queryOne(
          'SELECT * FROM image_coords WHERE field_id = ?',
          [field.id]
        );
      }
      if (field.options) {
        try { field.options = JSON.parse(field.options); } catch {}
      }
    }

    res.json({ template, fields });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch template' });
  }
});

// POST /api/templates/upload — admin only
router.post('/upload', auth, adminOnly, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'screenshot', maxCount: 1 }]), async (req, res) => {
  const tmpFile = req.files?.file?.[0]?.path;
  const tmpScreenshot = req.files?.screenshot?.[0]?.path;
  try {
    if (!req.files?.file?.[0]) return res.status(400).json({ error: 'No .docx file uploaded' });

    const { name, description, category_id } = req.body;
    if (!name) return res.status(400).json({ error: 'Template name required' });

    const templateId = uuidv4();
    const docxFile = req.files.file[0];
    const r2Key = templateKey(templateId, docxFile.originalname);

    // Upload docx to R2
    const fileBuffer = fs.readFileSync(tmpFile);
    await r2Upload(r2Key, fileBuffer, docxFile.mimetype);

    // Upload screenshot to R2 if provided
    let screenshotKey = null;
    if (tmpScreenshot) {
      const ssFile = req.files.screenshot[0];
      screenshotKey = `screenshots/${templateId}-${ssFile.originalname}`;
      const ssBuffer = fs.readFileSync(tmpScreenshot);
      await r2Upload(screenshotKey, ssBuffer, ssFile.mimetype);
    }

    // Parse tags
    const parsedFields = parseTemplate(fileBuffer);

    // Save template
    await run(
      `INSERT INTO templates (id, name, description, category_id, r2_key, screenshot_key, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [templateId, name, description || null, category_id || null, r2Key, screenshotKey, req.user.id]
    );

    // Save fields
    for (let i = 0; i < parsedFields.length; i++) {
      const f = parsedFields[i];
      const fieldId = uuidv4();
      await run(
        `INSERT INTO fields (id, template_id, field_name, field_type, label, required, order_index)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [fieldId, templateId, f.field_name, f.field_type, f.label, 1, i]
      );
    }

    await log(req.user.id, Actions.TEMPLATE_CREATED, 'template', templateId, { name, fields: parsedFields.length });

    res.status(201).json({
      message: 'Template uploaded',
      id: templateId,
      fields: parsedFields,
      has_screenshot: !!screenshotKey,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Upload failed' });
  } finally {
    if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    if (tmpScreenshot && fs.existsSync(tmpScreenshot)) fs.unlinkSync(tmpScreenshot);
  }
});

// PATCH /api/templates/:id — admin only
router.patch('/:id', auth, adminOnly, async (req, res) => {
  try {
    const { name, description, category_id } = req.body;
    const updates = [];
    const params = [];

    if (name) { updates.push('name = ?'); params.push(name); }
    if (typeof description !== 'undefined') { updates.push('description = ?'); params.push(description); }
    if (typeof category_id !== 'undefined') { updates.push('category_id = ?'); params.push(category_id); }

    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });

    updates.push("updated_at = datetime('now')");
    params.push(req.params.id);

    await run(`UPDATE templates SET ${updates.join(', ')} WHERE id = ?`, params);
    await log(req.user.id, Actions.TEMPLATE_UPDATED, 'template', req.params.id, req.body);

    res.json({ message: 'Template updated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update template' });
  }
});

// DELETE /api/templates/:id — admin only
router.delete('/:id', auth, adminOnly, async (req, res) => {
  try {
    await run('UPDATE templates SET is_active = 0 WHERE id = ?', [req.params.id]);
    await log(req.user.id, Actions.TEMPLATE_DELETED, 'template', req.params.id);
    res.json({ message: 'Template deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete template' });
  }
});

// POST /api/templates/:id/fields — update field config (label, required, order)
router.post('/:id/fields', auth, adminOnly, async (req, res) => {
  try {
    const { fields } = req.body; // [{ id, label, placeholder, required, order_index, options }]
    if (!fields?.length) return res.status(400).json({ error: 'Fields required' });

    for (const f of fields) {
      await run(
        `UPDATE fields SET label = ?, placeholder = ?, required = ?, order_index = ?, options = ?
         WHERE id = ? AND template_id = ?`,
        [f.label, f.placeholder || null, f.required ? 1 : 0, f.order_index, f.options ? JSON.stringify(f.options) : null, f.id, req.params.id]
      );
    }

    res.json({ message: 'Fields updated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update fields' });
  }
});

// POST /api/templates/:id/image-coords — save canvas drawing for image field
router.post('/:id/image-coords', auth, adminOnly, async (req, res) => {
  try {
    const { field_id, page, x, y, width, height } = req.body;

    if (!field_id || !width || !height) {
      return res.status(400).json({ error: 'field_id, width, height required' });
    }

    // Upsert — delete existing then insert
    await run('DELETE FROM image_coords WHERE field_id = ?', [field_id]);
    await run(
      `INSERT INTO image_coords (id, field_id, page, x, y, width, height)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [uuidv4(), field_id, page || 1, x || 0, y || 0, width, height]
    );

    res.json({ message: 'Image coordinates saved' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save image coordinates' });
  }
});

// POST /api/templates/:id/screenshot — upload/replace screenshot in edit mode
router.post('/:id/screenshot', auth, adminOnly, upload.single('screenshot'), async (req, res) => {
  const tmpFile = req.file?.path;
  try {
    if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [req.params.id]);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    // Remove old screenshot from R2 if exists
    if (template.screenshot_key) {
      try { await r2Remove(template.screenshot_key); } catch {}
    }

    const screenshotKey = `screenshots/${req.params.id}-${req.file.originalname}`;
    const ssBuffer = fs.readFileSync(tmpFile);
    await r2Upload(screenshotKey, ssBuffer, req.file.mimetype);
    await run(`UPDATE templates SET screenshot_key = ?, updated_at = datetime('now') WHERE id = ?`, [screenshotKey, req.params.id]);

    res.json({ message: 'Screenshot updated', has_screenshot: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Screenshot upload failed' });
  } finally {
    if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

// GET /api/templates/:id/preview — screenshot underlay + mammoth text overlay as HTML page
router.get('/:id/preview', auth, adminOnly, async (req, res) => {
  try {
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [req.params.id]);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    const mammoth = require('mammoth');
    const docxBuf = await r2Download(template.r2_key);
    const { value: bodyHtml } = await mammoth.convertToHtml({ buffer: docxBuf });

    // Build screenshot underlay if available
    let screenshotDataUrl = '';
    if (template.screenshot_key) {
      try {
        const ssBuf = await r2Download(template.screenshot_key);
        const b64 = ssBuf.toString('base64');
        // Detect mime from key extension
        const ext = template.screenshot_key.split('.').pop().toLowerCase();
        const mime = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
        screenshotDataUrl = `data:${mime};base64,${b64}`;
      } catch {}
    }

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; }
  body { background: #f0f0f0; font-family: 'Times New Roman', Times, serif; font-size: 12pt; line-height: 1.5; }
  .page {
    position: relative;
    width: 210mm; min-height: 297mm;
    margin: 0 auto;
    background: #fff;
    box-shadow: 0 2px 8px rgba(0,0,0,0.15);
  }
  .screenshot-layer {
    position: absolute; inset: 0;
    width: 100%; height: 100%;
    object-fit: fill;
    display: ${screenshotDataUrl ? 'block' : 'none'};
  }
  .text-layer {
    position: relative;
    padding: 20mm;
    opacity: 0.28;
    mix-blend-mode: multiply;
  }
  .text-layer.hidden { opacity: 0; }
  h1 { font-size: 18pt; margin-bottom: 8pt; }
  h2 { font-size: 14pt; margin-bottom: 6pt; }
  p  { margin-bottom: 6pt; }
  table { border-collapse: collapse; width: 100%; margin-bottom: 8pt; }
  td, th { border: 1px solid #ccc; padding: 4pt 6pt; }
</style>
</head>
<body>
<div class="page" id="page">
  ${screenshotDataUrl ? `<img class="screenshot-layer" src="${screenshotDataUrl}" alt="">` : ''}
  <div class="text-layer" id="text-layer">${bodyHtml}</div>
</div>
<script>
  // Expose toggle to parent
  window.setTextVisible = (v) => {
    document.getElementById('text-layer').classList.toggle('hidden', !v);
  };
</script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.send(html);
  } catch (err) {
    console.error('Preview error:', err);
    res.status(500).json({ error: err.message || 'Preview failed' });
  }
});

// GET /api/templates/:id/download — download template .docx
router.get('/:id/download', auth, adminOnly, async (req, res) => {
  try {
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [req.params.id]);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    const buffer = await r2Download(template.r2_key);
    const filename = `${template.name.replace(/[^a-z0-9]/gi, '_')}.docx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);

    await log(req.user.id, Actions.TEMPLATE_DOWNLOADED, 'template', template.id, { filename });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to download template' });
  }
});

// POST /api/templates/:id/replace-file — replace template .docx file and update fields
router.post('/:id/replace-file', auth, adminOnly, upload.single('file'), async (req, res) => {
  const tmpFile = req.file?.path;
  try {
    if (!req.file) return res.status(400).json({ error: 'No .docx file uploaded' });

    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [req.params.id]);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    const docxFile = req.file;
    const r2Key = templateKey(template.id, docxFile.originalname);

    // Upload new docx to R2
    const fileBuffer = fs.readFileSync(tmpFile);
    await r2Upload(r2Key, fileBuffer, docxFile.mimetype);

    // Remove old R2 object if different
    if (template.r2_key && template.r2_key !== r2Key) {
      try { await r2Remove(template.r2_key); } catch {}
    }

    // Parse new tags
    const parsedFields = parseTemplate(fileBuffer);

    // Get existing fields
    const existingFields = await queryAll('SELECT * FROM fields WHERE template_id = ?', [template.id]);
    const existingMap = new Map(existingFields.map(f => [f.field_name, f]));

    // Update template (increment version)
    await run(
      `UPDATE templates SET r2_key = ?, version = version + 1, updated_at = datetime('now') WHERE id = ?`,
      [r2Key, template.id]
    );

    // Reconcile fields
    const newFieldNames = new Set(parsedFields.map(f => f.field_name));

    for (const ef of existingFields) {
      if (!newFieldNames.has(ef.field_name)) {
        await run('DELETE FROM fields WHERE id = ?', [ef.id]);
      }
    }

    for (let i = 0; i < parsedFields.length; i++) {
      const f = parsedFields[i];
      if (existingMap.has(f.field_name)) {
        await run('UPDATE fields SET order_index = ? WHERE id = ?', [i, existingMap.get(f.field_name).id]);
      } else {
        const fieldId = uuidv4();
        await run(
          `INSERT INTO fields (id, template_id, field_name, field_type, label, required, order_index)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [fieldId, template.id, f.field_name, f.field_type, f.label, 1, i]
        );
      }
    }

    const updatedFields = await queryAll('SELECT * FROM fields WHERE template_id = ? ORDER BY order_index', [template.id]);

    await log(req.user.id, Actions.TEMPLATE_UPDATED, 'template', template.id, { action: 'replace_file', fields: updatedFields.length });

    res.json({
      message: 'Template file replaced successfully',
      fields: updatedFields,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Failed to replace template file' });
  } finally {
    if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

module.exports = router;