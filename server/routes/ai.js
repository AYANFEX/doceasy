const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { queryAll, queryOne, run } = require('../services/d1');
const { processAiChat } = require('../services/ai');
const auth = require('../middleware/auth');

const router = express.Router();
router.use(auth);

// GET /api/ai/conversations — list user's conversations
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
    console.error(err);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// GET /api/ai/conversations/:id — get conversation and messages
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

// POST /api/ai/conversations/:id/messages — send prompt
router.post('/conversations/:id/messages', async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'Prompt is required' });

    const conversation = await queryOne(
      'SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

    if (conversation.title === 'New Conversation' && prompt.trim()) {
      const newTitle = prompt.trim().split(' ').slice(0, 5).join(' ');
      await run('UPDATE ai_conversations SET title = ? WHERE id = ?', [newTitle, req.params.id]);
    }

    const aiResponse = await processAiChat(req.params.id, prompt, req.user.id);
    res.json(aiResponse);
  } catch (err) {
    console.error('AI chat error:', err);
    res.status(500).json({ error: err.message || 'AI processing failed' });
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
