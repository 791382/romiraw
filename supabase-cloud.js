/* ============================================================================
 * RomiRaw • Cliente Cloud (Supabase Auth + Postgres + Storage RAW + Realtime)
 * Funciona de forma híbrida: si no hay proyecto configurado o no has iniciado
 * sesión, la app sigue operando en Modo Local con IndexedDB sin problemas.
 * ============================================================================ */

const CLOUD_CONFIG_KEY = 'romi_raw_supabase_config';
const CLOUD_DEFAULT_BUCKET = 'romiraw-files';

const cloud = {
  client: null,
  session: null,
  user: null,
  profile: null,
  channel: null,
  signedUrlCache: new Map(), // storage_path -> { url, expiresAt }
  realtimeStatus: 'idle',
  syncing: false,
  _syncTimer: null,

  getConfig() {
    const fileCfg = window.ROMIRAW_SUPABASE_CONFIG || {};
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(CLOUD_CONFIG_KEY) || '{}') || {};
    } catch (e) {
      saved = {};
    }
    const url = (saved.url || fileCfg.url || '').trim().replace(/\/+$/, '');
    const anonKey = (saved.anonKey || fileCfg.anonKey || '').trim();
    const bucket = (saved.bucket || fileCfg.bucket || CLOUD_DEFAULT_BUCKET).trim();
    return { url, anonKey, bucket, configured: Boolean(url && anonKey) };
  },

  saveConfig(url, anonKey, bucket = CLOUD_DEFAULT_BUCKET) {
    const cleanUrl = String(url || '').trim().replace(/\/+$/, '');
    const cleanKey = String(anonKey || '').trim();
    if (!cleanUrl || !cleanKey) {
      localStorage.removeItem(CLOUD_CONFIG_KEY);
      this.disconnect();
      return false;
    }
    localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify({
      url: cleanUrl,
      anonKey: cleanKey,
      bucket: bucket || CLOUD_DEFAULT_BUCKET
    }));
    this.initClient();
    return true;
  },

  clearConfig() {
    localStorage.removeItem(CLOUD_CONFIG_KEY);
    this.disconnect();
    this.updateCloudUI();
  },

  isActive() {
    return Boolean(this.client && this.user);
  },

  lastInitError: null,
  _sdkPromise: null,

  loadScriptWithTimeout(src, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      const timer = setTimeout(() => {
        s.remove();
        reject(new Error('Tiempo de espera agotado: ' + src));
      }, timeoutMs);
      s.onload = () => {
        clearTimeout(timer);
        if (window.supabase && typeof window.supabase.createClient === 'function') {
          resolve(true);
        } else {
          reject(new Error('Librería cargada sin createClient: ' + src));
        }
      };
      s.onerror = () => {
        clearTimeout(timer);
        s.remove();
        reject(new Error('No se pudo cargar: ' + src));
      };
      document.head.appendChild(s);
    });
  },

  async ensureSdkLoaded() {
    if (window.supabase && typeof window.supabase.createClient === 'function') return true;
    if (this._sdkPromise) return this._sdkPromise;
    const urls = [
      'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js',
      'https://unpkg.com/@supabase/supabase-js@2/dist/umd/supabase.js',
      'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js'
    ];
    this._sdkPromise = (async () => {
      let lastErr = null;
      for (const u of urls) {
        try {
          await this.loadScriptWithTimeout(u, 8000);
          return true;
        } catch (e) {
          lastErr = e;
          console.warn('Supabase CDN fallback failed:', u, e.message);
        }
      }
      this.lastInitError = lastErr ? lastErr.message : 'No se pudo cargar el SDK de Supabase.';
      this._sdkPromise = null;
      return false;
    })();
    return this._sdkPromise;
  },

  initClient() {
    const cfg = this.getConfig();
    if (!cfg.configured) {
      this.client = null;
      this.lastInitError = 'Primero configura la URL y la clave pública de Supabase.';
      return false;
    }
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      this.client = null;
      this.lastInitError = 'No se pudo cargar la librería de Supabase desde internet.';
      return false;
    }
    try {
      const isFileProto = typeof location !== 'undefined' && location.protocol === 'file:';
      this.client = window.supabase.createClient(cfg.url, cfg.anonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: !isFileProto
        }
      });
      this.lastInitError = null;
      return true;
    } catch (e) {
      console.error('Supabase init error:', e);
      this.lastInitError = 'Error iniciando Supabase: ' + (e.message || String(e));
      this.client = null;
      return false;
    }
  },

  async ensureClient() {
    if (this.client) return this.client;
    const cfg = this.getConfig();
    if (!cfg.configured) {
      throw new Error('Primero configura la URL y la clave pública de Supabase.');
    }
    const sdkOk = await this.ensureSdkLoaded();
    if (!sdkOk) {
      throw new Error('No se pudo conectar con la librería de Supabase. Revisa tu conexión a internet o prueba de nuevo.');
    }
    if (!this.initClient()) {
      throw new Error(this.lastInitError || 'No se pudo inicializar el cliente de Supabase.');
    }
    return this.client;
  },

  disconnect() {
    if (this.channel && this.client) {
      try { this.client.removeChannel(this.channel); } catch (e) {}
    }
    this.channel = null;
    this.client = null;
    this.session = null;
    this.user = null;
    this.profile = null;
    this.realtimeStatus = 'idle';
    this.signedUrlCache.clear();
  },

  async boot() {
    const cfg = this.getConfig();
    if (!cfg.configured) {
      this.updateCloudUI();
      return;
    }
    if (!this.initClient()) {
      await this.ensureSdkLoaded();
      if (!this.initClient()) {
        this.updateCloudUI();
        return;
      }
    }
    try {
      const { data } = await this.client.auth.getSession();
      this.session = data?.session || null;
      this.user = this.session?.user || null;

      this.client.auth.onAuthStateChange(async (event, session) => {
        this.session = session || null;
        this.user = session?.user || null;
        if (this.user && (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED')) {
          if (event === 'SIGNED_IN') {
            await this.loadProfile();
            await this.syncAll();
            this.subscribeRealtime();
          }
        } else if (event === 'SIGNED_OUT') {
          this.profile = null;
          if (this.channel && this.client) {
            try { this.client.removeChannel(this.channel); } catch (e) {}
          }
          this.channel = null;
          this.realtimeStatus = 'idle';
          this.signedUrlCache.clear();
          // Limpiar sesión de pantalla y mostrar bienvenida sin chats de demostración
          state.chats = [];
          state.activeChatId = null;
          renderAll();
        }
        this.updateCloudUI();
      });

      if (this.user) {
        await this.loadProfile();
        await this.syncAll();
        this.subscribeRealtime();
      }
    } catch (e) {
      console.warn('Cloud boot warning:', e);
    }
    this.updateCloudUI();
  },

  async loadProfile() {
    if (!this.isActive()) return;
    const { data } = await this.client
      .from('profiles')
      .select('*')
      .eq('id', this.user.id)
      .maybeSingle();

    if (data) {
      this.profile = data;
      state.profile = {
        ...state.profile,
        name: data.full_name || state.profile.name,
        phone: data.phone || this.user.email || state.profile.phone
      };
    } else {
      const fallbackName = this.user.user_metadata?.full_name || (this.user.email || 'Usuario').split('@')[0];
      await this.client.from('profiles').upsert({
        id: this.user.id,
        email: (this.user.email || '').toLowerCase(),
        full_name: fallbackName
      });
      this.profile = { id: this.user.id, email: this.user.email, full_name: fallbackName };
      state.profile.name = fallbackName;
      state.profile.phone = this.user.email || '';
    }
    renderProfile();
  },

  async signUp(email, password, fullName) {
    await this.ensureClient();
    const { data, error } = await this.client.auth.signUp({
      email: email.trim(),
      password,
      options: { data: { full_name: (fullName || '').trim() || email.split('@')[0] } }
    });
    if (error) throw error;
    return data;
  },

  async signIn(email, password) {
    await this.ensureClient();
    const { data, error } = await this.client.auth.signInWithPassword({
      email: email.trim(),
      password
    });
    if (error) throw error;
    this.session = data.session;
    this.user = data.user;
    await this.loadProfile();
    await this.syncAll();
    this.subscribeRealtime();
    this.updateCloudUI();
    return data;
  },

  async signOut() {
    if (!this.client) return;
    await this.client.auth.signOut();
    this.updateCloudUI();
  },

  scheduleSync() {
    clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(() => {
      if (this.isActive()) this.syncAll(true);
    }, 350);
  },

  subscribeRealtime() {
    if (!this.isActive()) return;
    if (this.channel) {
      try { this.client.removeChannel(this.channel); } catch (e) {}
    }
    this.channel = this.client
      .channel('romiraw-cloud-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chats' }, () => this.scheduleSync())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_members' }, () => this.scheduleSync())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'folders' }, () => this.scheduleSync())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'files' }, () => this.scheduleSync())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, () => this.scheduleSync())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'file_comments' }, () => this.scheduleSync())
      .subscribe((status) => {
        this.realtimeStatus = status;
        this.updateCloudUI();
      });
  },

  safeFilename(name) {
    return String(name || 'archivo').replace(/[^a-zA-Z0-9._-]/g, '_');
  },

  formatClock(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toTimeString().slice(0, 5);
    } catch (e) { return ''; }
  },

  formatDay(iso) {
    if (!iso) return new Date().toISOString().slice(0, 10);
    try {
      return new Date(iso).toISOString().slice(0, 10);
    } catch (e) { return new Date().toISOString().slice(0, 10); }
  },

  async getSignedUrl(storagePath) {
    if (!this.isActive() || !storagePath) return null;
    const cached = this.signedUrlCache.get(storagePath);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.url;
    const bucket = this.getConfig().bucket;
    const { data, error } = await this.client.storage
      .from(bucket)
      .createSignedUrl(storagePath, 3600);
    if (error || !data?.signedUrl) return null;
    this.signedUrlCache.set(storagePath, {
      url: data.signedUrl,
      expiresAt: Date.now() + 3500_000
    });
    return data.signedUrl;
  },

  async ensureFileUrl(file) {
    if (!file) return null;
    if (this.isActive() && file.storagePath) {
      const signed = await this.getSignedUrl(file.storagePath);
      if (signed) {
        file.url = signed;
        return signed;
      }
    }
    return file.url || null;
  },

  async syncAll(quiet = false) {
    if (!this.isActive() || this.syncing) return;
    this.syncing = true;
    this.updateCloudUI();
    try {
      const { data: memberships, error: mErr } = await this.client
        .from('chat_members')
        .select('chat_id, pinned, role')
        .eq('user_id', this.user.id);
      if (mErr) throw mErr;

      const chatIds = (memberships || []).map(m => m.chat_id);
      if (chatIds.length === 0) {
        state.chats = [];
        state.activeChatId = null;
        renderAll();
        this.syncing = false;
        this.updateCloudUI();
        return;
      }

      const [chatsRes, foldersRes, filesRes, msgsRes, commentsRes] = await Promise.all([
        this.client.from('chats').select('*').in('id', chatIds).order('last_message_at', { ascending: false }),
        this.client.from('folders').select('*').in('chat_id', chatIds).order('created_at', { ascending: true }),
        this.client.from('files').select('*').in('chat_id', chatIds).order('created_at', { ascending: false }),
        this.client.from('messages').select('*').in('chat_id', chatIds).order('created_at', { ascending: true }),
        this.client.from('file_comments').select('*').in('chat_id', chatIds).order('created_at', { ascending: true })
      ]);

      if (chatsRes.error) throw chatsRes.error;

      const pinnedMap = {};
      (memberships || []).forEach(m => { pinnedMap[m.chat_id] = Boolean(m.pinned); });

      const foldersByChat = {};
      (foldersRes.data || []).forEach(fd => {
        (foldersByChat[fd.chat_id] = foldersByChat[fd.chat_id] || []).push({
          id: fd.id,
          name: fd.name,
          system: Boolean(fd.is_system)
        });
      });

      const commentsByFile = {};
      (commentsRes.data || []).forEach(cm => {
        (commentsByFile[cm.file_id] = commentsByFile[cm.file_id] || []).push({
          id: cm.id,
          author: cm.author_name || 'Usuario',
          text: cm.text,
          time: this.formatClock(cm.created_at)
        });
      });

      // Generar URLs firmadas para imágenes recientes (y bajo demanda para otros)
      const allFiles = filesRes.data || [];
      const imagePaths = allFiles
        .filter(f => f.file_type === 'image' && f.storage_path)
        .map(f => f.storage_path);
      const signedMap = {};
      if (imagePaths.length > 0) {
        const bucket = this.getConfig().bucket;
        const needSign = imagePaths.filter(p => {
          const c = this.signedUrlCache.get(p);
          if (c && c.expiresAt > Date.now() + 60_000) {
            signedMap[p] = c.url;
            return false;
          }
          return true;
        });
        if (needSign.length > 0) {
          const { data: signedList } = await this.client.storage
            .from(bucket)
            .createSignedUrls(needSign, 3600);
          (signedList || []).forEach(item => {
            if (item && item.path && item.signedUrl) {
              signedMap[item.path] = item.signedUrl;
              this.signedUrlCache.set(item.path, {
                url: item.signedUrl,
                expiresAt: Date.now() + 3500_000
              });
            }
          });
        }
      }

      const filesByChat = {};
      allFiles.forEach(f => {
        const fallbackFolder = (foldersByChat[f.chat_id] && foldersByChat[f.chat_id][0]?.id) || null;
        (filesByChat[f.chat_id] = filesByChat[f.chat_id] || []).push({
          id: f.id,
          name: f.name,
          ext: f.ext || 'FILE',
          type: f.file_type || 'doc',
          mimeType: f.mime_type || 'application/octet-stream',
          sizeBytes: Number(f.size_bytes || 0),
          date: this.formatDay(f.created_at),
          time: this.formatClock(f.created_at),
          folderId: f.folder_id || fallbackFolder,
          storagePath: f.storage_path,
          url: signedMap[f.storage_path] || null,
          hasUnreadComments: Boolean(f.has_unread_comments),
          comments: commentsByFile[f.id] || []
        });
      });

      const msgsByChat = {};
      (msgsRes.data || []).forEach(m => {
        const isOut = m.sender_id === this.user.id;
        (msgsByChat[m.chat_id] = msgsByChat[m.chat_id] || []).push({
          id: m.id,
          sender: isOut ? 'out' : 'in',
          author: isOut ? (state.profile.name || 'Tú') : (m.sender_name || 'Usuario'),
          text: m.text || '',
          time: this.formatClock(m.created_at),
          date: this.formatDay(m.created_at),
          fileId: m.file_id || null,
          replyTo: m.reply_to_id || null,
          reactions: m.reactions || {},
          edited: Boolean(m.edited)
        });
      });

      state.chats = (chatsRes.data || []).map(c => ({
        id: c.id,
        name: c.name,
        initials: c.initials || 'RR',
        color: c.color || 'from-sky-500 to-blue-700',
        pinned: Boolean(pinnedMap[c.id]),
        lastTime: this.formatClock(c.last_message_at),
        createdBy: c.created_by,
        folders: foldersByChat[c.id] || [],
        messages: msgsByChat[c.id] || [],
        files: filesByChat[c.id] || []
      }));

      if (!state.chats.some(c => c.id === state.activeChatId)) {
        state.activeChatId = state.chats[0]?.id || null;
      }

      renderAll();

      // Si el inspector de archivo está abierto, refrescar sus comentarios en vivo
      const detailModal = document.getElementById('fileDetailModal');
      if (detailModal && !detailModal.classList.contains('hidden') && state.activeDetailFileId) {
        const activeChat = getActiveChat();
        const activeFile = activeChat?.files.find(f => f.id === state.activeDetailFileId);
        if (activeFile) renderDetailComments(activeFile);
      }

      if (!quiet) showToast('☁️ Sincronizado con Supabase');
    } catch (e) {
      console.error('Supabase sync error:', e);
      if (!quiet) showToast('Error al sincronizar con la nube');
    } finally {
      this.syncing = false;
      this.updateCloudUI();
      if (this.isActive()) this.listRegisteredUsers().catch(() => {});
    }
  },

  async createChat(name, initials, color, memberEmails = []) {
    const { data: chatId, error } = await this.client.rpc('create_chat_with_member', {
      p_name: name,
      p_initials: initials,
      p_color: color,
      p_member_emails: memberEmails
    });
    if (error) throw error;
    state.activeChatId = chatId;
    await this.syncAll(true);
    return chatId;
  },

  async deleteChat(chatId) {
    const chat = state.chats.find(c => c.id === chatId);
    const paths = (chat?.files || []).map(f => f.storagePath).filter(Boolean);
    if (paths.length > 0) {
      try {
        await this.client.storage.from(this.getConfig().bucket).remove(paths);
      } catch (e) {}
    }
    const { error } = await this.client.from('chats').delete().eq('id', chatId);
    if (error) throw error;
    await this.syncAll(true);
  },

  async togglePin(chatId, pinned) {
    const { error } = await this.client
      .from('chat_members')
      .update({ pinned })
      .eq('chat_id', chatId)
      .eq('user_id', this.user.id);
    if (error) throw error;
    await this.syncAll(true);
  },

  async uploadRawFile(chatId, folderId, fileObj, ext, type) {
    const fileId = crypto.randomUUID ? crypto.randomUUID() : undefined;
    const safeName = this.safeFilename(fileObj.name);
    const folderPrefix = fileId || String(Date.now());
    const storagePath = `${chatId}/${folderPrefix}/${safeName}`;
    const bucket = this.getConfig().bucket;

    const { error: upErr } = await this.client.storage
      .from(bucket)
      .upload(storagePath, fileObj, {
        contentType: fileObj.type || 'application/octet-stream',
        upsert: false
      });
    if (upErr) throw upErr;

    const payload = {
      chat_id: chatId,
      folder_id: folderId || null,
      uploaded_by: this.user.id,
      name: fileObj.name,
      ext: ext || 'FILE',
      file_type: type || 'doc',
      mime_type: fileObj.type || 'application/octet-stream',
      size_bytes: fileObj.size || 0,
      storage_path: storagePath,
      has_unread_comments: false
    };
    if (fileId) payload.id = fileId;

    const { data, error: dbErr } = await this.client
      .from('files')
      .insert(payload)
      .select()
      .single();
    if (dbErr) throw dbErr;
    return data;
  },

  async sendMessage(chatId, { text = '', fileId = null, replyToId = null }) {
    const { error } = await this.client.from('messages').insert({
      chat_id: chatId,
      sender_id: this.user.id,
      sender_name: state.profile.name || this.user.email || 'Usuario',
      text,
      file_id: fileId,
      reply_to_id: replyToId
    });
    if (error) throw error;
  },

  async editMessage(msgId, text) {
    const { error } = await this.client
      .from('messages')
      .update({ text, edited: true })
      .eq('id', msgId);
    if (error) throw error;
  },

  async deleteMessage(msgId) {
    const { error } = await this.client.from('messages').delete().eq('id', msgId);
    if (error) throw error;
  },

  async updateReactions(msgId, reactions) {
    const { error } = await this.client.from('messages').update({ reactions }).eq('id', msgId);
    if (error) throw error;
  },

  async createFolder(chatId, name) {
    const { data, error } = await this.client
      .from('folders')
      .insert({ chat_id: chatId, name, is_system: false })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async renameFolder(folderId, name) {
    const { error } = await this.client.from('folders').update({ name }).eq('id', folderId);
    if (error) throw error;
  },

  async deleteFolder(chatId, folderId, fallbackFolderId) {
    if (fallbackFolderId) {
      await this.client
        .from('files')
        .update({ folder_id: fallbackFolderId })
        .eq('chat_id', chatId)
        .eq('folder_id', folderId);
    }
    const { error } = await this.client.from('folders').delete().eq('id', folderId);
    if (error) throw error;
  },

  async moveFile(fileId, folderId) {
    const { error } = await this.client.from('files').update({ folder_id: folderId }).eq('id', fileId);
    if (error) throw error;
  },

  async addComment(fileId, chatId, text) {
    const { error } = await this.client.from('file_comments').insert({
      file_id: fileId,
      chat_id: chatId,
      author_id: this.user.id,
      author_name: state.profile.name || this.user.email || 'Usuario',
      text
    });
    if (error) throw error;
    await this.client.from('files').update({ has_unread_comments: true }).eq('id', fileId);
  },

  async setFileUnread(fileId, unread) {
    const { error } = await this.client.from('files').update({ has_unread_comments: unread }).eq('id', fileId);
    if (error) throw error;
  },

  async updateProfile(name, phone) {
    if (!this.isActive()) return;
    await this.client.from('profiles').update({
      full_name: name,
      phone,
      updated_at: new Date().toISOString()
    }).eq('id', this.user.id);
  },

  async inviteMember(chatId, email) {
    const { data, error } = await this.client.rpc('add_chat_member_by_email', {
      p_chat_id: chatId,
      p_email: email.trim()
    });
    if (error) throw error;
    return data;
  },

  async listMembers(chatId) {
    const { data, error } = await this.client.rpc('get_chat_members', {
      p_chat_id: chatId
    });
    if (error) throw error;
    return data || [];
  },

  registeredUsers: [],

  normalizePhoneDigits(str) {
    const d = String(str || '').replace(/\D+/g, '');
    return d.length >= 10 ? d.slice(-10) : d;
  },

  async listRegisteredUsers() {
    if (!this.isActive()) return [];
    const { data, error } = await this.client
      .from('profiles')
      .select('id, email, full_name, phone')
      .neq('id', this.user.id)
      .order('full_name', { ascending: true });
    if (error) throw error;
    this.registeredUsers = data || [];
    return this.registeredUsers;
  },

  findProfileForContact(ct) {
    if (!ct || !this.registeredUsers.length) return null;
    const ctEmail = String(ct.email || '').trim().toLowerCase();
    const ctPhoneRaw = String(ct.phone || '').trim().toLowerCase();
    const ctDigits = this.normalizePhoneDigits(ct.phone);

    return this.registeredUsers.find(p => {
      const pEmail = String(p.email || '').trim().toLowerCase();
      if (ctEmail && pEmail && ctEmail === pEmail) return true;
      if (ctPhoneRaw.includes('@') && pEmail && ctPhoneRaw === pEmail) return true;
      const pDigits = this.normalizePhoneDigits(p.phone);
      if (ctDigits.length >= 7 && pDigits.length >= 7 && ctDigits === pDigits) return true;
      return false;
    }) || null;
  },

  async startDirectChat(profile) {
    if (!this.isActive() || !profile || !profile.email) return null;
    const name = profile.full_name || profile.email.split('@')[0];
    // Reutilizar chat si ya existe con este nombre o miembro
    const byName = state.chats.find(c => c.name.toLowerCase() === name.toLowerCase());
    if (byName) {
      state.activeChatId = byName.id;
      return byName.id;
    }
    const words = name.trim().split(/\s+/);
    const initials = ((words[0]?.[0] || '') + (words[1]?.[0] || words[0]?.[1] || '')).toUpperCase() || 'RR';
    const color = CHAT_COLORS[state.chats.length % CHAT_COLORS.length];
    return await this.createChat(name, initials, color, [profile.email]);
  },

  updateCloudUI() {
    const cfg = this.getConfig();
    const active = this.isActive();

    // Pantalla de bienvenida / login (primera vista si no hay sesión iniciada)
    const welcomeEl = document.getElementById('welcomeScreen');
    if (welcomeEl) welcomeEl.classList.toggle('hidden', active);

    // Botón/indicador en barra lateral
    const dot = document.getElementById('cloudStatusDot');
    const lbl = document.getElementById('cloudStatusLabel');
    if (dot && lbl) {
      if (active) {
        const live = this.realtimeStatus === 'SUBSCRIBED';
        dot.className = `w-2 h-2 rounded-full ${live ? 'bg-emerald-500' : 'bg-amber-400 animate-pulse'}`;
        lbl.textContent = this.syncing
          ? 'Sincronizando...'
          : (live ? 'Nube en línea' : 'Conectando...');
      } else if (cfg.configured) {
        dot.className = 'w-2 h-2 rounded-full bg-amber-400';
        lbl.textContent = 'Iniciar sesión';
      } else {
        dot.className = 'w-2 h-2 rounded-full bg-slate-400';
        lbl.textContent = 'Conectar Nube';
      }
    }

    // Botón invitar miembros en cabecera del chat (solo si hay chat activo en nube)
    const membersBtn = document.getElementById('btnChatMembers');
    if (membersBtn) membersBtn.classList.toggle('hidden', !(active && Boolean(state.activeChatId)));

    // Campo de invitación en Nuevo Chat
    const inviteWrap = document.getElementById('newChatInviteWrap');
    if (inviteWrap) inviteWrap.classList.toggle('hidden', !active);

    // Estado en Ajustes
    const settingsStatus = document.getElementById('settingsCloudStatus');
    if (settingsStatus) {
      settingsStatus.textContent = active
        ? `Conectado como ${this.user.email}`
        : (cfg.configured ? 'Proyecto listo • Sin sesión iniciada' : 'Modo local (IndexedDB)');
    }

    // Vistas del modal Cloud
    const cfgView = document.getElementById('cloudConfigView');
    const authView = document.getElementById('cloudAuthView');
    const activeView = document.getElementById('cloudActiveView');
    if (cfgView && authView && activeView) {
      cfgView.classList.toggle('hidden', cfg.configured);
      authView.classList.toggle('hidden', !cfg.configured || active);
      activeView.classList.toggle('hidden', !active);

      if (!cfg.configured) {
        const urlIn = document.getElementById('cloudUrlInput');
        const keyIn = document.getElementById('cloudKeyInput');
        if (urlIn && !urlIn.value) urlIn.value = cfg.url || '';
        if (keyIn && !keyIn.value) keyIn.value = cfg.anonKey || '';
      }
      if (active) {
        const mailEl = document.getElementById('cloudUserEmail');
        const urlEl = document.getElementById('cloudActiveProjectUrl');
        const rtEl = document.getElementById('cloudRealtimeBadge');
        if (mailEl) mailEl.textContent = this.user.email || '';
        if (urlEl) urlEl.textContent = cfg.url;
        if (rtEl) {
          rtEl.textContent = this.realtimeStatus === 'SUBSCRIBED' ? '🟢 Tiempo real activo' : '🟡 Conectando...';
        }
      }
    }
  }
};

window.cloud = cloud;

// Funciones UI globales para modales de Nube y Miembros
function openCloudModal(forceConfig = false) {
  cloud.updateCloudUI();
  if (forceConfig) {
    const cfg = cloud.getConfig();
    document.getElementById('cloudConfigView').classList.remove('hidden');
    document.getElementById('cloudAuthView').classList.add('hidden');
    document.getElementById('cloudActiveView').classList.add('hidden');
    document.getElementById('cloudUrlInput').value = cfg.url || '';
    document.getElementById('cloudKeyInput').value = cfg.anonKey || '';
  }
  document.getElementById('cloudModal').classList.remove('hidden');
}

function closeCloudModal() {
  document.getElementById('cloudModal').classList.add('hidden');
}

async function saveCloudConfigFromUI() {
  const url = document.getElementById('cloudUrlInput').value.trim();
  const key = document.getElementById('cloudKeyInput').value.trim();
  if (!url.startsWith('https://') || !key) {
    showToast('Ingresa una Project URL válida (https://...) y la clave pública');
    return;
  }
  cloud.saveConfig(url, key);
  try {
    await cloud.ensureClient();
    cloud.updateCloudUI();
    showToast('✓ Conectado a Supabase. Ahora inicia sesión o crea tu cuenta.');
  } catch (e) {
    cloud.updateCloudUI();
    showToast(e.message || 'No se pudo conectar a Supabase');
  }
}

async function handleCloudSignIn() {
  const email = document.getElementById('cloudAuthEmail').value.trim();
  const password = document.getElementById('cloudAuthPassword').value;
  const errEl = document.getElementById('cloudAuthError');
  errEl.classList.add('hidden');
  if (!email || !password) {
    errEl.textContent = 'Completa correo y contraseña.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    await cloud.signIn(email, password);
    closeCloudModal();
    showToast('☁️ Sesión iniciada');
  } catch (e) {
    errEl.textContent = e.message || 'No se pudo iniciar sesión.';
    errEl.classList.remove('hidden');
  }
}

async function handleCloudSignUp() {
  const name = document.getElementById('cloudAuthName').value.trim();
  const email = document.getElementById('cloudAuthEmail').value.trim();
  const password = document.getElementById('cloudAuthPassword').value;
  const errEl = document.getElementById('cloudAuthError');
  errEl.classList.add('hidden');
  if (!email || password.length < 6) {
    errEl.textContent = 'Usa un correo válido y contraseña de mínimo 6 caracteres.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const res = await cloud.signUp(email, password, name);
    if (res?.session) {
      await cloud.loadProfile();
      await cloud.syncAll();
      cloud.subscribeRealtime();
      closeCloudModal();
      showToast('🎉 Cuenta creada y conectada');
    } else {
      errEl.className = 'text-xs text-emerald-500';
      errEl.textContent = 'Cuenta creada. Revisa tu correo para confirmarla y luego pulsa "Iniciar sesión".';
      errEl.classList.remove('hidden');
    }
  } catch (e) {
    errEl.className = 'text-xs text-red-500';
    errEl.textContent = e.message || 'No se pudo crear la cuenta.';
    errEl.classList.remove('hidden');
  }
}

async function handleCloudSignOut() {
  await cloud.signOut();
  closeCloudModal();
  showToast('Sesión cerrada');
}

async function openMembersModal() {
  if (!cloud.isActive() || !state.activeChatId) return;
  document.getElementById('membersInviteEmail').value = '';
  document.getElementById('membersModal').classList.remove('hidden');
  await refreshMembersList();
}

function closeMembersModal() {
  document.getElementById('membersModal').classList.add('hidden');
}

async function refreshMembersList() {
  const listEl = document.getElementById('membersListContainer');
  listEl.innerHTML = '<p class="text-xs text-slate-400 text-center py-4">Cargando miembros...</p>';
  try {
    const members = await cloud.listMembers(state.activeChatId);
    if (!members.length) {
      listEl.innerHTML = '<p class="text-xs text-slate-400 text-center py-4">Sin miembros.</p>';
      return;
    }
    listEl.innerHTML = members.map(m => `
      <div class="p-2.5 rounded-xl bg-slate-50 dark:bg-tg-panel border border-slate-200/70 dark:border-tg-border flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-xs font-semibold truncate">${escapeHtml(m.full_name || m.email)}</p>
          <p class="text-[11px] text-slate-500 dark:text-tg-muted truncate">${escapeHtml(m.email)}</p>
        </div>
        <span class="text-[10px] px-2 py-0.5 rounded-full ${m.role === 'owner' ? 'accent-soft-bg border' : 'bg-slate-200 dark:bg-tg-bg text-slate-500'} font-semibold shrink-0">
          ${m.role === 'owner' ? 'Admin' : 'Miembro'}
        </span>
      </div>
    `).join('');
  } catch (e) {
    listEl.innerHTML = '<p class="text-xs text-red-400 text-center py-4">Error cargando miembros.</p>';
  }
}

async function handleInviteMember() {
  const email = document.getElementById('membersInviteEmail').value.trim();
  if (!email) return;
  try {
    const res = await cloud.inviteMember(state.activeChatId, email);
    if (res && res.ok) {
      document.getElementById('membersInviteEmail').value = '';
      showToast(`✓ ${res.full_name || res.email} añadido al chat`);
      await refreshMembersList();
    } else {
      showToast((res && res.error) || 'No se pudo invitar a ese correo');
    }
  } catch (e) {
    showToast(e.message || 'Error al invitar');
  }
}

// Controladores de la pantalla de Bienvenida e Inicio de Sesión
let _welcomeAuthMode = 'signin';

function switchWelcomeTab(mode) {
  _welcomeAuthMode = mode === 'signup' ? 'signup' : 'signin';
  const tabIn = document.getElementById('welcomeTabSignIn');
  const tabUp = document.getElementById('welcomeTabSignUp');
  const nameWrap = document.getElementById('welcomeNameWrap');
  const submitBtn = document.getElementById('welcomeSubmitBtn');
  const pwdInput = document.getElementById('welcomePasswordInput');
  const msgEl = document.getElementById('welcomeAuthMsg');

  const activeCls = 'py-2 rounded-xl text-xs font-semibold accent-bg shadow-sm transition';
  const idleCls = 'py-2 rounded-xl text-xs font-semibold text-slate-600 dark:text-tg-muted transition';

  if (tabIn) tabIn.className = _welcomeAuthMode === 'signin' ? activeCls : idleCls;
  if (tabUp) tabUp.className = _welcomeAuthMode === 'signup' ? activeCls : idleCls;
  if (nameWrap) nameWrap.classList.toggle('hidden', _welcomeAuthMode !== 'signup');
  if (submitBtn) submitBtn.textContent = _welcomeAuthMode === 'signup' ? 'Crear cuenta' : 'Iniciar sesión';
  if (pwdInput) pwdInput.autocomplete = _welcomeAuthMode === 'signup' ? 'new-password' : 'current-password';
  if (msgEl) msgEl.classList.add('hidden');
}

async function submitWelcomeAuth() {
  const email = (document.getElementById('welcomeEmailInput')?.value || '').trim();
  const password = document.getElementById('welcomePasswordInput')?.value || '';
  const name = (document.getElementById('welcomeNameInput')?.value || '').trim();
  const msgEl = document.getElementById('welcomeAuthMsg');
  const btn = document.getElementById('welcomeSubmitBtn');

  const showMsg = (text, isError = true) => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.className = `text-xs leading-snug ${isError ? 'text-red-500' : 'text-emerald-500'}`;
    msgEl.classList.remove('hidden');
  };

  if (msgEl) msgEl.classList.add('hidden');

  if (!cloud.getConfig().configured) {
    showMsg('Primero configura el servidor Supabase pulsando "Servidor".');
    openCloudModal(true);
    return;
  }

  if (!email) {
    showMsg('Escribe tu correo electrónico.');
    return;
  }
  if (password.length < 6) {
    showMsg('La contraseña debe tener al menos 6 caracteres.');
    return;
  }

  const prevLabel = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = _welcomeAuthMode === 'signup' ? 'Creando cuenta...' : 'Ingresando...';
  }

  try {
    if (_welcomeAuthMode === 'signup') {
      const res = await cloud.signUp(email, password, name);
      if (res?.session) {
        cloud.session = res.session;
        cloud.user = res.user;
        await cloud.loadProfile();
        await cloud.syncAll(true);
        cloud.subscribeRealtime();
        cloud.updateCloudUI();
        showToast('🎉 ¡Bienvenido a RomiRaw!');
      } else {
        showMsg('Cuenta creada. Si se solicita confirmación, revisa tu correo y luego inicia sesión.', false);
        switchWelcomeTab('signin');
      }
    } else {
      await cloud.signIn(email, password);
      showToast('☁️ ¡Bienvenido de nuevo!');
    }
  } catch (e) {
    showMsg(e.message || 'No se pudo completar el acceso.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevLabel || (_welcomeAuthMode === 'signup' ? 'Crear cuenta' : 'Iniciar sesión');
    }
  }
}

// Callbacks desde Android (READ_CONTACTS) con toda la agenda real en UTF-8 Base64
window.__onNativeContactsLoaded = function(base64Json) {
  try {
    const bin = atob(base64Json);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const jsonText = new TextDecoder('utf-8').decode(bytes);
    const list = JSON.parse(jsonText);
    if (Array.isArray(list)) {
      // Reemplazar contactos demo viejos por la agenda real del teléfono
      const manual = (state.contacts || []).filter(c => String(c.id || '').startsWith('ct-manual-'));
      state.contactsPermission = true;
      const seen = new Set();
      const merged = [];
      for (const ct of [...list, ...manual]) {
        const key = `${(ct.name || '').toLowerCase()}|${ct.phone || ''}|${ct.email || ''}`;
        if (!ct.name || seen.has(key)) continue;
        seen.add(key);
        merged.push({
          id: ct.id || ('ct-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)),
          name: ct.name,
          phone: ct.phone || '',
          email: ct.email || ''
        });
      }
      state.contacts = merged;
      saveState();
      if (typeof renderContactsView === 'function') renderContactsView();
      if (typeof updateSettingsUI === 'function') updateSettingsUI();
      if (typeof renderChatList === 'function') renderChatList();
      showToast(`✓ ${list.length} contactos sincronizados`);
    }
  } catch (e) {
    console.error('Error decoding native contacts:', e);
    showToast('Error al procesar la agenda del dispositivo');
  }
};

window.__onNativeContactsDenied = function(reason) {
  showToast(reason || 'Activa el permiso de Contactos en Ajustes del teléfono');
};

function inviteToRomiRaw(name = '') {
  const greeting = name ? `¡Hola ${name}! ` : '¡Hola! ';
  const text = `${greeting}Descarga RomiRaw para enviarnos fotos y archivos en calidad original (sin compresión): https://791382.github.io/romiraw/`;
  if (window.RomiRawNative && typeof window.RomiRawNative.shareText === 'function') {
    window.RomiRawNative.shareText(text);
    return;
  }
  if (navigator.share) {
    navigator.share({ title: 'RomiRaw', text, url: 'https://791382.github.io/romiraw/' }).catch(() => {});
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => showToast('Enlace de invitación copiado')).catch(() => showToast(text));
  } else {
    showToast(text);
  }
}


