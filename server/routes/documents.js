const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { queryAll, queryOne, run } = require('../services/d1');
const { upload: r2Upload, imageKey, presignedUrl } = require('../services/r2');
const { generateDocument, buildImageFields } = require('../services/generator');
const { nextDocNumber } = require('../services/docNumber');
const { log, Actions } = require('../services/activity');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');

const router = express.Router();

const imgStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => cb(null, `${uuidv4()}-${file.originalname}`),
});

const imgUpload = multer({
  storage: imgStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files allowed'));
  },
});

// GET /api/documents — user's documents (admins see all)
router.get('/', auth, async (req, res) => {
  try {
    const { search, status, template_id } = req.query;
    const isAdmin = req.user.role === 'admin';

    let sql = `
      SELECT d.*, t.name as template_name, t.screenshot_key as template_screenshot_key, u.name as user_name
      FROM documents d
      JOIN templates t ON t.id = d.template_id
      JOIN users u ON u.id = d.user_id
      WHERE 1=1
    `;
    const params = [];

    if (!isAdmin) { sql += ' AND d.user_id = ?'; params.push(req.user.id); }
    if (status) { sql += ' AND d.status = ?'; params.push(status); }
    if (template_id) { sql += ' AND d.template_id = ?'; params.push(template_id); }
    if (search) { sql += ' AND (d.name LIKE ? OR d.doc_number LIKE ?)'; params.push(`%${search}%`, `%${search}%`); }

    sql += ' ORDER BY d.updated_at DESC';

    if (req.query.limit) { sql += ' LIMIT ?'; params.push(parseInt(req.query.limit)); }

    const documents = await queryAll(sql, params);
    // Generate presigned URLs for template screenshots
    for (const d of documents) {
      if (d.template_screenshot_key) {
        try { d.template_screenshot_url = await presignedUrl(d.template_screenshot_key, 3600); }
        catch { d.template_screenshot_url = null; }
      } else {
        d.template_screenshot_url = null;
      }
    }

    res.json({ documents });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch documents' });
  }
});

// GET /api/documents/:id
router.get('/:id', auth, async (req, res) => {
  try {
    const doc = await queryOne(
      `SELECT d.*, t.name as template_name, t.screenshot_key as template_screenshot_key, u.name as user_name
       FROM documents d
       JOIN templates t ON t.id = d.template_id
       JOIN users u ON u.id = d.user_id
       WHERE d.id = ?`,
      [req.params.id]
    );

    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    const docData = await queryOne('SELECT data FROM document_data WHERE document_id = ?', [req.params.id]);
    const fields = await queryAll(
      'SELECT * FROM fields WHERE template_id = ? ORDER BY order_index',
      [doc.template_id]
    );

    for (const field of fields) {
      if (field.field_type === 'image') {
        field.coords = await queryOne('SELECT * FROM image_coords WHERE field_id = ?', [field.id]);
      }
      if (field.options) {
        try { field.options = JSON.parse(field.options); } catch {}
      }
    }

    // Merge image preview URLs into data so the form shows existing uploads on reload.
    // Images are stored in document_images (not document_data), so we generate
    // short-lived presigned URLs and surface them as __img_url_<fieldName> keys.
    const fieldDataObj = docData ? JSON.parse(docData.data) : {};
    const uploadedImages = await queryAll(
      'SELECT field_name, r2_key FROM document_images WHERE document_id = ?',
      [req.params.id]
    );
    for (const img of uploadedImages) {
      fieldDataObj[`__img_url_${img.field_name}`] = await presignedUrl(img.r2_key, 3600);
    }

    res.json({
      document: doc,
      data: fieldDataObj,
      fields,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch document' });
  }
});

// POST /api/documents — create document from template
router.post('/', auth, imgUpload.any(), async (req, res) => {
  const tmpFiles = (req.files || []).map(f => f.path);
  try {
    const { template_id, name, data } = req.body;

    if (!template_id || !name) {
      return res.status(400).json({ error: 'template_id and name required' });
    }

    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [template_id]);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    const docId = uuidv4();
    const docNumber = await nextDocNumber();
    const fieldData = data ? JSON.parse(data) : {};

    // Save document
    await run(
      `INSERT INTO documents (id, doc_number, template_id, template_version, user_id, name, status)
       VALUES (?, ?, ?, ?, ?, ?, 'draft')`,
      [docId, docNumber, template_id, template.version, req.user.id, name]
    );

    // Save field data
    await run(
      `INSERT INTO document_data (id, document_id, data) VALUES (?, ?, ?)`,
      [uuidv4(), docId, JSON.stringify(fieldData)]
    );

    // Handle image uploads
    for (const file of req.files || []) {
      const fieldName = file.fieldname;
      const ext = path.extname(file.originalname).replace('.', '') || 'jpg';
      const key = imageKey(docId, fieldName, ext);

      const fileBuffer = fs.readFileSync(file.path);
      await r2Upload(key, fileBuffer, file.mimetype);

      await run(
        `INSERT INTO document_images (id, document_id, field_name, r2_key) VALUES (?, ?, ?, ?)`,
        [uuidv4(), docId, fieldName, key]
      );
    }

    await log(req.user.id, Actions.DOCUMENT_CREATED, 'document', docId, { template_id, name, doc_number: docNumber });

    res.status(201).json({ message: 'Document created', id: docId, doc_number: docNumber });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create document' });
  } finally {
    tmpFiles.forEach(f => { try { fs.unlinkSync(f); } catch {} });
  }
});

// PATCH /api/documents/:id — update field data
router.patch('/:id', auth, imgUpload.any(), async (req, res) => {
  const tmpFiles = (req.files || []).map(f => f.path);
  try {
    const doc = await queryOne('SELECT * FROM documents WHERE id = ?', [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (doc.status === 'final') {
      return res.status(400).json({ error: 'Cannot edit a finalised document' });
    }

    const { name, data } = req.body;

    if (name) {
      await run("UPDATE documents SET name = ?, updated_at = datetime('now') WHERE id = ?", [name, req.params.id]);
    }

    if (data) {
      const parsed = JSON.parse(data);
      const existing = await queryOne('SELECT data FROM document_data WHERE document_id = ?', [req.params.id]);
      const merged = { ...(existing ? JSON.parse(existing.data) : {}), ...parsed };

      await run(
        "UPDATE document_data SET data = ?, updated_at = datetime('now') WHERE document_id = ?",
        [JSON.stringify(merged), req.params.id]
      );
    }

    // Handle new image uploads
    for (const file of req.files || []) {
      const fieldName = file.fieldname;
      const ext = path.extname(file.originalname).replace('.', '') || 'jpg';
      const key = imageKey(req.params.id, fieldName, ext);

      const fileBuffer = fs.readFileSync(file.path);
      await r2Upload(key, fileBuffer, file.mimetype);

      // Upsert
      await run('DELETE FROM document_images WHERE document_id = ? AND field_name = ?', [req.params.id, fieldName]);
      await run(
        'INSERT INTO document_images (id, document_id, field_name, r2_key) VALUES (?, ?, ?, ?)',
        [uuidv4(), req.params.id, fieldName, key]
      );
    }

    await run("UPDATE documents SET updated_at = datetime('now') WHERE id = ?", [req.params.id]);
    await log(req.user.id, Actions.DOCUMENT_UPDATED, 'document', req.params.id);

    res.json({ message: 'Document updated' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update document' });
  } finally {
    tmpFiles.forEach(f => { try { fs.unlinkSync(f); } catch {} });
  }
});

// PATCH /api/documents/:id/status
router.patch('/:id/status', auth, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['draft', 'final'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const doc = await queryOne('SELECT * FROM documents WHERE id = ?', [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    await run("UPDATE documents SET status = ?, updated_at = datetime('now') WHERE id = ?", [status, req.params.id]);
    await log(req.user.id, Actions.DOCUMENT_FINALIZED, 'document', req.params.id, { status });

    res.json({ message: 'Status updated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// GET /api/documents/:id/download — generate and stream .docx
router.get('/:id/download', auth, async (req, res) => {
  try {
    const doc = await queryOne('SELECT * FROM documents WHERE id = ?', [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    const template = await queryOne('SELECT * FROM templates WHERE id = ?', [doc.template_id]);
    const docData = await queryOne('SELECT data FROM document_data WHERE document_id = ?', [doc.id]);
    const fieldData = docData ? JSON.parse(docData.data) : {};
    const imageFields = await buildImageFields(doc.template_id, doc.id);

    const buffer = await generateDocument(template.r2_key, fieldData, imageFields);

    const filename = `${doc.doc_number}-${doc.name.replace(/[^a-z0-9]/gi, '_')}.docx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);

    await log(req.user.id, Actions.DOCUMENT_DOWNLOADED, 'document', doc.id, { filename });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to generate document' });
  }
});

// DELETE /api/documents/:id
router.delete('/:id', auth, async (req, res) => {
  try {
    const doc = await queryOne('SELECT * FROM documents WHERE id = ?', [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    await run('DELETE FROM documents WHERE id = ?', [req.params.id]);
    await log(req.user.id, Actions.DOCUMENT_DELETED, 'document', req.params.id);

    res.json({ message: 'Document deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete document' });
  }
});

// POST /api/documents/:id/share
router.post('/:id/share', auth, async (req, res) => {
  try {
    const doc = await queryOne('SELECT * FROM documents WHERE id = ?', [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }

    const token = uuidv4().replace(/-/g, '');
    const { expires_in_days } = req.body;
    const expires_at = expires_in_days
      ? new Date(Date.now() + expires_in_days * 86400000).toISOString()
      : null;

    await run(
      'INSERT INTO document_shares (id, document_id, token, expires_at) VALUES (?, ?, ?, ?)',
      [uuidv4(), req.params.id, token, expires_at]
    );

    await log(req.user.id, Actions.DOCUMENT_SHARED, 'document', req.params.id, { token });

    res.json({ token, share_url: `/share/${token}` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create share link' });
  }
});

module.exports = router;