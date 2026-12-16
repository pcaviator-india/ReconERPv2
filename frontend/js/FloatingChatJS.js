// ============================================================
// Floating Chat Heads (Messenger style)
// ============================================================
(function () {
  'use strict';

  window.FloatingChatModule = {
    // chatHeads: { convId: { id, name, avatar, unread, windowOpen } }
    chatHeads: {},
    currentHeadId: null,   // currently open chat window
    pollInterval: null,
    lastUnreadCount: 0,

    init: function () {
      this.startPolling();
      this.updateHeadBadge();
    },

    startPolling: function () {
      if (this.pollInterval) clearInterval(this.pollInterval);
      this.pollInterval = setInterval(function () {
        FloatingChatModule.checkForNewMessages();
      }, 5000);
    },

    stopPolling: function () {
      if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null; }
    },

    // Toggle the chat heads container visibility
    toggleHeads: function () {
      const container = document.getElementById('floatingChatHeads');
      if (!container) return;
      const heads = Object.values(this.chatHeads);
      if (heads.length === 0) {
        // No conversations yet: fetch them via API and create floating heads
        RECON_API.getConversations()
          .then(function (res) {
            const items = (res && res.data) || [];
            items.forEach(function (c) {
              const unread = Number(c.unread_count || 0);
              const name = c.name || c.other_participant_name || (c.conversation_type === 'group' ? 'Group' : 'Direct Message');
              FloatingChatModule.addChatHead(c.id, name, '', unread);
            });
            if (items.length > 0) {
              container.style.display = 'flex';
            } else {
              FloatingChatModule.showToast('No conversations yet. Open the Chat module to start one.');
            }
          })
          .catch(function (err) {
            console.error('FloatingChat toggleHeads error:', err);
            FloatingChatModule.showToast('Unable to load conversations.');
          });
        return;
      }
      if (container.style.display === 'none' || container.style.display === '') {
        container.style.display = 'flex';
      } else {
        container.style.display = 'none';
      }
    },

    // Add a chat head when a conversation is opened
    addChatHead: function (convId, convName, avatar, unread) {
      if (this.chatHeads[convId]) return; // already exists
      this.chatHeads[convId] = {
        id: convId,
        name: convName || 'Direct Message',
        avatar: avatar || '',
        unread: Number(unread || 0),
        windowOpen: false
      };
      this.renderHeads();
      this.updateHeadBadge();
    },

    // Remove a chat head permanently
    removeChatHead: function (convId) {
      delete this.chatHeads[convId];
      this.renderHeads();
      this.updateHeadBadge();
    },

    // Render all chat heads as circular bubbles
    renderHeads: function () {
      const container = document.getElementById('floatingChatHeads');
      if (!container) return;
      container.innerHTML = '';
      const heads = Object.values(this.chatHeads);
      if (heads.length === 0) return;
      heads.forEach(function (h) {
        const el = document.createElement('div');
        el.className = 'chat-head' + (h.unread > 0 ? ' has-unread' : '');
        el.onclick = function (e) {
          e.stopPropagation();
          FloatingChatModule.openHeadWindow(h.id);
        };
        const unreadBadge = h.unread > 0
          ? '<span class="head-unread-badge">' + h.unread + '</span>'
          : '';
        const avatarHtml = h.avatar
          ? '<img src="' + FloatingChatModule.escapeHtml(h.avatar) + '" class="head-avatar">'
          : '<div class="head-avatar-initials">' + FloatingChatModule.escapeHtml(String(h.name || '').charAt(0).toUpperCase()) + '</div>';
        el.innerHTML =
          avatarHtml +
          unreadBadge +
          '<button class="head-close" onclick="event.stopPropagation(); FloatingChatModule.removeChatHead(\'' + String(h.id).replace(/'/g, "\\'") + '\')">&times;</button>';
        container.appendChild(el);
      });
    },

    // Open a chat window for a conversation
    openHeadWindow: function (convId) {
      const h = this.chatHeads[convId];
      if (!h) return;
      this.currentHeadId = convId;
      h.windowOpen = true;
      this.renderHeads();
      this.loadMessages(convId);
      this.showChatWindow(convId, h.name);
    },

    // Close a chat window (but keep the head)
    closeHeadWindow: function (convId) {
      const h = this.chatHeads[convId];
      if (h) h.windowOpen = false;
      if (this.currentHeadId === convId) this.currentHeadId = null;
      this.renderHeads();
      this.hideChatWindow();
    },

    showChatWindow: function (convId, convName) {
      const windowEl = document.getElementById('floatingChatWindow');
      const titleEl = document.getElementById('floatingChatWindowTitle');
      const messagesEl = document.getElementById('floatingChatWindowMessages');
      const inputEl = document.getElementById('floatingChatWindowInput');
      if (!windowEl || !titleEl || !messagesEl || !inputEl) return;
      windowEl.style.display = 'flex';
      titleEl.textContent = convName || 'Conversation';
      messagesEl.innerHTML = '<div class="chat-window-empty">Loading messages...</div>';
      inputEl.disabled = false;
      inputEl.focus();
      this.loadMessages(convId);
    },

    hideChatWindow: function () {
      const windowEl = document.getElementById('floatingChatWindow');
      if (windowEl) windowEl.style.display = 'none';
    },

    loadMessages: function (convId) {
      if (!convId) return;
      const container = document.getElementById('floatingChatWindowMessages');
      if (!container) return;
      RECON_API.getMessages(convId, { page: 1, limit: 50 })
        .then(function (res) {
          const items = (res && res.data) || [];
          container.innerHTML = '';
          if (items.length === 0) {
            container.innerHTML = '<div class="chat-window-empty">No messages yet</div>';
            return;
          }
          items.reverse().forEach(function (m) {
            container.insertAdjacentHTML('beforeend', FloatingChatModule.messageBubble(m));
          });
          container.scrollTop = container.scrollHeight;
        })
        .catch(function (err) { console.error('FloatingChat loadMessages error:', err); });
    },

    messageBubble: function (m) {
      const isMe = m.sender_id === (window.currentUser && window.currentUser.userId);
      const bubbleClass = isMe ? 'msg-bubble me' : 'msg-bubble them';
      const time = m.created_at ? FloatingChatModule.timeAgo(m.created_at) : '';
      const body = FloatingChatModule.escapeHtml(m.body || '');
      return '<div class="d-flex ' + (isMe ? 'justify-content-end' : 'justify-content-start') + ' mb-2">' +
        '<div class="' + bubbleClass + '">' +
        body +
        '<div class="msg-meta">' + time + '</div>' +
        '</div>' +
        '</div>';
    },

    sendWindowMessage: function (convId) {
      const input = document.getElementById('floatingChatWindowInput');
      if (!input) return;
      const body = input.value.trim();
      if (!body) return;
      RECON_API.sendMessage(convId, { body: body })
        .then(function () {
          input.value = '';
          FloatingChatModule.loadMessages(convId);
          FloatingChatModule.updateHeadBadge();
        })
        .catch(function (err) { console.error('FloatingChat sendWindowMessage error:', err); });
    },

    // Poll for new messages on existing chat heads only
    checkForNewMessages: function () {
      RECON_API.getConversations()
        .then(function (res) {
          const items = (res && res.data) || [];
          let anyNew = false;
          items.forEach(function (c) {
            const cid = c.id;
            const unread = Number(c.unread_count || 0);
            const existing = FloatingChatModule.chatHeads[cid];
            if (existing && unread > (existing.unread || 0)) {
              anyNew = true;
              existing.unread = unread;
              existing.lastMessage = c.last_message || '';
              existing.lastMessageAt = c.last_message_at || '';
            }
          });
          if (anyNew) {
            FloatingChatModule.renderHeads();
            FloatingChatModule.updateHeadBadge();
            FloatingChatModule.showToast('New message received!');
          }
        })
        .catch(function (err) { console.error('FloatingChat checkForNewMessages error:', err); });
    },

    updateHeadBadge: function () {
      const badge = document.getElementById('floatingChatHeadBadge');
      if (!badge) return;
      let total = 0;
      for (const id in this.chatHeads) {
        total += this.chatHeads[id].unread || 0;
      }
      if (total > 0) {
        badge.textContent = total;
        badge.style.display = 'flex';
      } else {
        badge.style.display = 'none';
      }
    },

    showToast: function (message) {
      const toastEl = document.getElementById('reconChatToast');
      if (!toastEl) return;
      toastEl.innerHTML =
        '<div class="toast bg-dark text-white" role="alert" aria-live="assertive" aria-atomic="true">' +
        '<div class="toast-body d-flex align-items-center gap-2">' +
        '<i class="bi bi-chat"></i>' +
        this.escapeHtml(message) +
        '</div>' +
        '</div>';
      const bsToast = new bootstrap.Toast(toastEl, { autohide: true, delay: 5000 });
      bsToast.show();
    },

    timeAgo: function (isoString) {
      if (!isoString) return '';
      const d = new Date(isoString);
      const now = new Date();
      const seconds = Math.floor((now - d) / 1000);
      if (seconds < 60) return 'Just now';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + 'm';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + 'h';
      return d.toLocaleDateString();
    },

    escapeHtml: function (text) {
      if (!text) return '';
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { window.FloatingChatModule.init(); });
  } else {
    window.FloatingChatModule.init();
  }
})();
