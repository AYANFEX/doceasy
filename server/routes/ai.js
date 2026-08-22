const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { queryAll, queryOne, run } = require('../services/d1');
const { processAiChatStream, callGemini } = require('../services/ai');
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
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
});

const activeControllers = new Map();

// GET /api/ai/conversations — list conversations for user
router.get('/conversations', async (req, res) => {
  try {
    const conversations = await queryAll(
      `SELECT c.*, 
              (SELECT content FROM ai_messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) as last_message,
              (SELECT COUNT(id) FROM ai_messages WHERE conversation_id = c.id) as message_count
       FROM ai_conversations c 
       WHERE c.user_id = ? 
       ORDER BY c.updated_at DESC`,
      [req.user.id]
    );
    res.json({ conversations });
  } catch (err) {
    console.error('[AI] Fetch conversations error:', err);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

// POST /api/ai/conversations — create new conversation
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
    console.error('[AI] Create conversation error:', err);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// GET /api/ai/conversations/:id — get conversation and formatted messages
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

    const formattedMessages = messages.map(m => {
      let tool_calls = null;
      let tool_results = null;
      let attachments = null;

      try { if (m.tool_calls) tool_calls = typeof m.tool_calls === 'string' ? JSON.parse(m.tool_calls) : m.tool_calls; } catch {}
      try { if (m.tool_results) tool_results = typeof m.tool_results === 'string' ? JSON.parse(m.tool_results) : m.tool_results; } catch {}
      try { if (m.attachments) attachments = typeof m.attachments === 'string' ? JSON.parse(m.attachments) : m.attachments; } catch {}

      return {
        ...m,
        tool_calls,
        tool_results,
        attachments
      };
    });

    res.json({
      conversation,
      messages: formattedMessages,
      is_running: activeControllers.has(req.params.id)
    });
  } catch (err) {
    console.error('[AI] Fetch conversation error:', err);
    res.status(500).json({ error: 'Failed to fetch conversation' });
  }
});

// PATCH /api/ai/conversations/:id — rename conversation title
router.patch('/conversations/:id', async (req, res) => {
  try {
    const { title } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: 'Title required' });

    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    await run(
      "UPDATE ai_conversations SET title = ?, updated_at = datetime('now') WHERE id = ?",
      [title.trim(), req.params.id]
    );

    const updated = await queryOne('SELECT * FROM ai_conversations WHERE id = ?', [req.params.id]);
    res.json({ conversation: updated });
  } catch (err) {
    console.error('[AI] Update conversation error:', err);
    res.status(500).json({ error: 'Failed to update conversation' });
  }
});

// POST /api/ai/conversations/:id/branch — duplicate conversation
router.post('/conversations/:id/branch', async (req, res) => {
  try {
    const src = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!src) return res.status(404).json({ error: 'Conversation not found' });

    const newId = uuidv4();
    const newTitle = (req.body?.title && req.body.title.trim()) || `${src.title} (Branch)`;

    await run(
      'INSERT INTO ai_conversations (id, user_id, title) VALUES (?, ?, ?)',
      [newId, req.user.id, newTitle]
    );

    const messages = await queryAll(
      'SELECT role, content, tool_calls, tool_results, thought_signature, attachments FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC',
      [src.id]
    );

    for (const m of messages) {
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, tool_calls, tool_results, thought_signature, attachments) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [uuidv4(), newId, m.role, m.content, m.tool_calls, m.tool_results, m.thought_signature, m.attachments]
      );
    }

    const newConvo = await queryOne('SELECT * FROM ai_conversations WHERE id = ?', [newId]);
    res.status(201).json({ conversation: newConvo });
  } catch (err) {
    console.error('[AI] Branch conversation error:', err);
    res.status(500).json({ error: 'Failed to branch conversation' });
  }
});

// POST /api/ai/conversations/:id/stop — stop running response stream
router.post('/conversations/:id/stop', async (req, res) => {
  try {
    const controller = activeControllers.get(req.params.id);
    if (controller) {
      controller.abort();
      activeControllers.delete(req.params.id);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[AI] Stop error:', err);
    res.status(500).json({ error: 'Failed to stop conversation' });
  }
});

// POST /api/ai/conversations/:id/messages — send user prompt with streaming SSE
router.post('/conversations/:id/messages', upload.any(), async (req, res) => {
  const tmpFiles = (req.files || []).map(f => f.path);
  const conversationId = req.params.id;

  try {
    const { prompt, max_rounds, enabled_tools } = req.body;
    const files = req.files || [];

    if (!prompt && !files.length) {
      return res.status(400).json({ error: 'Prompt or file required' });
    }

    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [conversationId, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    if (activeControllers.has(conversationId)) {
      return res.status(409).json({ error: 'Conversation is currently processing an active request' });
    }

    const controller = new AbortController();
    activeControllers.set(conversationId, controller);

    // Auto title generation if default title
    if (conversation.title === 'New Conversation' && prompt && prompt.trim()) {
      (async () => {
        try {
          const shortTitle = prompt.trim().split(' ').slice(0, 5).join(' ');
          await run('UPDATE ai_conversations SET title = ? WHERE id = ?', [shortTitle, conversationId]);
        } catch (e) {}
      })();
    }

    const uploadedFilesData = files.map(f => ({
      buffer: fs.readFileSync(f.path),
      mimetype: f.mimetype,
      originalname: f.originalname,
      size: f.size
    }));

    let toolsFilter = null;
    if (enabled_tools) {
      try {
        toolsFilter = typeof enabled_tools === 'string' ? JSON.parse(enabled_tools) : enabled_tools;
      } catch {}
    }

    const maxRoundsInt = parseInt(max_rounds, 10);
    const options = {
      maxRounds: !isNaN(maxRoundsInt) ? Math.min(Math.max(maxRoundsInt, 1), 50) : 25,
      enabledTools: toolsFilter
    };

    // Set Server-Sent Events headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    await processAiChatStream(
      conversationId,
      prompt || '',
      req.user.id,
      uploadedFilesData,
      res,
      options
    );

    res.end();
  } catch (err) {
    console.error('[AI] Chat error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || 'AI processing failed' });
    } else {
      res.write(`event: error\ndata: ${JSON.stringify({ message: err.message || 'Processing failed' })}\n\n`);
      res.end();
    }
  } finally {
    activeControllers.delete(conversationId);
    tmpFiles.forEach(f => { try { fs.unlinkSync(f); } catch {} });
  }
});

// POST /api/ai/conversations/:id/continue — resume agent tool loop
router.post('/conversations/:id/continue', async (req, res) => {
  const conversationId = req.params.id;
  try {
    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [conversationId, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    if (activeControllers.has(conversationId)) {
      return res.status(409).json({ error: 'Conversation is currently running' });
    }

    const controller = new AbortController();
    activeControllers.set(conversationId, controller);

    const maxRoundsInt = parseInt(req.body?.max_rounds, 10);
    const options = {
      maxRounds: !isNaN(maxRoundsInt) ? Math.min(Math.max(maxRoundsInt, 1), 50) : 25
    };

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    await processAiChatStream(
      conversationId,
      '',
      req.user.id,
      [],
      res,
      options
    );

    res.end();
  } catch (err) {
    console.error('[AI] Continue error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || 'Continue failed' });
    } else {
      res.write(`event: error\ndata: ${JSON.stringify({ message: err.message || 'Continue failed' })}\n\n`);
      res.end();
    }
  } finally {
    activeControllers.delete(conversationId);
  }
});

// DELETE /api/ai/conversations/:id — delete conversation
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
    console.error('[AI] Delete conversation error:', err);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

module.exports = router;

