const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { queryAll, queryOne, run } = require('../services/d1');
const { processAiChat } = require('../services/ai');
const auth = require('../middleware/auth');

const router = express.Router();
router.use(auth);

const uploadDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, `${uuidv4()}-${file.originalname}`),
});

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// GET /api/ai/conversations
router.get('/conversations', async (req, res) => {
  try {
    const conversations = await queryAll(
      'SELECT * FROM ai_conversations WHERE user_id = ? ORDER BY updated_at DESC',
      [req.user.id]
    );
    res.json({ conversations });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

// POST /api/ai/conversations
router.post('/conversations', async (req, res) => {
  try {
    const { title } = req.body;
    const convId = uuidv4();
    const convTitle = title || 'New Conversation';

    await run(
      'INSERT INTO ai_conversations (id, user_id, title) VALUES (?, ?, ?)',
      [convId, req.user.id, convTitle]
    );

    const conversation = await queryOne('SELECT * FROM ai_conversations WHERE id = ?', [convId]);
    res.status(201).json({ conversation });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// GET /api/ai/conversations/:id
router.get('/conversations/:id', async (req, res) => {
  try {
    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    const messages = await queryAll(
      'SELECT * FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC',
      [req.params.id]
    );

    const formattedMessages = messages.map(m => ({
      ...m,
      tool_calls: m.tool_calls ? JSON.parse(m.tool_calls) : null,
      tool_results: m.tool_results ? JSON.parse(m.tool_results) : null
    }));

    res.json({ conversation, messages: formattedMessages });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch conversation' });
  }
});

// POST /api/ai/conversations/:id/messages — send prompt with optional media files
router.post('/conversations/:id/messages', upload.any(), async (req, res) => {
  const tmpFiles = (req.files || []).map(f => f.path);
  try {
    const { prompt } = req.body;
    const files = req.files || [];

    if (!prompt && !files.length) {
      return res.status(400).json({ error: 'Prompt or file required' });
    }

    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    if (conversation.title === 'New Conversation' && prompt && prompt.trim()) {
      const newTitle = prompt.trim().split(' ').slice(0, 5).join(' ');
      await run('UPDATE ai_conversations SET title = ? WHERE id = ?', [newTitle, req.params.id]);
    }

    const uploadedFilesData = files.map(f => ({
      buffer: fs.readFileSync(f.path),
      mimetype: f.mimetype,
      originalname: f.originalname
    }));

    const aiResponse = await processAiChat(req.params.id, prompt || '', req.user.id, uploadedFilesData);
    res.json(aiResponse);
  } catch (err) {
    console.error('AI chat error:', err);
    res.status(500).json({ error: err.message || 'AI processing failed' });
  } finally {
    tmpFiles.forEach(f => { try { fs.unlinkSync(f); } catch {} });
  }
});

// DELETE /api/ai/conversations/:id
router.delete('/conversations/:id', async (req, res) => {
  try {
    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    await run('DELETE FROM ai_conversations WHERE id = ?', [req.params.id]);
    res.json({ message: 'Conversation deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

module.exports = router;
