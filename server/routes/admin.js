const express = require('express');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { queryAll, queryOne, run } = require('../services/d1');
const { log, Actions } = require('../services/activity');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');

const router = express.Router();
router.use(auth, adminOnly);

// ─── USERS ───────────────────────────────────────────────

// GET /api/admin/users
router.get('/users', async (req, res) => {
  try {
    const users = await queryAll(
      'SELECT id, name, email, role, is_active, created_at FROM users ORDER BY created_at DESC'
    );
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// POST /api/admin/users
router.post('/users', async (req, res) => {
  try {
    const { name, email, password, role = 'user' } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email and password required' });
    }

    const existing = await queryOne('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
    if (existing) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    const id = uuidv4();
    const hash = await bcrypt.hash(password, 12);

    await run(
      `INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, ?)`,
      [id, name, email.toLowerCase().trim(), hash, role]
    );

    await log(req.user.id, Actions.USER_CREATED, 'user', id, { name, email, role });

    res.status(201).json({ message: 'User created', id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// GET /api/admin/users/:id
router.get('/users/:id', async (req, res) => {
  try {
    const user = await queryOne(
      'SELECT id, name, email, role, is_active, created_at FROM users WHERE id = ?',
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ user });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// PATCH /api/admin/users/:id
router.patch('/users/:id', async (req, res) => {
  try {
    const { name, email, password, role, is_active } = req.body;
    const { id } = req.params;

    const user = await queryOne('SELECT id FROM users WHERE id = ?', [id]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const updates = [];
    const params = [];

    if (name) { updates.push('name = ?'); params.push(name); }
    if (email) { updates.push('email = ?'); params.push(email.toLowerCase()); }
    if (role) { updates.push('role = ?'); params.push(role); }
    if (typeof is_active !== 'undefined') { updates.push('is_active = ?'); params.push(is_active ? 1 : 0); }
    if (password) {
      const hash = await bcrypt.hash(password, 12);
      updates.push('password_hash = ?');
      params.push(hash);
    }

    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });

    updates.push('updated_at = datetime(\'now\')');
    params.push(id);

    await run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
    await log(req.user.id, Actions.USER_UPDATED, 'user', id, req.body);

    res.json({ message: 'User updated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// DELETE /api/admin/users/:id
router.delete('/users/:id', async (req, res) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: 'Cannot delete yourself' });
    }
    await run('UPDATE users SET is_active = 0 WHERE id = ?', [req.params.id]);
    await log(req.user.id, Actions.USER_DELETED, 'user', req.params.id);
    res.json({ message: 'User deactivated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// ─── CATEGORIES ───────────────────────────────────────────────

// GET /api/admin/categories
router.get('/categories', async (req, res) => {
  try {
    const categories = await queryAll('SELECT * FROM template_categories ORDER BY name');
    res.json({ categories });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
});

// POST /api/admin/categories
router.post('/categories', async (req, res) => {
  try {
    const { name, color = '#2563EB' } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required' });

    const id = uuidv4();
    await run('INSERT INTO template_categories (id, name, color) VALUES (?, ?, ?)', [id, name, color]);
    await log(req.user.id, Actions.CATEGORY_CREATED, 'category', id, { name });
    res.status(201).json({ message: 'Category created', id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create category' });
  }
});

// PATCH /api/admin/categories/:id
router.patch('/categories/:id', async (req, res) => {
  try {
    const { name, color } = req.body;
    const updates = [];
    const params = [];
    if (name) { updates.push('name = ?'); params.push(name); }
    if (color) { updates.push('color = ?'); params.push(color); }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
    params.push(req.params.id);
    await run(`UPDATE template_categories SET ${updates.join(', ')} WHERE id = ?`, params);
    res.json({ message: 'Category updated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update category' });
  }
});

// DELETE /api/admin/categories/:id
router.delete('/categories/:id', async (req, res) => {
  try {
    await run('DELETE FROM template_categories WHERE id = ?', [req.params.id]);
    await log(req.user.id, Actions.CATEGORY_DELETED, 'category', req.params.id);
    res.json({ message: 'Category deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

// ─── STATS ───────────────────────────────────────────────

// GET /api/admin/stats
router.get('/stats', async (req, res) => {
  try {
    const [users, templates, documents, recentDocs] = await Promise.all([
      queryOne('SELECT COUNT(*) as count FROM users WHERE is_active = 1'),
      queryOne('SELECT COUNT(*) as count FROM templates WHERE is_active = 1'),
      queryOne('SELECT COUNT(*) as count FROM documents'),
      queryOne('SELECT COUNT(*) as count FROM documents WHERE created_at >= datetime(\'now\', \'-7 days\')'),
    ]);

    res.json({
      stats: {
        total_users: users.count,
        total_templates: templates.count,
        total_documents: documents.count,
        documents_this_week: recentDocs.count,
      },
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// GET /api/admin/activity
router.get('/activity', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const activity = await queryAll(
      `SELECT al.*, u.name as user_name
       FROM activity_log al
       LEFT JOIN users u ON u.id = al.user_id
       ORDER BY al.created_at DESC
       LIMIT ?`,
      [limit]
    );
    res.json({ activity });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch activity' });
  }
});

module.exports = router;
