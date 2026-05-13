const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { queryAll, queryOne, run, batch } = require('../services/d1');
const { upload: r2Upload, remove: r2Remove, templateKey, download: r2Download } = require('../services/r2');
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
    if (file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      cb(null, true);
    } else {
      cb(new Error('Only .docx files allowed'));
    }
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
router.post('/upload', auth, adminOnly, upload.single('file'), async (req, res) => {
  const tmpFile = req.file?.path;
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { name, description, category_id } = req.body;
    if (!name) return res.status(400).json({ error: 'Template name required' });

    const templateId = uuidv4();
    const r2Key = templateKey(templateId, req.file.originalname);

    // Read file and upload to R2
    const fileBuffer = fs.readFileSync(tmpFile);
    await r2Upload(r2Key, fileBuffer, req.file.mimetype);

    // Parse tags
    const parsedFields = parseTemplate(fileBuffer);

    // Save template
    await run(
      `INSERT INTO templates (id, name, description, category_id, r2_key, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [templateId, name, description || null, category_id || null, r2Key, req.user.id]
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
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Upload failed' });
  } finally {
    if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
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
    const { fields } = req.body; // [{ id, label, required, order_index, options }]
    if (!fields?.length) return res.status(400).json({ error: 'Fields required' });

    for (const f of fields) {
      await run(
        `UPDATE fields SET label = ?, required = ?, order_index = ?, options = ?
         WHERE id = ? AND template_id = ?`,
        [f.label, f.required ? 1 : 0, f.order_index, f.options ? JSON.stringify(f.options) : null, f.id, req.params.id]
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

// GET /api/templates/:id/preview-page?page=1 — render a page of the template as PNG
// Uses LibreOffice to convert docx → PDF, then sharp to extract a page as PNG
router.get('/:id/preview-page', auth, adminOnly, async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doceasy-preview-'));

  try {
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [req.params.id]);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    // Download docx from R2
    const docxBuf = await r2Download(template.r2_key);
    const docxPath = path.join(tmpDir, 'template.docx');
    fs.writeFileSync(docxPath, docxBuf);

    // Convert docx → PNG pages via LibreOffice
    // --headless --convert-to png outputs one PNG per page: template1.png, template2.png ...
    await new Promise((resolve, reject) => {
      execFile('libreoffice', [
        '--headless',
        '--convert-to', 'png',
        '--outdir', tmpDir,
        docxPath,
      ], { timeout: 30000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`LibreOffice failed: ${stderr || err.message}`));
        resolve();
      });
    });

    // LibreOffice names output: template.png (single page) or template1.png, template2.png ...
    // Find the right page file
    const files = fs.readdirSync(tmpDir).filter(f => f.endsWith('.png'));
    files.sort();

    // Page index into sorted list
    const pageFile = files[page - 1] || files[0];
    if (!pageFile) return res.status(404).json({ error: 'No preview generated' });

    const imgBuf = fs.readFileSync(path.join(tmpDir, pageFile));

    // Also return total page count in header
    res.setHeader('X-Page-Count', files.length);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(imgBuf);
  } catch (err) {
    console.error('Preview error:', err);
    res.status(500).json({ error: err.message || 'Preview failed' });
  } finally {
    // Clean up tmp dir
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

module.exports = router;
