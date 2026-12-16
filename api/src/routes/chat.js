const express = require('express');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');

const isWorker = typeof globalThis !== 'undefined' && (globalThis.__IS_CF_WORKER__ || typeof WebSocketPair !== 'undefined');

// Configure multer: memory storage in Cloudflare Workers (R2), disk storage in local Node
let uploadsDir = null;
let chatUpload;
if (isWorker) {
  chatUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 50 * 1024 * 1024 // 50MB limit
    }
  });
} else {
  uploadsDir = path.join(__dirname, '..', '..', 'uploads', 'chat');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  chatUpload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, uploadsDir),
      filename: (req, file, cb) => {
        const uniqueId = uuidv4();
        const ext = path.extname(file.originalname);
        cb(null, `${uniqueId}${ext}`);
      }
    }),
    limits: {
      fileSize: 50 * 1024 * 1024 // 50MB limit
    }
  });
}

/**
 * POST /api/v1/chat/upload
 * Upload file attachment for chat
 * Accepts multipart/form-data with 'file' field
 */
router.post('/upload', authenticateToken, chatUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ status: 'error', message: 'No file provided' });
    }

    const fileId = uuidv4();
    const originalName = req.file.originalname;
    const contentType = req.file.mimetype;
    const size = req.file.size;
    let fileUrl = `/uploads/chat/${req.file.filename}`;

    if (isWorker || req.app.locals.r2) {
      const db = req.app.locals.db;
      const r2 = req.app.locals.r2;
      const r2Key = `chat/${fileId}/${originalName}`;
      if (r2 && req.file.buffer) {
        await r2.put(r2Key, req.file.buffer, {
          httpMetadata: {
            contentType: contentType,
            contentDisposition: `attachment; filename="${originalName}"`,
          },
        });
      }
      const stmt = await db.prepare(`
        INSERT INTO files (id, original_name, r2_key, content_type, size, category, uploaded_by)
        VALUES (?, ?, ?, ?, ?, 'chat', ?)
      `);
      await stmt.bind(fileId, originalName, r2Key, contentType, size, req.user.userId).run();
      fileUrl = `/api/v1/files/${fileId}/download`;
    }

    res.status(201).json({
      status: 'success',
      data: {
        id: fileId,
        original_name: originalName,
        file_url: fileUrl,
        content_type: contentType,
        size: size
      },
      message: 'File uploaded successfully'
    });
  } catch (err) {
    console.error('Upload file error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/conversations
 * List current user's conversations (with last message + unread count)
 */
router.get('/conversations', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;

    const stmt = await db.prepare(`
      SELECT c.id, c.conversation_type, c.name, c.created_by, c.created_at, c.updated_at,
             c.group_id,
             cp.is_pinned,
             (SELECT m.body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) as last_message,
             (SELECT m.created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) as last_message_at,
             (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id != ? AND (m.deleted_at IS NULL OR m.deleted_at = '')) as unread_count,
             (SELECT u2.name FROM conversation_participants cp2 INNER JOIN users u2 ON u2.user_id = cp2.user_id WHERE cp2.conversation_id = c.id AND cp2.user_id != ? LIMIT 1) as other_participant_name
      FROM conversations c
      INNER JOIN conversation_participants cp ON cp.conversation_id = c.id
      WHERE cp.user_id = ?
      ORDER BY cp.is_pinned DESC, c.updated_at DESC
    `);
    const result = await stmt.bind(userId, userId, userId).all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get conversations error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/chat/conversations
 * Create direct or group conversation. Body: { conversation_type, name, participant_ids: [] }
 */
router.post('/conversations', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { conversation_type = 'direct', name, participant_ids } = req.body;
    const createdBy = req.user.userId;

    if (!Array.isArray(participant_ids) || participant_ids.length === 0) {
      return res.status(400).json({ status: 'error', message: 'participant_ids array is required' });
    }

    const participants = [...new Set([...participant_ids, createdBy])];

    const insertConv = await db.prepare(`
      INSERT INTO conversations (conversation_type, name, created_by)
      VALUES (?, ?, ?)
    `);
    const convResult = await insertConv.bind(conversation_type, name || null, createdBy).run();
    const convId = convResult.meta?.last_row_id;

    const insertParticipant = await db.prepare(`
      INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id)
      VALUES (?, ?)
    `);
    for (const pid of participants) {
      await insertParticipant.bind(convId, pid).run();
    }

    res.status(201).json({ status: 'success', data: { id: convId }, message: 'Conversation created' });
  } catch (err) {
    console.error('Create conversation error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/users
 * List users available for chat (for participant selection)
 */
router.get('/users', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const currentUserId = req.user.userId;
    const stmt = await db.prepare(`
      SELECT user_id as id, name, email, role, site
      FROM users
      WHERE is_active = 1 AND user_id != ?
      ORDER BY name COLLATE NOCASE
    `);
    const result = await stmt.bind(currentUserId).all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get chat users error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/conversations/:id/messages
 * Messages in a conversation (paginated, newest first)
 */
router.get('/:conversationId/messages', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { conversationId } = req.params;
    const userId = req.user.userId;
    const { page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const permStmt = await db.prepare('SELECT id, left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(conversationId, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }
    const hasLeft = perm.left_at && perm.left_at !== '';

    const stmt = await db.prepare(`
      SELECT m.id, m.conversation_id, m.sender_id, u.name as sender_name, m.body, m.message_type,
             m.file_url, m.media_type, m.file_size, m.created_at, m.edited_at, m.deleted_at,
             m.replied_to,
             ru.name as replied_to_author,
             rm.body as replied_to_body
      FROM messages m
      LEFT JOIN users u ON m.sender_id = u.user_id
      LEFT JOIN messages rm ON rm.id = m.replied_to
      LEFT JOIN users ru ON ru.user_id = rm.sender_id
      WHERE m.conversation_id = ? AND (m.deleted_at IS NULL OR m.deleted_at = '')
      ORDER BY m.created_at DESC
      LIMIT ? OFFSET ?
    `);
    const countStmt = await db.prepare(
      `SELECT COUNT(*) as total FROM messages m WHERE m.conversation_id = ? AND (m.deleted_at IS NULL OR m.deleted_at = '')`
    );

    const [result, countResult] = await Promise.all([
      stmt.bind(conversationId, parseInt(limit), offset).all(),
      countStmt.bind(conversationId).first()
    ]);

    const messages = (result.results || result).reverse();

    // Enrich each message with read receipt info for the current user
    const enriched = await Promise.all(messages.map(async (m) => {
      let readReceipts = [];
      let isReadByMe = false;
      if (m.sender_id === userId) {
        const recStmt = await db.prepare(`
          SELECT r.user_id, u.name, r.read_at
          FROM message_read_receipts r
          LEFT JOIN users u ON u.user_id = r.user_id
          WHERE r.message_id = ?
          ORDER BY r.read_at ASC
        `);
        const recResult = await recStmt.bind(m.id).all();
        readReceipts = recResult.results || recResult;
        isReadByMe = readReceipts.some(r => r.user_id === userId);
      }
      return {
        ...m,
        read: isReadByMe ? 1 : 0,
        read_receipts: readReceipts
      };
    }));

    res.json({
      status: 'success',
      data: enriched,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: countResult.total,
        pages: Math.ceil(countResult.total / parseInt(limit))
      }
    });
  } catch (err) {
    console.error('Get messages error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/chat/conversations/:id/messages
 * Send a message
 */
router.post('/:conversationId/messages', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const io = req.app.locals.io;
    const { conversationId } = req.params;
    const { body, message_type = 'text', file_url, media_type, file_size, replied_to } = req.body;
    const senderId = req.user.userId;

    if (!body && !file_url) {
      return res.status(400).json({ status: 'error', message: 'Message body or file is required' });
    }

    const permStmt = await db.prepare('SELECT id, left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(conversationId, senderId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }
    if (perm.left_at && perm.left_at !== '') {
      return res.status(403).json({ status: 'error', message: 'You have left this conversation and cannot send messages' });
    }

    const insertMsg = await db.prepare(`
      INSERT INTO messages (conversation_id, sender_id, body, message_type, file_url, media_type, file_size, replied_to)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const msgResult = await insertMsg.bind(conversationId, senderId, body || '', message_type, file_url || null, media_type || null, file_size || null, replied_to || null).run();
    const msgId = msgResult.meta?.last_row_id;

    await db.prepare('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').bind(conversationId).run();

    // Fetch sender name for the socket event
    const senderStmt = await db.prepare('SELECT name FROM users WHERE user_id = ?');
    const sender = await senderStmt.bind(senderId).first();

    const messageData = {
      id: msgId,
      conversation_id: conversationId,
      sender_id: senderId,
      sender_name: sender ? sender.name : 'User',
      body: body || null,
      message_type,
      file_url: file_url || null,
      media_type: media_type || null,
      file_size: file_size || null,
      replied_to: replied_to || null,
      created_at: new Date().toISOString()
    };

    // Auto-mark the sender's own message as read
    await db.prepare(`
      INSERT OR REPLACE INTO message_read_receipts (message_id, user_id, read_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
    `).bind(msgId, senderId).run();

    // Emit to conversation room via Socket.io
    if (io) {
      io.to(`conv:${conversationId}`).emit('newMessage', messageData);
    }

    res.status(201).json({ status: 'success', data: { id: msgId }, message: 'Message sent' });
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/chat/groups
 * Create a group chat. Body: { name, description, participant_ids: [] }
 */
router.post('/groups', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { name, description, participant_ids } = req.body;
    const createdBy = req.user.userId;

    if (!name || !name.trim()) {
      return res.status(400).json({ status: 'error', message: 'Group name is required' });
    }

    const participants = [...new Set([...(participant_ids || []), createdBy])];

    // Create the group
    const insertGroup = await db.prepare(`
      INSERT INTO chat_groups (name, description, created_by)
      VALUES (?, ?, ?)
    `);
    const groupResult = await insertGroup.bind(name.trim(), description || null, createdBy).run();
    const groupId = groupResult.meta?.last_row_id;

    // Add members (creator is admin)
    const insertMember = await db.prepare(`
      INSERT OR IGNORE INTO chat_group_members (group_id, user_id, role)
      VALUES (?, ?, ?)
    `);
    for (const pid of participants) {
      const role = pid === createdBy ? 'admin' : 'member';
      await insertMember.bind(groupId, pid, role).run();
    }

    // Create a conversation for the group
    const insertConv = await db.prepare(`
      INSERT INTO conversations (conversation_type, name, group_id, created_by, is_group)
      VALUES ('group', ?, ?, ?, 1)
    `);
    const convResult = await insertConv.bind(name.trim(), groupId, createdBy).run();
    const convId = convResult.meta?.last_row_id;

    // Add all participants to conversation_participants
    const insertConvParticipant = await db.prepare(`
      INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id)
      VALUES (?, ?)
    `);
    for (const pid of participants) {
      await insertConvParticipant.bind(convId, pid).run();
    }

    res.status(201).json({
      status: 'success',
      data: { group_id: groupId, conversation_id: convId },
      message: 'Group created successfully'
    });
  } catch (err) {
    console.error('Create group error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/groups
 * List user's groups
 */
router.get('/groups', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;

    const stmt = await db.prepare(`
      SELECT g.id, g.name, g.description, g.photo_url, g.created_at, g.updated_at,
             cm.role, cm.joined_at,
             (SELECT COUNT(*) FROM chat_group_members cgm WHERE cgm.group_id = g.id) as member_count,
             (SELECT m.body FROM messages m INNER JOIN conversations c ON m.conversation_id = c.id WHERE c.group_id = g.id AND (m.deleted_at IS NULL OR m.deleted_at = '') ORDER BY m.created_at DESC LIMIT 1) as last_message,
             (SELECT m.created_at FROM messages m INNER JOIN conversations c ON m.conversation_id = c.id WHERE c.group_id = g.id AND (m.deleted_at IS NULL OR m.deleted_at = '') ORDER BY m.created_at DESC LIMIT 1) as last_message_at
      FROM chat_groups g
      INNER JOIN chat_group_members cm ON cm.group_id = g.id
      WHERE cm.user_id = ?
      ORDER BY g.updated_at DESC
    `);
    const result = await stmt.bind(userId).all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get groups error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/chat/groups/:id/members
 * Add members to a group. Body: { user_ids: [] }
 */
router.post('/groups/:groupId/members', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { groupId } = req.params;
    const { user_ids } = req.body;
    const currentUserId = req.user.userId;

    if (!Array.isArray(user_ids) || user_ids.length === 0) {
      return res.status(400).json({ status: 'error', message: 'user_ids array is required' });
    }

    // Check current user is admin
    const permStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
    const perm = await permStmt.bind(groupId, currentUserId).first();
    if (!perm || perm.role !== 'admin') {
      return res.status(403).json({ status: 'error', message: 'Only admins can add members' });
    }

    const insertMember = await db.prepare(`
      INSERT OR IGNORE INTO chat_group_members (group_id, user_id, role)
      VALUES (?, ?, 'member')
    `);
    for (const uid of user_ids) {
      await insertMember.bind(groupId, uid).run();
    }

    // Add new members to the group conversation
    const convStmt = await db.prepare('SELECT id FROM conversations WHERE group_id = ? AND is_group = 1');
    const conv = await convStmt.bind(groupId).first();
    if (conv) {
      const insertConvParticipant = await db.prepare(`
        INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id)
        VALUES (?, ?)
      `);
      for (const uid of user_ids) {
        await insertConvParticipant.bind(conv.id, uid).run();
      }
    }

    res.json({ status: 'success', message: 'Members added successfully' });
  } catch (err) {
    console.error('Add members error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/groups/:groupId/members
 * List members of a group
 */
router.get('/groups/:groupId/members', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { groupId } = req.params;
    const userId = req.user.userId;

    // Check current user is a member
    const permStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
    const perm = await permStmt.bind(groupId, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this group' });
    }

    const stmt = await db.prepare(`
      SELECT cgm.user_id, u.name, u.email, cgm.role, cgm.joined_at
      FROM chat_group_members cgm
      LEFT JOIN users u ON u.user_id = cgm.user_id
      WHERE cgm.group_id = ?
      ORDER BY cgm.role DESC, u.name COLLATE NOCASE
    `);
    const result = await stmt.bind(groupId).all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get group members error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/chat/groups/:groupId
 * Delete a group (only admin/creator can delete)
 */
router.delete('/groups/:groupId', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const io = req.app.locals.io;
    const { groupId } = req.params;
    const userId = req.user.userId;

    // Check current user is admin/creator
    const permStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
    const perm = await permStmt.bind(groupId, userId).first();
    if (!perm || perm.role !== 'admin') {
      return res.status(403).json({ status: 'error', message: 'Only admins can delete the group' });
    }

    // Get the conversation for this group
    const convStmt = await db.prepare('SELECT id FROM conversations WHERE group_id = ? AND is_group = 1');
    const conv = await convStmt.bind(groupId).first();

    // Delete group members
    await db.prepare('DELETE FROM chat_group_members WHERE group_id = ?').bind(groupId).run();

    // Delete the group
    await db.prepare('DELETE FROM chat_groups WHERE id = ?').bind(groupId).run();

    // Delete the conversation
    if (conv) {
      await db.prepare('DELETE FROM conversation_participants WHERE conversation_id = ?').bind(conv.id).run();
      await db.prepare('DELETE FROM conversations WHERE id = ?').bind(conv.id).run();
    }

    // Notify via Socket.io
    if (io) {
      io.emit('groupDeleted', { group_id: groupId, conversation_id: conv ? conv.id : null });
    }

    res.json({ status: 'success', message: 'Group deleted' });
  } catch (err) {
    console.error('Delete group error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/chat/groups/:groupId/members/:userId
 * Remove member from group
 */
router.delete('/groups/:groupId/members/:userId', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { groupId, userId } = req.params;
    const currentUserId = req.user.userId;

    // Check current user is admin or removing themselves
    const permStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
    const perm = await permStmt.bind(groupId, currentUserId).first();
    if (!perm || (perm.role !== 'admin' && currentUserId !== userId)) {
      return res.status(403).json({ status: 'error', message: 'Not authorized to remove this member' });
    }

    // Don't allow removing the last admin
    if (perm.role === 'admin' && currentUserId !== userId) {
      const adminCountStmt = await db.prepare('SELECT COUNT(*) as cnt FROM chat_group_members WHERE group_id = ? AND role = ?');
      const adminCount = await adminCountStmt.bind(groupId, 'admin').first();
      if (adminCount.cnt <= 1) {
        // Check if the user being removed is an admin
        const targetRoleStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
        const targetRole = await targetRoleStmt.bind(groupId, userId).first();
        if (targetRole && targetRole.role === 'admin') {
          return res.status(400).json({ status: 'error', message: 'Cannot remove the last admin' });
        }
      }
    }

    await db.prepare('DELETE FROM chat_group_members WHERE group_id = ? AND user_id = ?').bind(groupId, userId).run();

    // Remove from conversation participants too
    const convStmt = await db.prepare('SELECT id FROM conversations WHERE group_id = ? AND is_group = 1');
    const conv = await convStmt.bind(groupId).first();
    if (conv) {
      await db.prepare('DELETE FROM conversation_participants WHERE conversation_id = ? AND user_id = ?').bind(conv.id, userId).run();
    }

    res.json({ status: 'success', message: 'Member removed successfully' });
  } catch (err) {
    console.error('Remove member error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/chat/groups/:id
 * Update group info. Body: { name, description, photo_url }
 */
router.put('/groups/:groupId', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { groupId } = req.params;
    const { name, description, photo_url } = req.body;
    const currentUserId = req.user.userId;

    // Check current user is admin
    const permStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
    const perm = await permStmt.bind(groupId, currentUserId).first();
    if (!perm || perm.role !== 'admin') {
      return res.status(403).json({ status: 'error', message: 'Only admins can update group info' });
    }

    const updateFields = [];
    const updateValues = [];
    if (name !== undefined) { updateFields.push('name = ?'); updateValues.push(name.trim()); }
    if (description !== undefined) { updateFields.push('description = ?'); updateValues.push(description || null); }
    if (photo_url !== undefined) { updateFields.push('photo_url = ?'); updateValues.push(photo_url || null); }

    if (updateFields.length === 0) {
      return res.status(400).json({ status: 'error', message: 'No fields to update' });
    }

    updateFields.push('updated_at = CURRENT_TIMESTAMP');
    updateValues.push(groupId);

    await db.prepare(`UPDATE chat_groups SET ${updateFields.join(', ')} WHERE id = ?`).bind(...updateValues).run();

    // Update conversation name too
    if (name !== undefined) {
      await db.prepare('UPDATE conversations SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE group_id = ? AND is_group = 1').bind(name.trim(), groupId).run();
    }

    res.json({ status: 'success', message: 'Group updated successfully' });
  } catch (err) {
    console.error('Update group error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/chat/groups/:groupId/members/:userId/role
 * Set member role. Body: { role: 'admin' | 'member' }
 */
router.put('/groups/:groupId/members/:userId/role', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { groupId, userId } = req.params;
    const { role } = req.body;
    const currentUserId = req.user.userId;

    if (!role || !['admin', 'member'].includes(role)) {
      return res.status(400).json({ status: 'error', message: 'Invalid role. Must be admin or member' });
    }

    // Check current user is admin
    const permStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
    const perm = await permStmt.bind(groupId, currentUserId).first();
    if (!perm || perm.role !== 'admin') {
      return res.status(403).json({ status: 'error', message: 'Only admins can change roles' });
    }

    // Don't allow demoting the last admin
    if (role === 'member') {
      const adminCountStmt = await db.prepare('SELECT COUNT(*) as cnt FROM chat_group_members WHERE group_id = ? AND role = ?');
      const adminCount = await adminCountStmt.bind(groupId, 'admin').first();
      if (adminCount.cnt <= 1) {
        const targetRoleStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
        const targetRole = await targetRoleStmt.bind(groupId, userId).first();
        if (targetRole && targetRole.role === 'admin') {
          return res.status(400).json({ status: 'error', message: 'Cannot demote the last admin' });
        }
      }
    }

    await db.prepare('UPDATE chat_group_members SET role = ? WHERE group_id = ? AND user_id = ?').bind(role, groupId, userId).run();

    res.json({ status: 'success', message: 'Member role updated successfully' });
  } catch (err) {
    console.error('Update member role error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/chat/messages/:messageId/read
 * Mark a message as read by the current user (read receipt)
 */
router.post('/messages/:messageId/read', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const io = req.app.locals.io;
    const { messageId } = req.params;
    const userId = req.user.userId;

    // Verify the message exists and user is a participant of its conversation
    const msgStmt = await db.prepare(`
      SELECT m.id, m.conversation_id, m.sender_id
      FROM messages m
      WHERE m.id = ?
    `);
    const msg = await msgStmt.bind(messageId).first();
    if (!msg) {
      return res.status(404).json({ status: 'error', message: 'Message not found' });
    }

    const permStmt = await db.prepare('SELECT id FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(msg.conversation_id, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }

    // Upsert read receipt
    await db.prepare(`
      INSERT OR REPLACE INTO message_read_receipts (message_id, user_id, read_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
    `).bind(messageId, userId).run();

    // Update last_read_at for the participant
    await db.prepare(`
      UPDATE conversation_participants SET last_read_at = CURRENT_TIMESTAMP
      WHERE conversation_id = ? AND user_id = ?
    `).bind(msg.conversation_id, userId).run();

    // Emit read receipt via Socket.io so the sender sees blue ticks in real time
    if (io) {
      io.to(`conv:${msg.conversation_id}`).emit('messageRead', {
        message_id: messageId,
        conversation_id: msg.conversation_id,
        user_id: userId,
        read_at: new Date().toISOString()
      });
    }

    res.json({ status: 'success', message: 'Message marked as read' });
  } catch (err) {
    console.error('Mark message read error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/messages/:messageId/receipts
 * Get read receipts for a message (who read it and when)
 */
router.get('/messages/:messageId/receipts', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { messageId } = req.params;
    const userId = req.user.userId;

    const msgStmt = await db.prepare('SELECT conversation_id FROM messages WHERE id = ?');
    const msg = await msgStmt.bind(messageId).first();
    if (!msg) {
      return res.status(404).json({ status: 'error', message: 'Message not found' });
    }

    const permStmt = await db.prepare('SELECT id FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(msg.conversation_id, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }

    const stmt = await db.prepare(`
      SELECT r.user_id, u.name, u.user_id as user_identifier, r.read_at
      FROM message_read_receipts r
      LEFT JOIN users u ON u.user_id = r.user_id
      WHERE r.message_id = ?
      ORDER BY r.read_at ASC
    `);
    const result = await stmt.bind(messageId).all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get read receipts error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/chat/users/:userId/status
 * Get a user's online/last seen status
 */
router.get('/users/:userId/status', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { userId } = req.params;

    const stmt = await db.prepare(`
      SELECT user_id, name, is_online, last_seen
      FROM users
      WHERE user_id = ?
    `);
    const user = await stmt.bind(userId).first();
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'User not found' });
    }

    res.json({
      status: 'success',
      data: {
        user_id: user.user_id,
        name: user.name,
        is_online: Number(user.is_online || 0) === 1,
        last_seen: user.last_seen || null
      }
    });
  } catch (err) {
    console.error('Get user status error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/chat/users/status
 * Update current user's online status. Body: { is_online: boolean }
 */
router.put('/users/status', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const io = req.app.locals.io;
    const userId = req.user.userId;
    const { is_online } = req.body;

    const online = is_online === true ? 1 : 0;
    const now = new Date().toISOString();

    if (online === 1) {
      await db.prepare(`
        UPDATE users SET is_online = 1, last_seen = NULL WHERE user_id = ?
      `).bind(userId).run();
    } else {
      await db.prepare(`
        UPDATE users SET is_online = 0, last_seen = ? WHERE user_id = ?
      `).bind(now, userId).run();
    }

    // Broadcast presence change via Socket.io
    if (io) {
      io.emit('userStatus', {
        user_id: userId,
        is_online: online === 1,
        last_seen: online === 1 ? null : now
      });
    }

    res.json({ status: 'success', message: 'Status updated' });
  } catch (err) {
    console.error('Update user status error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/chat/conversations/:conversationId/pin
 * Pin or unpin a conversation for the current user. Body: { is_pinned: boolean }
 */
router.put('/conversations/:conversationId/pin', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { conversationId } = req.params;
    const { is_pinned } = req.body;
    const userId = req.user.userId;

    const pinned = is_pinned === true ? 1 : 0;

    const permStmt = await db.prepare('SELECT id FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(conversationId, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }

    await db.prepare(`
      UPDATE conversation_participants SET is_pinned = ? WHERE conversation_id = ? AND user_id = ?
    `).bind(pinned, conversationId, userId).run();

    res.json({ status: 'success', message: `Conversation ${pinned ? 'pinned' : 'unpinned'}` });
  } catch (err) {
    console.error('Pin conversation error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/chat/conversations/:conversationId/typing
 * Broadcast a typing indicator. Body: { is_typing: boolean }
 */
router.post('/conversations/:conversationId/typing', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const io = req.app.locals.io;
    const { conversationId } = req.params;
    const { is_typing } = req.body;
    const userId = req.user.userId;

    const permStmt = await db.prepare('SELECT id, left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(conversationId, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }
    if (perm.left_at && perm.left_at !== '') {
      return res.status(403).json({ status: 'error', message: 'You have left this conversation' });
    }

    if (io) {
      io.to(`conv:${conversationId}`).emit('typing', {
        conversation_id: conversationId,
        user_id: userId,
        is_typing: is_typing === true
      });
    }

    res.json({ status: 'success', message: 'Typing indicator sent' });
  } catch (err) {
    console.error('Typing indicator error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/chat/groups/:groupId/members/:userId/role
 * Change a member's role (admin/member). Only admins can change roles.
 */
/**
 * POST /api/v1/chat/conversations/:conversationId/leave
 * Leave a conversation (marks left_at, keeps message history visible)
 */
router.post('/conversations/:conversationId/leave', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const io = req.app.locals.io;
    const { conversationId } = req.params;
    const userId = req.user.userId;

    const permStmt = await db.prepare('SELECT id, left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?');
    const perm = await permStmt.bind(conversationId, userId).first();
    if (!perm) {
      return res.status(403).json({ status: 'error', message: 'Access denied to this conversation' });
    }
    if (perm.left_at && perm.left_at !== '') {
      return res.status(403).json({ status: 'error', message: 'Already left this conversation' });
    }

    // Check if user is admin of a group
    const isGroupAdmin = false;
    const convStmt = await db.prepare('SELECT group_id FROM conversations WHERE id = ? AND is_group = 1');
    const conv = await convStmt.bind(conversationId).first();
    if (conv && conv.group_id) {
      const roleStmt = await db.prepare('SELECT role FROM chat_group_members WHERE group_id = ? AND user_id = ?');
      const role = await roleStmt.bind(conv.group_id, userId).first();
      if (role && role.role === 'admin') {
        // Admin leaving a group: transfer admin to another member, or delete if alone
        const otherMembers = await db.prepare(`
          SELECT user_id FROM chat_group_members WHERE group_id = ? AND user_id != ?
          ORDER BY joined_at ASC
        `).bind(conv.group_id, userId).all();
        const otherMemberList = otherMembers.results || otherMembers;

        if (otherMemberList.length > 0) {
          // Transfer admin to the longest-serving member (earliest joined_at)
          const newAdmin = otherMemberList[0].user_id;
          await db.prepare('UPDATE chat_group_members SET role = ? WHERE group_id = ? AND user_id = ?').bind('admin', conv.group_id, newAdmin).run();
          await db.prepare('UPDATE chat_group_members SET role = ? WHERE group_id = ? AND user_id = ?').bind('member', conv.group_id, userId).run();
        } else {
          // Admin is the only member — delete the group
          await db.prepare('DELETE FROM chat_group_members WHERE group_id = ?').bind(conv.group_id).run();
          await db.prepare('DELETE FROM chat_groups WHERE id = ?').bind(conv.group_id).run();
          await db.prepare('DELETE FROM conversation_participants WHERE conversation_id = ?').bind(conversationId).run();
          await db.prepare('DELETE FROM conversations WHERE id = ?').bind(conversationId).run();

          if (io) {
            io.emit('groupDeleted', { group_id: conv.group_id, conversation_id: conversationId });
          }

          res.json({ status: 'success', message: 'Group deleted (you were the only member)' });
          return;
        }
      }
    }

    await db.prepare(`
      UPDATE conversation_participants SET left_at = CURRENT_TIMESTAMP
      WHERE conversation_id = ? AND user_id = ?
    `).bind(conversationId, userId).run();

    if (io) {
      io.to(`conv:${conversationId}`).emit('userLeft', {
        conversation_id: conversationId,
        user_id: userId,
        left_at: new Date().toISOString()
      });
    }

    res.json({ status: 'success', message: 'Left conversation' });
  } catch (err) {
    console.error('Leave conversation error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;