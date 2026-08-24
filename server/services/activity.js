const { run } = require('./d1');
const { v4: uuidv4 } = require('uuid');

/**
 * Log an activity
 * @param {string} userId
 * @param {string} action - e.g. 'created_document', 'updated_template'
 * @param {string} entityType - 'template' | 'document' | 'user' | 'category'
 * @param {string} entityId
 * @param {object} meta - extra info
 */
async function log(userId, action, entityType, entityId, meta = {}) {
  try {
    await run(
      `INSERT INTO activity_log (id, user_id, action, entity_type, entity_id, meta)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidv4(), userId, action, entityType, entityId, JSON.stringify(meta)]
    );
  } catch (err) {
    // Never let logging break the main flow
    console.error('Activity log error:', err.message);
  }
}

const Actions = {
  // Templates
  TEMPLATE_CREATED: 'template_created',
  TEMPLATE_UPDATED: 'template_updated',
  TEMPLATE_DELETED: 'template_deleted',
  TEMPLATE_DOWNLOADED: 'template_downloaded',

  // Documents
  DOCUMENT_CREATED: 'document_created',
  DOCUMENT_UPDATED: 'document_updated',
  DOCUMENT_DOWNLOADED: 'document_downloaded',
  DOCUMENT_FINALIZED: 'document_finalized',
  DOCUMENT_DELETED: 'document_deleted',
  DOCUMENT_SHARED: 'document_shared',

  // Users
  USER_CREATED: 'user_created',
  USER_UPDATED: 'user_updated',
  USER_DELETED: 'user_deleted',
  USER_LOGIN: 'user_login',

  // Categories
  CATEGORY_CREATED: 'category_created',
  CATEGORY_DELETED: 'category_deleted',
};

module.exports = { log, Actions };
