const express = require('express');
const { queryOne, queryAll } = require('../services/d1');
const { generateDocument, buildImageFields } = require('../services/generator');

const router = express.Router();

// GET /api/share/:token — public, no auth
router.get('/:token', async (req, res) => {
  try {
    const share = await queryOne(
      'SELECT * FROM document_shares WHERE token = ?',
      [req.params.token]
    );

    if (!share) return res.status(404).json({ error: 'Share link not found' });

    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Share link has expired' });
    }

    const doc = await queryOne(
      `SELECT d.*, t.name as template_name, u.name as user_name
       FROM documents d
       JOIN templates t ON t.id = d.template_id
       JOIN users u ON u.id = d.user_id
       WHERE d.id = ?`,
      [share.document_id]
    );

    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const docData = await queryOne('SELECT data FROM document_data WHERE document_id = ?', [doc.id]);

    res.json({
      document: {
        id: doc.id,
        doc_number: doc.doc_number,
        name: doc.name,
        status: doc.status,
        template_name: doc.template_name,
        user_name: doc.user_name,
        created_at: doc.created_at,
      },
      data: docData ? JSON.parse(docData.data) : {},
      expires_at: share.expires_at,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch shared document' });
  }
});

// GET /api/share/:token/download — public download
router.get('/:token/download', async (req, res) => {
  try {
    const share = await queryOne(
      'SELECT * FROM document_shares WHERE token = ?',
      [req.params.token]
    );

    if (!share) return res.status(404).json({ error: 'Share link not found' });
    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Share link has expired' });
    }

    const doc = await queryOne('SELECT * FROM documents WHERE id = ?', [share.document_id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const template = await queryOne('SELECT * FROM templates WHERE id = ?', [doc.template_id]);
    const docData = await queryOne('SELECT data FROM document_data WHERE document_id = ?', [doc.id]);
    const fieldData = docData ? JSON.parse(docData.data) : {};
    const imageFields = await buildImageFields(doc.template_id, doc.id);

    const buffer = await generateDocument(template.r2_key, fieldData, imageFields);
    const filename = `${doc.doc_number}-${doc.name.replace(/[^a-z0-9]/gi, '_')}.docx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate document' });
  }
});

module.exports = router;
