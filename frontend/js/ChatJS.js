// ============================================================
// Chat Module (Feature 2) - Real-time with Socket.io
// WhatsApp-like features: read receipts, typing, online status,
// pin chats, quote replies, media attachments, new chat/group
// ============================================================
(function () {
  'use strict';

  window.ChatModule = {
    currentConvId: null,
    socket: null,
    usersCache: [],
    socketConnected: false,
    pollInterval: null,
    typingTimeout: null,
    replyingTo: null, // { id, author, body } for quote reply
    pendingFile: null, // file data waiting to be sent
    convFilter: 'all', // 'all' | 'direct' | 'group'
    userSelectionMode: null,
    selectedGroupParticipants: [],
    // Voice/video recording state
    mediaRecorder: null,
    recordedChunks: [],
    recordingType: null, // 'audio' | 'video'
    recordingStartTime: null,
    recordingTimer: null,
    recordedBlob: null,

    init: function () {
      this.loadConversations();
      this.loadUsers();
      this.initSocket();
      this.startStatusPolling();
    },

    // ── Socket.io real-time connection ──
    initSocket: function () {
      try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const host = window.location.host;
        const socketUrl = protocol + '//' + host;

        this.socket = io(socketUrl, {
          transports: ['websocket', 'polling'],
          query: { userId: window.currentUser && window.currentUser.userId ? window.currentUser.userId : '' },
          reconnection: true,
          reconnectionAttempts: 5,
          reconnectionDelay: 1000
        });

        this.socket.on('connect', () => {
          this.socketConnected = true;
          console.log('Chat socket connected');
          RECON_API.setUserStatus(true).catch(() => {});
        });

        this.socket.on('disconnect', () => {
          this.socketConnected = false;
          console.log('Chat socket disconnected');
        });

        this.socket.on('newMessage', (msg) => {
          console.log('New message via socket:', msg);
          if (String(msg.conversation_id) === String(this.currentConvId)) {
            this.appendMessage(msg);
          }
          this.loadConversations();
        });

        this.socket.on('messageRead', (data) => {
          if (String(data.conversation_id) === String(this.currentConvId)) {
            this.updateReadReceipt(data.message_id, data.user_id);
          }
        });

        this.socket.on('typing', (data) => {
          if (String(data.conversation_id) !== String(this.currentConvId)) return;
          if (data.user_id === (window.currentUser && window.currentUser.userId)) return;
          this.showTypingIndicator(data.user_id, data.is_typing);
        });

        this.socket.on('userStatus', (data) => {
          if (this.currentConvId) {
            this.updateConversationStatusDot(data.user_id, data.is_online, data.last_seen);
          }
        });

        this.socket.on('connect_error', (err) => {
          console.warn('Socket.io connection error:', err.message);
        });
      } catch (e) {
        console.warn('Socket.io not available, falling back to polling:', e.message);
        this.startPolling();
      }
    },

    startStatusPolling: function () {
      if (this.statusPollInterval) clearInterval(this.statusPollInterval);
      this.statusPollInterval = setInterval(() => {
        if (this.currentConvId) this.refreshConversationStatus();
      }, 15000);
    },

    startPolling: function () {
      if (this.pollInterval) clearInterval(this.pollInterval);
      this.pollInterval = setInterval(() => {
        if (this.currentConvId) this.loadMessages(this.currentConvId);
        else this.loadConversations();
      }, 5000);
    },

    stopPolling: function () {
      if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null; }
      if (this.statusPollInterval) { clearInterval(this.statusPollInterval); this.statusPollInterval = null; }
    },

    // ── Conversations ──
    loadConversations: function () {
      const list = document.getElementById('chatConvList');
      const empty = document.getElementById('chatConvEmpty');
      if (!list) return;
      list.innerHTML = '';
      if (empty) empty.style.display = 'none';

      RECON_API.getConversations()
        .then(function (res) {
          const items = (res && res.data) || [];
          if (items.length === 0) {
            if (empty) empty.style.display = 'block';
            return;
          }
          if (empty) empty.style.display = 'none';
          items.forEach(function (c) {
            // Apply conversation type filter
            if (ChatModule.convFilter === 'direct' && c.conversation_type !== 'direct') return;
            if (ChatModule.convFilter === 'group' && c.conversation_type !== 'group') return;

            const unread = Number(c.unread_count || 0);
            const isActive = c.id === ChatModule.currentConvId ? 'active' : '';
            const isPinned = Number(c.is_pinned || 0) === 1;
            const isGroup = c.conversation_type === 'group';
            const name = c.name || c.other_participant_name || (isGroup ? 'Group' : 'Direct Message');
            const lastMsg = c.last_message ? ChatModule.escapeHtml(c.last_message) : '';
            const time = c.last_message_at ? ChatModule.timeAgo(c.last_message_at) : '';
            const typeBadge = isGroup ? '<span class="badge bg-info text-dark rounded-pill" style="font-size:0.65rem;"><i class="bi bi-people"></i> Group</span>' : '';
            const pinBadge = isPinned ? '<span class="chat-pin-badge" title="Pinned"><i class="bi bi-pushpin-fill"></i></span>' : '<span class="chat-pin-badge" style="opacity:0.4" title="Pin chat"><i class="bi bi-pushpin"></i></span>';
            const item = document.createElement('div');
            item.className = 'list-group-item list-group-item-action ' + isActive;
            item.style.cursor = 'pointer';
            item.onclick = function (e) { if (!e.target.classList.contains('pin-btn') && !e.target.classList.contains('group-settings-btn')) ChatModule.openConversation(c.id, name); };
            item.innerHTML =
              '<div class="d-flex w-100 justify-content-between align-items-center">' +
              '<div style="flex:1;">' +
              '<strong class="d-block text-dark">' + ChatModule.escapeHtml(name) + '</strong>' + pinBadge + typeBadge +
              '<small class="text-body-secondary">' + lastMsg + '</small>' +
              '</div>' +
              '<div class="text-end">' +
              '<button class="pin-btn btn btn-link btn-sm text-muted p-1" onclick="event.stopPropagation(); ChatModule.togglePin(' + c.id + ', ' + (isPinned ? 0 : 1) + ')" title="Pin chat"><i class="bi bi-pushpin"></i></button>' +
              (isGroup ? '<button class="group-settings-btn btn btn-link btn-sm text-muted p-1 ms-1" onclick="event.stopPropagation(); ChatModule.openGroupSettings(' + (c.group_id || c.id) + ', \'' + ChatModule.escapeJs(name) + '\')" title="Group settings"><i class="bi bi-gear"></i></button>' : '') +
              (isGroup ? '<button class="leave-btn btn btn-link btn-sm text-muted p-1 ms-1" onclick="event.stopPropagation(); ChatModule.leaveConversation(' + c.id + ', \'' + ChatModule.escapeJs(name) + '\')" title="Leave group"><i class="bi bi-door-open"></i></button>' : '') +
              (unread > 0 ? '<span class="badge bg-danger rounded-pill">' + unread + '</span>' : '') +
              '<br><small class="text-muted">' + time + '</small>' +
              '</div></div>';
            list.appendChild(item);

            // Register floating chat head for this conversation
            if (window.FloatingChatModule) {
              FloatingChatModule.addChatHead(c.id, name, '', unread);
            }
          });
        })
        .catch(function (err) { Swal.fire('Error', 'Load conversations failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat loadConversations error:', err); });
    },

    openConversation: function (convId, convName) {
      this.currentConvId = convId;
      this.replyingTo = null;
      const banner = document.getElementById('chatReplyBanner');
      if (banner) banner.style.display = 'none';
      const titleEl = document.getElementById('chatConvTitle');
      if (titleEl) titleEl.textContent = convName;
      const statusEl = document.getElementById('chatConvStatus');
      const sendBtn = document.getElementById('chatSendBtn');
      if (sendBtn) sendBtn.disabled = false;
      const input = document.getElementById('chatInput');
      if (input) {
        input.disabled = false;
        input.focus();
      }
      // Register floating chat head
      if (window.FloatingChatModule) {
        FloatingChatModule.addChatHead(convId, convName, '', 0);
      }
      // Join socket room for real-time messages
      if (this.socket && this.socketConnected) {
        this.socket.emit('joinConversation', convId);
      }
      this.loadMessages(convId);
      this.refreshConversationStatus();
      document.querySelectorAll('#chatConvList .list-group-item').forEach(function (el) {
        el.classList.remove('active');
      });
      // Mark all messages in this conversation as read
      this.markConversationRead(convId);
    },

    refreshConversationStatus: function () {
      if (!this.currentConvId) return;
      RECON_API.getMessages(this.currentConvId, { page: 1, limit: 5 })
        .then(function (res) {
          const items = (res && res.data) || [];
          const senderIds = new Set(items.map(m => m.sender_id).filter(Boolean));
          senderIds.forEach(function (uid) {
            if (uid === (window.currentUser && window.currentUser.userId)) return;
            RECON_API.getUserStatus(uid).then(function (res) {
              if (res && res.data) {
                ChatModule.updateConversationStatusDot(res.data.user_id, res.data.is_online, res.data.last_seen);
              }
            }).catch(() => {});
          });
        })
        .catch(() => {});
    },

    updateConversationStatusDot: function (userId, isOnline, lastSeen) {
      const statusEl = document.getElementById('chatConvStatus');
      if (!statusEl) return;
      const dot = isOnline
        ? '<span class="status-dot online"></span>Online'
        : '<span class="status-dot"></span>Last seen ' + (lastSeen ? ChatModule.timeAgo(lastSeen) : 'unknown');
      statusEl.textContent = '';
      const span = document.createElement('span');
      span.innerHTML = dot;
      statusEl.appendChild(span);
    },

    loadMessages: function (convId) {
      const container = document.getElementById('chatMessagesList');
      if (!container || !convId || convId !== ChatModule.currentConvId) return;
      RECON_API.getMessages(convId, { page: 1, limit: 100 })
        .then(function (res) {
          const items = (res && res.data) || [];
          container.innerHTML = '';
          items.forEach(function (m) {
            container.appendChild(ChatModule.messageBubble(m));
          });
          const wrapper = document.getElementById('chatMessages');
          if (wrapper) wrapper.scrollTop = wrapper.scrollHeight;
        })
        .catch(function (err) { Swal.fire('Error', 'Load messages failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat loadMessages error:', err); });
    },

    appendMessage: function (m) {
      const container = document.getElementById('chatMessagesList');
      if (!container) return;
      container.appendChild(ChatModule.messageBubble(m));
      const wrapper = document.getElementById('chatMessages');
      if (wrapper) wrapper.scrollTop = wrapper.scrollHeight;
    },

    updateReadReceipt: function (messageId, userId) {
      const bubbles = document.querySelectorAll('#chatMessages .msg-bubble');
      bubbles.forEach(function (bubble) {
        if (bubble.dataset.messageId == messageId) {
          const receipt = bubble.querySelector('.msg-read-receipt');
          if (receipt) {
            receipt.className = 'msg-read-receipt read';
            receipt.title = 'Read';
          }
        }
      });
    },

    markConversationRead: function (convId) {
      RECON_API.getMessages(convId, { page: 1, limit: 100 })
        .then(function (res) {
          const items = (res && res.data) || [];
          const me = window.currentUser && window.currentUser.userId;
          items.forEach(function (m) {
            if (m.sender_id !== me) {
              RECON_API.markMessageRead(m.id).catch(() => {});
            }
          });
        })
        .catch(() => {});
    },

    messageBubble: function (m) {
      const isMe = m.sender_id === (window.currentUser && window.currentUser.userId);
      const bubbleClass = isMe ? 'bg-success text-white' : 'bg-white border';
      const bubbleStyle = isMe ? 'style="background-color: #a7d9a7 !important;"' : '';
      const align = isMe ? 'd-flex justify-content-end' : 'd-flex justify-content-start';
      const div = document.createElement('div');
      div.className = 'mb-2 ' + align;
      div.dataset.messageId = m.id;
      const time = m.created_at ? ChatModule.timeAgo(m.created_at) : '';
      const sender = m.sender_name || 'You';
      const body = ChatModule.escapeHtml(m.body || '');
      let mediaHtml = '';
      if (m.file_url) {
        const fileName = m.original_name || m.file_url.split('/').pop() || 'Attachment';
        const isImage = m.media_type && m.media_type.startsWith('image/');
        const isVideo = m.media_type && m.media_type.startsWith('video/');
        const isAudio = m.media_type && m.media_type.startsWith('audio/');
        const fileIcon = isImage ? 'bi-file-earmark-image' : isVideo ? 'bi-file-earmark-play' : isAudio ? 'bi-file-earmark-music' : 'bi-file-earmark';
        const linkClass = isMe ? 'chat-file-link me' : 'chat-file-link them';
        const isPdf = m.media_type && m.media_type === 'application/pdf';
        if (isImage) {
          mediaHtml = '<div class="mt-2"><img src="' + ChatModule.escapeHtml(m.file_url) + '" class="img-fluid rounded" style="max-width: 200px; max-height: 200px; object-fit: cover;" alt="' + ChatModule.escapeHtml(fileName) + '"></div>';
        } else if (isVideo) {
          mediaHtml = '<div class="mt-2"><video controls class="img-fluid rounded" style="max-width: 200px; max-height: 200px;"><source src="' + ChatModule.escapeHtml(m.file_url) + '" type="' + ChatModule.escapeHtml(m.media_type) + '">Your browser does not support the video tag.</video></div>';
        } else if (isAudio) {
          mediaHtml = '<div class="mt-2"><audio controls class="w-100"><source src="' + ChatModule.escapeHtml(m.file_url) + '" type="' + ChatModule.escapeHtml(m.media_type) + '">Your browser does not support the audio tag.</audio></div>';
        } else if (isPdf) {
          mediaHtml = '<div class="mt-2"><embed src="' + ChatModule.escapeHtml(m.file_url) + '" type="application/pdf" width="200" height="200" style="border:1px solid #ddd;border-radius:8px;"></embed>';
        } else {
          mediaHtml = '<div class="mt-2"><a href="' + ChatModule.escapeHtml(m.file_url) + '" class="btn btn-outline-' + (isMe ? 'light' : 'primary') + ' btn-sm ' + linkClass + ' border-' + (isMe ? 'light' : 'primary') + '" target="_blank"><i class="bi ' + fileIcon + '"></i> ' + ChatModule.escapeHtml(fileName) + '</a></div>';
        }
      }

      // Quote reply preview
      let quoteHtml = '';
      if (m.replied_to) {
        quoteHtml = '<div class="msg-quote ' + (isMe ? 'me' : '') + '">' +
          '<span class="msg-quote-author">' + ChatModule.escapeHtml(m.replied_to_author || 'Someone') + ':</span> ' +
          ChatModule.escapeHtml(m.replied_to_body || '') +
          '</div>';
      }

      // Read receipt (only for messages sent by me)
      let receiptHtml = '';
      if (isMe) {
        const isRead = m.read === 1 || (m.read_receipts && m.read_receipts.length > 0);
        receiptHtml = '<span class="msg-read-receipt ' + (isRead ? 'read' : 'sent') + '" title="' + (isRead ? 'Read' : 'Sent') + '">' +
          (isRead ? '<i class="bi bi-check-all"></i>' : '<i class="bi bi-check"></i>') +
          '</span>';
      }

      // Reply action for messages from others
      let replyHtml = '';
      if (!isMe) {
        replyHtml = '<div class="mt-1"><button class="btn btn-link btn-sm text-secondary p-0" onclick="ChatModule.replyToMessage(' + m.id + ', \'' + ChatModule.escapeJs(sender) + '\', \'' + ChatModule.escapeJs(body) + '\')" title="Reply"><i class="bi bi-reply"></i> Reply</button></div>';
      }

      div.innerHTML =
        '<div class="' + bubbleClass + ' px-3 py-2 rounded-3 position-relative" style="max-width: 75%; ' + bubbleStyle + '">' +
        quoteHtml +
        '<div class="small text-body-secondary mb-1 d-flex align-items-center">' + (isMe ? 'You' : sender) + ' <span class="text-muted">' + time + '</span>' + receiptHtml + '</div>' +
        '<div>' + body + '</div>' +
        mediaHtml +
        replyHtml +
        '</div>';
      return div;
    },

    // ── Typing indicator ──
    onInputChange: function () {
      const input = document.getElementById('chatInput');
      const isTyping = !!input && input.value.trim().length > 0;
      if (this.typingTimeout) clearTimeout(this.typingTimeout);
      if (this.socket && this.socketConnected && this.currentConvId) {
        this.socket.emit('typing', { conversation_id: this.currentConvId, is_typing: isTyping });
      } else {
        RECON_API.sendTyping(this.currentConvId, isTyping).catch(() => {});
      }
      this.typingTimeout = setTimeout(() => {
        if (this.socket && this.socketConnected && this.currentConvId) {
          this.socket.emit('typing', { conversation_id: this.currentConvId, is_typing: false });
        } else {
          RECON_API.sendTyping(this.currentConvId, false).catch(() => {});
        }
      }, 1500);
    },

    showTypingIndicator: function (userId, isTyping) {
      const indicator = document.getElementById('chatTypingIndicator');
      const textEl = document.getElementById('chatTypingText');
      if (!indicator || !textEl) return;
      const user = (this.usersCache || []).find(u => String(u.id || u.user_id) === String(userId));
      const name = user ? (user.name || user.user_id) : 'Someone';
      if (isTyping) {
        textEl.textContent = name + ' is typing...';
        indicator.style.display = 'block';
      } else {
        indicator.style.display = 'none';
      }
    },

    // ── Send message ──
    sendMessage: function () {
      const input = document.getElementById('chatInput');
      if (!input) return;
      const body = input.value.trim();
      if (!body && !this.pendingFile) { Swal.fire('Info', 'Type a message first.', 'info'); return; }
      if (!this.currentConvId) { Swal.fire('Info', 'No conversation selected.', 'info'); return; }

      const msgData = {
        conversation_id: this.currentConvId,
        body: body || null,
        message_type: this.pendingFile ? (this.pendingFile.content_type || 'text') : 'text',
        file_url: this.pendingFile ? this.pendingFile.file_url : null,
        media_type: this.pendingFile ? this.pendingFile.media_type : null,
        file_size: this.pendingFile ? this.pendingFile.file_size : null,
        replied_to: this.replyingTo ? this.replyingTo.id : null
      };

      RECON_API.sendMessage(this.currentConvId, msgData)
        .then(function () {
          input.value = '';
          ChatModule.pendingFile = null;
          ChatModule.replyingTo = null;
          const banner = document.getElementById('chatReplyBanner');
          if (banner) banner.style.display = 'none';
          const attachBtn = document.getElementById('chatAttachBtn');
          if (attachBtn) attachBtn.classList.remove('btn-danger');
          // Socket.io will push the message back via newMessage event
          if (!ChatModule.socketConnected) {
            ChatModule.loadMessages(ChatModule.currentConvId);
            ChatModule.loadConversations();
          }
        })
        .catch(function (err) { Swal.fire('Error', 'Send failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat sendMessage error:', err); });
    },

    // ── File attachment ──
    openFilePicker: function () {
      // Open attachment source picker modal
      const modal = new bootstrap.Modal(document.getElementById('chatAttachSourceModal'));
      modal.show();
    },

    pickAttachmentSource: function (source) {
      // Close the source picker modal
      const sourceModal = bootstrap.Modal.getInstance(document.getElementById('chatAttachSourceModal'));
      if (sourceModal) sourceModal.hide();

      if (source === 'local') {
        // Upload from PC
        const input = document.getElementById('chatFileInput');
        if (input) input.click();
      } else if (source === 'system') {
        // Find from system - open system file browser modal
        this.loadSystemFiles();
        const sysModal = new bootstrap.Modal(document.getElementById('chatSystemFileModal'));
        sysModal.show();
      }
    },

    loadSystemFiles: function () {
      const type = document.getElementById('chatSystemFileType')?.value || 'all';
      const search = (document.getElementById('chatSystemFileSearch')?.value || '').toLowerCase();
      const tbody = document.getElementById('chatSystemFileBody');
      const empty = document.getElementById('chatSystemFileEmpty');
      if (!tbody) return;

      // Mock system files - in production this would come from an API
      const allFiles = [
        { name: 'Requisition_Q4_2026.pdf', type: 'PDF', source: 'Requisitions', date: '2026-11-20', category: 'requisition', url: '/uploads/system/req_q4.pdf' },
        { name: 'Quote_ACME_001.pdf', type: 'PDF', source: 'Quotes', date: '2026-11-19', category: 'quote', url: '/uploads/system/quote_acme.pdf' },
        { name: 'PO_2026-1145.xlsx', type: 'Excel', source: 'Purchase Orders', date: '2026-11-18', category: 'purchase-order', url: '/uploads/system/po_1145.xlsx' },
        { name: 'SupplierQuote_VendorB.pdf', type: 'PDF', source: 'Supplier Quotes', date: '2026-11-17', category: 'supplier-quote', url: '/uploads/system/sq_vendorb.pdf' },
        { name: 'Invoice_Inv-8891.pdf', type: 'PDF', source: 'Invoices', date: '2026-11-16', category: 'invoice', url: '/uploads/system/inv_8891.pdf' },
        { name: 'Diwali_Poster.png', type: 'Image', source: 'Images', date: '2026-11-15', category: 'image', url: '/uploads/system/diwali.png' },
        { name: 'Product_Catalog.pdf', type: 'PDF', source: 'Documents', date: '2026-11-14', category: 'document', url: '/uploads/system/catalog.pdf' },
        { name: 'Site_Transfer_Manifest.xlsx', type: 'Excel', source: 'Documents', date: '2026-11-13', category: 'document', url: '/uploads/system/transfer_manifest.xlsx' }
      ];

      let filtered = allFiles.filter(f => {
        const typeMatch = type === 'all' || f.category === type;
        const searchMatch = f.name.toLowerCase().includes(search);
        return typeMatch && searchMatch;
      });

      tbody.innerHTML = '';
      if (filtered.length === 0) {
        if (empty) empty.style.display = 'block';
        return;
      }
      if (empty) empty.style.display = 'none';

      filtered.forEach(function (f) {
        const tr = document.createElement('tr');
        tr.innerHTML =
          '<td>' + ChatModule.escapeHtml(f.name) + '</td>' +
          '<td><span class="badge bg-secondary">' + ChatModule.escapeHtml(f.type) + '</span></td>' +
          '<td><span class="text-muted small">' + ChatModule.escapeHtml(f.source) + '</span></td>' +
          '<td><span class="text-muted small">' + ChatModule.escapeHtml(f.date) + '</span></td>' +
          '<td><button class="btn btn-sm btn-outline-primary" onclick="ChatModule.selectSystemFile(\'' + ChatModule.escapeJs(f.url) + '\', \'' + ChatModule.escapeJs(f.name) + '\', \'' + ChatModule.escapeJs(f.type) + '\')">Attach</button></td>';
        tbody.appendChild(tr);
      });
    },

    selectSystemFile: function (fileUrl, fileName, fileType) {
      // Close modal
      const sysModal = bootstrap.Modal.getInstance(document.getElementById('chatSystemFileModal'));
      if (sysModal) sysModal.hide();

      // Attach the system file as a reference (not uploaded)
      if (!this.currentConvId) { Swal.fire('Info', 'No conversation selected.', 'info'); return; }

      const mediaType = fileType === 'Image' ? 'image/png' :
                        fileType === 'PDF' ? 'application/pdf' :
                        fileType === 'Excel' ? 'application/vnd.ms-excel' : 'application/octet-stream';

      this.pendingFile = {
        file_url: fileUrl,
        media_type: mediaType,
        content_type: mediaType,
        file_size: 0,
        original_name: fileName
      };

      const attachBtn = document.getElementById('chatAttachBtn');
      if (attachBtn) attachBtn.classList.add('btn-danger');

      // Auto-send if there's text in the input
      const input = document.getElementById('chatInput');
      if (input && input.value.trim()) {
        this.sendMessage();
      }
    },

    onFileSelected: function (files) {
      if (!files || files.length === 0) return;
      const file = files[0];
      if (!this.currentConvId) { Swal.fire('Info', 'No conversation selected.', 'info'); return; }
      const formData = new FormData();
      formData.append('file', file);

      RECON_API.uploadChatFile(formData)
        .then(function (res) {
          const fileData = res && res.data;
          if (!fileData) { Swal.fire('Error', 'Upload failed: no data returned', 'error'); return; }
          ChatModule.pendingFile = {
            file_url: fileData.file_url,
            media_type: fileData.content_type,
            content_type: fileData.content_type,
            file_size: fileData.size,
            original_name: fileData.original_name
          };
          const attachBtn = document.getElementById('chatAttachBtn');
          if (attachBtn) attachBtn.classList.add('btn-danger');
          // Auto-send if there's text in the input
          const input = document.getElementById('chatInput');
          if (input && input.value.trim()) {
            ChatModule.sendMessage();
          }
        })
        .catch(function (err) { Swal.fire('Error', 'File upload failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat upload error:', err); });
    },

    // ── Reply / quote ──
    replyToMessage: function (messageId, author, body) {
      this.replyingTo = { id: messageId, author: author, body: body };
      const banner = document.getElementById('chatReplyBanner');
      const authorEl = document.getElementById('chatReplyBannerAuthor');
      const textEl = document.getElementById('chatReplyBannerText');
      if (banner) {
        if (authorEl) authorEl.textContent = author || 'Someone';
        if (textEl) textEl.textContent = body || '';
        banner.style.display = 'block';
      }
      const input = document.getElementById('chatInput');
      if (input) input.focus();
    },

    cancelReply: function () {
      this.replyingTo = null;
      const banner = document.getElementById('chatReplyBanner');
      if (banner) banner.style.display = 'none';
    },

    // ── New conversation (direct) ──
    onUserSearchInput: function (value) {
      const resultsEl = document.getElementById('chatUserSearchResults');
      if (!resultsEl) return;
      const q = (value || '').trim().toLowerCase();
      if (!q) {
        resultsEl.style.display = 'none';
        resultsEl.innerHTML = '';
        return;
      }
      const matches = this.usersCache.filter(function (u) {
        return String(u.id || u.user_id || '').toLowerCase().includes(q) ||
               String(u.name || '').toLowerCase().includes(q) ||
               String(u.email || '').toLowerCase().includes(q);
      }).slice(0, 10);
      if (matches.length === 0) {
        resultsEl.innerHTML = '<div class="dropdown-item text-muted small">No users found</div>';
        resultsEl.style.display = 'block';
        return;
      }
      resultsEl.innerHTML = matches.map(function (u) {
        const uid = u.id || u.user_id || '';
        const uname = u.name || '';
        const uemail = u.email || '';
        return '<a class="dropdown-item py-2" href="javascript:void(0)" data-user-id="' + String(uid) + '" data-user-name="' + ChatModule.escapeHtml(uname) + '">' +
          '<div class="d-flex w-100 align-items-center">' +
          '<div class="me-2">' + ChatModule.escapeHtml(String(uname || uid).charAt(0).toUpperCase()) + '</div>' +
          '<div class="flex-grow-1">' +
          '<div class="fw-small">' + ChatModule.escapeHtml(uname) + '</div>' +
          '<div class="text-muted small">' + ChatModule.escapeHtml(uemail) + ' • ID: ' + ChatModule.escapeHtml(uid) + '</div>' +
          '</div>' +
          '</div>' +
          '</a>';
      }).join('');
      resultsEl.style.display = 'block';
      resultsEl.querySelectorAll('a[data-user-id]').forEach(function (el) {
        el.onclick = function (e) {
          e.preventDefault();
          var userId = el.getAttribute('data-user-id');
          var userName = el.getAttribute('data-user-name');
          ChatModule.startConversationWithUser(userId, userName);
        };
      });
    },

    startConversationWithUser: function (userId, userName) {
      RECON_API.createConversation({ conversation_type: 'direct', participant_ids: [userId] })
        .then(function (res) {
          const newId = res && res.data && res.data.id;
          if (!newId) { Swal.fire('Error', 'Conversation created but no ID returned.', 'error'); return; }
          const input = document.getElementById('chatNewConvInput');
          if (input) input.value = '';
          const resultsEl = document.getElementById('chatUserSearchResults');
          if (resultsEl) { resultsEl.style.display = 'none'; resultsEl.innerHTML = ''; }
          ChatModule.loadConversations();
          setTimeout(function () { ChatModule.openConversation(newId, userName || 'New Conversation'); }, 300);
        })
        .catch(function (err) { Swal.fire('Error', 'Create conversation failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat startConversationWithUser error:', err); });
    },

    // ── Open chat in popup window ──
    openInPopup: function () {
      const popupUrl = window.location.origin + '/chat-popup.html';
      const popup = window.open(popupUrl, 'reconChatPopup', 'width=1100,height=700,resizable=yes,scrollbars=yes');
      if (!popup) {
        Swal.fire('Info', 'Popup was blocked by your browser. Please allow popups for this site.', 'info');
      }
    },

    // ── New conversation (direct) ──
    newConversation: function () {
      // New direct chat: open user selection modal (single select)
      this.openUserSelectionModal('direct');
    },

    // ── User selection modal (for new chat or group participants) ──
    openUserSelectionModal: function (mode) {
      // mode: 'direct' (single select) or 'group' (multi select)
      this.userSelectionMode = mode;
      this.selectedGroupParticipants = [];

      const listEl = document.getElementById('chatUserSelectionList');
      const searchEl = document.getElementById('chatUserSelectionSearch');
      const titleEl = document.getElementById('chatUserSelectionTitle');
      const doneBtn = document.getElementById('chatUserSelectionDone');
      const groupFields = document.getElementById('chatUserSelectionGroupFields');
      const groupNameEl = document.getElementById('chatGroupNameInput');
      const groupDescEl = document.getElementById('chatGroupDescInput');

      if (titleEl) titleEl.textContent = mode === 'group' ? 'Create group chat' : 'Start new chat';
      if (doneBtn) {
        doneBtn.style.display = 'inline-block';
        doneBtn.disabled = true;
      }
      if (groupFields) {
        // Show group name/desc fields only for group mode
        groupFields.style.display = mode === 'group' ? 'block' : 'none';
      }
      if (groupNameEl) groupNameEl.value = '';
      if (groupDescEl) groupDescEl.value = '';
      if (searchEl) searchEl.value = '';
      if (listEl) listEl.innerHTML = '';

      this.renderUserSelectionList();

      const modalEl = document.getElementById('chatUserSelectionModal');
      const modal = new bootstrap.Modal(modalEl);
      // Clear state when modal is hidden (cancel/close)
      modalEl.addEventListener('hidden.bs.modal', function () {
        ChatModule.selectedGroupParticipants = [];
        if (groupNameEl) groupNameEl.value = '';
        if (groupDescEl) groupDescEl.value = '';
      }, { once: true });
      modal.show();
    },

    renderUserSelectionList: function () {
      const listEl = document.getElementById('chatUserSelectionList');
      const search = (document.getElementById('chatUserSelectionSearch')?.value || '').toLowerCase();
      if (!listEl) return;

      const matches = this.usersCache.filter(function (u) {
        const name = String(u.name || '').toLowerCase();
        const email = String(u.email || '').toLowerCase();
        const id = String(u.id || u.user_id || '').toLowerCase();
        return name.includes(search) || email.includes(search) || id.includes(search);
      });

      const isMulti = this.userSelectionMode === 'group';
      listEl.innerHTML = matches.map(function (u) {
        const uid = u.id || u.user_id || '';
        const uname = u.name || '';
        const alreadySelected = ChatModule.selectedGroupParticipants && ChatModule.selectedGroupParticipants.some(function (p) { return p.id === uid; });
        const checked = alreadySelected ? 'checked' : '';
        const inputType = isMulti ? 'checkbox' : 'radio';
        const inputName = isMulti ? 'groupUser' : 'directUser';
        return '<div class="form-check d-flex align-items-center justify-content-between p-2 border-bottom cursor-pointer">' +
          '<div class="form-check">' +
          '<input class="form-check-input" type="' + inputType + '" name="' + inputName + '" value="' + ChatModule.escapeHtml(uid) + '" ' + checked +
          ' onclick="ChatModule.toggleUserSelection(\'' + ChatModule.escapeJs(uid) + '\', \'' + ChatModule.escapeJs(uname) + '\', this.checked)">' +
          '<label class="form-check-label mb-0 cursor-pointer">' + ChatModule.escapeHtml(uname) + '</label>' +
          '</div>' +
          '<div class="text-muted small">' + ChatModule.escapeHtml(u.email || '') + '</div>' +
          '</div>';
      }).join('');
    },

    toggleUserSelection: function (uid, name, checked) {
      if (!this.selectedGroupParticipants) this.selectedGroupParticipants = [];
      if (checked) {
        if (!this.selectedGroupParticipants.some(function (p) { return p.id === uid; })) {
          this.selectedGroupParticipants.push({ id: uid, name: name });
        }
      } else {
        this.selectedGroupParticipants = this.selectedGroupParticipants.filter(function (p) { return p.id !== uid; });
      }
      const doneBtn = document.getElementById('chatUserSelectionDone');
      if (doneBtn) {
        if (this.userSelectionMode === 'direct') {
          doneBtn.disabled = this.selectedGroupParticipants.length === 0;
        } else {
          doneBtn.disabled = this.selectedGroupParticipants.length === 0;
        }
      }
    },

    confirmUserSelection: function () {
      const modal = bootstrap.Modal.getInstance(document.getElementById('chatUserSelectionModal'));
      if (modal) modal.hide();

      if (this.userSelectionMode === 'direct') {
        const sel = this.selectedGroupParticipants && this.selectedGroupParticipants[0];
        if (sel) {
          this.startConversationWithUser(sel.id, sel.name);
        }
      } else if (this.userSelectionMode === 'group') {
        this.createGroupWithParticipants(this.selectedGroupParticipants || []);
      }
    },

    createGroupWithParticipants: function (participants) {
      const groupNameEl = document.getElementById('chatGroupNameInput');
      const groupDescEl = document.getElementById('chatGroupDescInput');
      const name = (groupNameEl && groupNameEl.value.trim()) || '';
      const description = (groupDescEl && groupDescEl.value.trim()) || '';

      if (!name) {
        Swal.fire('Info', 'Please enter a group name.', 'info');
        if (groupNameEl) groupNameEl.focus();
        return;
      }

      const participantIds = participants.map(function (p) { return p.id; });

      RECON_API.createGroup({ name: name.trim(), description: description, participant_ids: participantIds })
        .then(function (res) {
          const convId = res && res.data && res.data.conversation_id;
          if (!convId) { Swal.fire('Error', 'Group created but no conversation ID returned.', 'error'); return; }
          // Clear group fields
          if (groupNameEl) groupNameEl.value = '';
          if (groupDescEl) groupDescEl.value = '';
          ChatModule.loadConversations();
          setTimeout(function () { ChatModule.openConversation(convId, name.trim()); }, 300);
        })
        .catch(function (err) { Swal.fire('Error', 'Create group failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat createGroup error:', err); });
    },

    // ── Group settings: add / remove members ──
    openGroupSettings: function (groupId, groupName) {
      this.currentGroupId = groupId;
      RECON_API.getGroups().then(function (res) {
        const groups = (res && res.data) || [];
        const group = groups.find(function (g) { return String(g.id) === String(groupId); });
        if (!group) { Swal.fire('Error', 'Group not found.', 'error'); return; }

        // Fetch members
        RECON_API._request('/chat/groups/' + encodeURIComponent(groupId) + '/members', 'GET')
          .then(function (mres) {
            const members = (mres && mres.data) || [];
            ChatModule.renderGroupSettings(group, members);
          })
          .catch(function (err) { Swal.fire('Error', 'Failed to load group members.', 'error'); });
      }).catch(function (err) { Swal.fire('Error', 'Failed to load group.', 'error'); });
    },

    renderGroupSettings: function (group, members) {
      const modalEl = document.getElementById('chatGroupSettingsModal');
      if (!modalEl) return;

      const me = window.currentUser && window.currentUser.userId;
      const membersHtml = members.length > 0 ? members.map(function (m) {
        const isAdmin = m.role === 'admin';
        const isCreator = m.user_id === me;
        const canRemove = !isAdmin || !isCreator; // can't remove last admin / creator
        const roleSelect = '<select class="form-select form-select-sm" onchange="ChatModule.changeMemberRole(\'' + ChatModule.escapeJs(m.user_id) + '\', this.value)">' +
          '<option value="member" ' + (m.role === 'member' ? 'selected' : '') + '>Member</option>' +
          '<option value="admin" ' + (m.role === 'admin' ? 'selected' : '') + '>Admin</option>' +
          '</select>';
        return '<tr>' +
          '<td>' + ChatModule.escapeHtml(m.name || m.user_id) + '</td>' +
          '<td>' + roleSelect + '</td>' +
          '<td>' + (canRemove ? '<button class="btn btn-sm btn-outline-danger" onclick="ChatModule.removeGroupMember(\'' + ChatModule.escapeJs(m.user_id) + '\', \'' + ChatModule.escapeJs(m.name || m.user_id) + '\')">Remove</button>' : '<span class="text-muted">-</span>') + '</td>' +
          '</tr>';
      }).join('') : '<tr><td colspan="3" class="text-muted text-center py-3">No members yet</td></tr>';

      const addUserHtml = '<div class="input-group mb-3">' +
        '<input type="text" id="chatGroupAddUserSearch" class="form-control form-control-sm" placeholder="Search user to add..." oninput="ChatModule.renderGroupAddUserList()">' +
        '<button class="btn btn-outline-secondary" type="button" onclick="ChatModule.renderGroupAddUserList()"><i class="bi bi-search"></i></button>' +
        '</div>' +
        '<div id="chatGroupAddUserList" style="max-height: 250px; overflow-y: auto; border: 1px solid #dee2e6; border-radius: 0.375rem;"></div>' +
        '<div id="chatGroupAddUserEmpty" class="text-muted small p-2" style="display:none;">No users found</div>';

      // Populate existing modal
      document.getElementById('chatGroupSettingsTitle').textContent = 'Group settings: ' + ChatModule.escapeHtml(group.name);
      document.getElementById('chatGroupSettingsBody').innerHTML =
        '<div class="mb-3"><label class="form-label">Group name</label><input type="text" id="chatGroupEditName" class="form-control" value="' + ChatModule.escapeHtml(group.name) + '"></div>' +
        '<div class="mb-3"><label class="form-label">Description</label><textarea class="form-control" id="chatGroupEditDesc" rows="2">' + ChatModule.escapeHtml(group.description || '') + '</textarea></div>' +
        '<hr>' +
        '<h6>Members (' + members.length + ')</h6>' +
        '<table class="table table-sm table-hover mb-3">' +
        '<thead><tr><th>Name</th><th>Role</th><th>Action</th></tr></thead>' +
        '<tbody id="chatGroupSettingsMembers">' + membersHtml + '</tbody>' +
        '</table>' +
        '<h6>Add member</h6>' +
        addUserHtml;

      document.getElementById('chatGroupSettingsFooter').innerHTML =
        '<button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>' +
        '<button type="button" class="btn btn-primary" onclick="ChatModule.saveGroupSettings()">Save changes</button>' +
        '<button type="button" class="btn btn-danger ms-2" onclick="ChatModule.deleteGroup(\'' + ChatModule.escapeJs(group.id) + '\', \'' + ChatModule.escapeJs(group.name) + '\')">Delete group</button>';

      // Show modal (reuse instance if exists)
      let modal = bootstrap.Modal.getInstance(modalEl);
      if (!modal) modal = new bootstrap.Modal(modalEl);
      modal.show();

      // Render add-user list
      this.renderGroupAddUserList();
    },

    renderGroupAddUserList: function () {
      const listEl = document.getElementById('chatGroupAddUserList');
      const emptyEl = document.getElementById('chatGroupAddUserEmpty');
      const search = (document.getElementById('chatGroupAddUserSearch')?.value || '').toLowerCase();
      if (!listEl) return;

      const currentMemberIds = new Set();
      const memberRows = document.querySelectorAll('#chatGroupSettingsMembers tr');
      memberRows.forEach(function (row) {
        // user_id is embedded in remove button onclick; skip parsing, just count
      });

      const matches = this.usersCache.filter(function (u) {
        const name = String(u.name || '').toLowerCase();
        const email = String(u.email || '').toLowerCase();
        const id = String(u.id || u.user_id || '').toLowerCase();
        return name.includes(search) || email.includes(search) || id.includes(search);
      });

      // Filter out already-members
      const memberNames = Array.from(document.querySelectorAll('#chatGroupSettingsMembers td:first-child')).map(function (td) { return td.textContent.trim(); });
      const available = matches.filter(function (u) { return !memberNames.includes(u.name || u.user_id); });

      if (available.length === 0) {
        listEl.innerHTML = '';
        if (emptyEl) emptyEl.style.display = 'block';
        return;
      }
      if (emptyEl) emptyEl.style.display = 'none';

      listEl.innerHTML = available.map(function (u) {
        return '<div class="p-2 border-bottom cursor-pointer" onclick="ChatModule.addGroupMemberByName(\'' + ChatModule.escapeJs(u.name || u.user_id) + '\', \'' + ChatModule.escapeJs(u.id || u.user_id) + '\')">' +
          '<div class="d-flex justify-content-between align-items-center">' +
          '<div><strong>' + ChatModule.escapeHtml(u.name || u.user_id) + '</strong><br><small class="text-muted">' + ChatModule.escapeHtml(u.email || '') + '</small></div>' +
          '<span class="badge bg-primary">Add</span>' +
          '</div>' +
          '</div>';
      }).join('');
    },

    addGroupMemberByName: function (name, userId) {
      if (!this.currentGroupId) return;
      RECON_API._request('/chat/groups/' + encodeURIComponent(this.currentGroupId) + '/members', 'POST', { user_ids: [userId] })
        .then(function () {
          Swal.fire('Success', name + ' added to group.', 'success');
          ChatModule.renderGroupAddUserList();
          // Refresh members table
          ChatModule.openGroupSettings(ChatModule.currentGroupId, name);
        })
        .catch(function (err) { Swal.fire('Error', 'Failed to add member: ' + (err && err.message ? err.message : err), 'error'); });
    },

    removeGroupMember: function (userId, userName) {
      if (!this.currentGroupId) return;
      Swal.fire({
        title: 'Remove member?',
        text: 'Remove ' + userName + ' from this group?',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: 'Remove',
        cancelButtonText: 'Cancel'
      }).then(function (result) {
        if (!result.isConfirmed) return;
        RECON_API._request('/chat/groups/' + encodeURIComponent(ChatModule.currentGroupId) + '/members/' + encodeURIComponent(userId), 'DELETE')
          .then(function () {
            Swal.fire('Success', userName + ' removed from group.', 'success');
            ChatModule.openGroupSettings(ChatModule.currentGroupId, userName);
          })
          .catch(function (err) { Swal.fire('Error', 'Failed to remove member: ' + (err && err.message ? err.message : err), 'error'); });
      });
    },

    saveGroupSettings: function () {
      if (!this.currentGroupId) return;
      const nameEl = document.getElementById('chatGroupEditName');
      const descEl = document.getElementById('chatGroupEditDesc');
      const name = (nameEl && nameEl.value.trim()) || '';
      const description = (descEl && descEl.value.trim()) || '';

      if (!name) { Swal.fire('Info', 'Group name is required.', 'info'); return; }

      RECON_API._request('/chat/groups/' + encodeURIComponent(this.currentGroupId), 'PUT', { name: name, description: description })
        .then(function () {
          Swal.fire('Success', 'Group updated.', 'success');
          ChatModule.loadConversations();
          const modal = bootstrap.Modal.getInstance(document.getElementById('chatGroupSettingsModal'));
          if (modal) modal.hide();
        })
        .catch(function (err) { Swal.fire('Error', 'Failed to update group: ' + (err && err.message ? err.message : err), 'error'); });
    },

    // ── Voice / Video recording ──
    toggleVoiceRecording: function () {
      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
        this.stopVoiceRecording();
        return;
      }
      if (this.recordingType === 'video') {
        Swal.fire('Info', 'Stop video recording first.', 'info');
        return;
      }
      this.startRecording('audio');
    },

    toggleVideoRecording: function () {
      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
        this.stopVideoRecording();
        return;
      }
      if (this.recordingType === 'audio') {
        Swal.fire('Info', 'Stop voice recording first.', 'info');
        return;
      }
      this.startRecording('video');
    },

    startRecording: function (type) {
      this.recordingType = type;
      this.recordedChunks = [];
      this.recordedBlob = null;

      const constraints = type === 'audio'
        ? { audio: true }
        : { audio: true, video: true };

      navigator.mediaDevices.getUserMedia(constraints)
        .then(function (stream) {
          ChatModule.mediaStream = stream;
          if (type === 'video') {
            const videoEl = document.getElementById('chatVideoPreview');
            if (videoEl) videoEl.srcObject = stream;
            document.getElementById('chatVideoRecorder').style.display = 'block';
            document.getElementById('chatVoiceRecorder').style.display = 'none';
          } else {
            document.getElementById('chatVoiceRecorder').style.display = 'block';
            document.getElementById('chatVideoRecorder').style.display = 'none';
          }

          const options = type === 'video' ? { mimeType: 'video/webm;codecs=vp9' } : { mimeType: 'audio/webm' };
          ChatModule.mediaRecorder = new MediaRecorder(stream, options);

          ChatModule.mediaRecorder.ondataavailable = function (e) {
            if (e.data.size > 0) ChatModule.recordedChunks.push(e.data);
          };

          ChatModule.mediaRecorder.onstop = function () {
            stream.getTracks().forEach(function (track) { track.stop(); });
            ChatModule.recordedBlob = new Blob(ChatModule.recordedChunks, { type: options.mimeType });
            ChatModule.recordingStartTime = null;
            if (ChatModule.recordingTimer) { clearInterval(ChatModule.recordingTimer); ChatModule.recordingTimer = null; }
          };

          ChatModule.mediaRecorder.start(100);
          ChatModule.recordingStartTime = Date.now();
          ChatModule.recordingTimer = setInterval(function () {
            const elapsed = Math.floor((Date.now() - ChatModule.recordingStartTime) / 1000);
            const m = Math.floor(elapsed / 60).toString().padStart(2, '0');
            const s = (elapsed % 60).toString().padStart(2, '0');
            if (type === 'audio') {
              const el = document.getElementById('chatVoiceTimer');
              if (el) el.textContent = m + ':' + s;
            } else {
              const el = document.getElementById('chatVideoTimer');
              if (el) el.textContent = m + ':' + s;
            }
          }, 1000);

          // Update audio level visual
          if (type === 'audio') {
            ChatModule.audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const analyser = ChatModule.audioContext.createAnalyser();
            const mic = ChatModule.audioContext.createMediaStreamSource(stream);
            mic.connect(analyser);
            const dataArray = new Uint8Array(analyser.fftSize);
            function updateLevel() {
              if (!ChatModule.mediaRecorder || ChatModule.mediaRecorder.state !== 'recording') return;
              analyser.getByteFrequencyData(dataArray);
              const level = dataArray[0] / 255;
              const levelEl = document.getElementById('chatVoiceLevel');
              if (levelEl) levelEl.style.width = (level * 100) + '%';
              requestAnimationFrame(updateLevel);
            }
            updateLevel();
          }
        })
        .catch(function (err) {
          Swal.fire('Error', 'Microphone/camera access denied: ' + (err && err.message ? err.message : err), 'error');
          console.error('Recording error:', err);
        });
    },

    stopVoiceRecording: function () {
      this.stopRecording('audio');
    },

    stopVideoRecording: function () {
      this.stopRecording('video');
    },

    stopRecording: function (type) {
      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
        this.mediaRecorder.stop();
      }
      if (this.recordingTimer) { clearInterval(this.recordingTimer); this.recordingTimer = null; }
      this.recordingType = null;
      if (type === 'audio') {
        document.getElementById('chatVoiceRecorder').style.display = 'block';
      } else {
        document.getElementById('chatVideoRecorder').style.display = 'block';
      }
    },

    playVoicePreview: function () {
      this.playPreview('audio');
    },

    playVideoPreview: function () {
      this.playPreview('video');
    },

    playPreview: function (type) {
      if (!this.recordedBlob) return;
      const url = URL.createObjectURL(this.recordedBlob);
      const el = type === 'audio'
        ? document.getElementById('chatVoiceRecorder')
        : document.getElementById('chatVideoRecorder');
      const mediaEl = document.createElement(type === 'audio' ? 'audio' : 'video');
      mediaEl.src = url;
      mediaEl.controls = true;
      mediaEl.autoplay = true;
      mediaEl.style.marginTop = '10px';
      mediaEl.style.maxWidth = '200px';
      const existing = el.querySelector('audio, video');
      if (existing) existing.remove();
      el.appendChild(mediaEl);
    },

    sendVoiceRecording: function () {
      this.sendRecording('audio');
    },

    sendVideoRecording: function () {
      this.sendRecording('video');
    },

    sendRecording: function (type) {
      if (!this.recordedBlob) { Swal.fire('Info', 'No recording to send.', 'info'); return; }
      if (!this.currentConvId) { Swal.fire('Info', 'No conversation selected.', 'info'); return; }

      const formData = new FormData();
      const ext = type === 'audio' ? 'webm' : 'webm';
      const mime = type === 'audio' ? 'audio/webm' : 'video/webm';
      formData.append('file', this.recordedBlob, 'recording.' + ext);

      RECON_API.uploadChatFile(formData)
        .then(function (res) {
          const fileData = res && res.data;
          if (!fileData) { Swal.fire('Error', 'Upload failed: no data returned', 'error'); return; }

          ChatModule.pendingFile = {
            file_url: fileData.file_url,
            media_type: fileData.content_type,
            content_type: fileData.content_type,
            file_size: fileData.size,
            original_name: fileData.original_name
          };

          // Clear recording state
          ChatModule.recordedBlob = null;
          ChatModule.recordedChunks = [];
          ChatModule.mediaRecorder = null;
          ChatModule.mediaStream = null;
          document.getElementById('chatVoiceRecorder').style.display = 'none';
          document.getElementById('chatVideoRecorder').style.display = 'none';

          // Auto-send
          ChatModule.sendMessage();
        })
        .catch(function (err) { Swal.fire('Error', 'Upload failed: ' + (err && err.message ? err.message : err), 'error'); });
    },

    // ── Leave a conversation (keeps message history visible) ──
    leaveConversation: function (convId, convName) {
      Swal.fire({
        title: 'Leave conversation?',
        text: 'You will leave "' + convName + '" but can still read old messages. You won\'t be able to send new messages.',
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: 'Leave',
        cancelButtonText: 'Cancel',
        confirmButtonColor: '#6c757d'
      }).then(function (result) {
        if (!result.isConfirmed) return;
        RECON_API.leaveConversation(convId)
          .then(function () {
            Swal.fire('Success', 'You left the conversation.', 'success');
            ChatModule.loadConversations();
            // If we were viewing this conversation, go back to selection
            if (ChatModule.currentConvId == convId) {
              ChatModule.currentConvId = null;
              document.getElementById('chatConvTitle').textContent = 'Select a conversation';
              document.getElementById('chatConvStatus').textContent = '';
              document.getElementById('chatMessagesList').innerHTML = '<div class="text-center text-muted mt-4 w-100"><i class="bi bi-chat-dots display-4 mb-2"></i><br><span>Select a conversation to start messaging</span></div>';
              document.getElementById('chatSendBtn').disabled = true;
              document.getElementById('chatInput').disabled = true;
            }
          })
          .catch(function (err) { Swal.fire('Error', 'Failed to leave: ' + (err && err.message ? err.message : err), 'error'); });
      });
    },

    changeMemberRole: function (userId, role) {
      if (!this.currentGroupId) return;
      Swal.fire({
        title: 'Change role?',
        text: 'Set this member to ' + role + '?',
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: 'Yes',
        cancelButtonText: 'Cancel'
      }).then(function (result) {
        if (!result.isConfirmed) return;
        RECON_API._request('/chat/groups/' + encodeURIComponent(ChatModule.currentGroupId) + '/members/' + encodeURIComponent(userId) + '/role', 'PUT', { role: role })
          .then(function () {
            Swal.fire('Success', 'Role updated.', 'success');
            ChatModule.openGroupSettings(ChatModule.currentGroupId, '');
          })
          .catch(function (err) { Swal.fire('Error', 'Failed to update role: ' + (err && err.message ? err.message : err), 'error'); });
      });
    },

    deleteGroup: function (groupId, groupName) {
      Swal.fire({
        title: 'Delete group?',
        text: 'Delete "' + groupName + '" and all its messages? This cannot be undone.',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: 'Delete',
        cancelButtonText: 'Cancel',
        confirmButtonColor: '#dc3545'
      }).then(function (result) {
        if (!result.isConfirmed) return;
        RECON_API._request('/chat/groups/' + encodeURIComponent(groupId), 'DELETE')
          .then(function () {
            Swal.fire('Success', 'Group deleted.', 'success');
            ChatModule.loadConversations();
            const modal = bootstrap.Modal.getInstance(document.getElementById('chatGroupSettingsModal'));
            if (modal) modal.hide();
            // If we were viewing this conversation, go back to selection
            if (ChatModule.currentConvId) {
              ChatModule.currentConvId = null;
              document.getElementById('chatConvTitle').textContent = 'Select a conversation';
              document.getElementById('chatConvStatus').textContent = '';
              document.getElementById('chatMessagesList').innerHTML = '<div class="text-center text-muted mt-4 w-100"><i class="bi bi-chat-dots display-4 mb-2"></i><br><span>Select a conversation to start messaging</span></div>';
              document.getElementById('chatSendBtn').disabled = true;
              document.getElementById('chatInput').disabled = true;
            }
          })
          .catch(function (err) { Swal.fire('Error', 'Failed to delete group: ' + (err && err.message ? err.message : err), 'error'); });
      });
    },

    // ── Group chat ──
    createGroup: function () {
      this.openUserSelectionModal('group');
    },

    togglePin: function (convId, isPinned) {
      RECON_API.pinConversation(convId, isPinned === 1)
        .then(function () {
          ChatModule.loadConversations();
        })
        .catch(function (err) { Swal.fire('Error', 'Pin failed: ' + (err && err.message ? err.message : err), 'error'); console.error('Chat togglePin error:', err); });
    },

    setConvFilter: function (filter) {
      this.convFilter = filter;
      // Update button active states
      ['all', 'direct', 'group'].forEach(function (f) {
        const btn = document.getElementById('chatFilter' + f.charAt(0).toUpperCase() + f.slice(1));
        if (btn) {
          if (f === filter) {
            btn.classList.add('btn-primary');
            btn.classList.remove('btn-outline-primary');
          } else {
            btn.classList.remove('btn-primary');
            btn.classList.add('btn-outline-primary');
          }
        }
      });
      this.loadConversations();
    },

    loadUsers: function () {
      RECON_API.getChatUsers()
        .then(function (res) {
          ChatModule.usersCache = (res && res.data) || [];
        })
        .catch(function (err) { console.error('Chat loadUsers error:', err); });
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
    },

    escapeJs: function (text) {
      if (!text) return '';
      return String(text).replace(/\\/g, '\\\\').replace(/'/g, '\\\'').replace(/\n/g, '\\n').replace(/\r/g, '');
    }
  };

  // Initialize when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { window.ChatModule.init(); });
  } else {
    window.ChatModule.init();
  }
})();