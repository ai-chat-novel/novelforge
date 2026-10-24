/* =============================================
   NovelForge — Main App Logic (v6 - IndexedDB + Collapsible)
   ============================================= */

class NovelApp {
    constructor() {
        this.meta = null;           // settings, world, summary, profiles (small data)
        this.sections = [];         // loaded section objects (header info only until expanded)
        this.sectionTexts = {};     // cache: index -> full text (loaded on demand)
        this.expandedSections = new Set(); // which sections are expanded
        this.generating = false;
        this.db = null;
        this._saveMetaTimer = null;

        this.boot();
    }

    /* ================================================================
       INDEXEDDB LAYER
       ================================================================ */

    openDB() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open('NovelForgeDB', 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('meta')) {
                    db.createObjectStore('meta');
                }
                if (!db.objectStoreNames.contains('sections')) {
                    db.createObjectStore('sections', { keyPath: 'idx' });
                }
            };
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror = (e) => reject(e.target.error);
        });
    }

    idbGet(storeName, key) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    idbPut(storeName, value, key) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const req = key !== undefined ? store.put(value, key) : store.put(value);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    idbDelete(storeName, key) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction(storeName, 'readwrite');
            const req = tx.objectStore(storeName).delete(key);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    idbGetAll(storeName) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    idbClear(storeName) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction(storeName, 'readwrite');
            const req = tx.objectStore(storeName).clear();
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    /* Batch write all sections (used for import) */
    idbPutAllSections(sectionArray) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction('sections', 'readwrite');
            const store = tx.objectStore('sections');
            sectionArray.forEach((s, i) => {
                store.put({ idx: i, text: s.text, direction: s.direction || null, timestamp: s.timestamp || Date.now() });
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    /* ================================================================
       BOOT / MIGRATION
       ================================================================ */

    async boot() {
        try {
            this.db = await this.openDB();
            await this.migrateFromLocalStorage();
            this.meta = await this.loadMeta();
            this.sections = await this.loadSectionHeaders();

            // Auto-expand last 3 sections
            const total = this.sections.length;
            for (let i = Math.max(0, total - 3); i < total; i++) {
                this.expandedSections.add(i);
            }

            this.init();
        } catch (err) {
            console.error('Boot failed:', err);
            // Fallback: try loading from localStorage directly
            this.meta = this.defaults();
            this.sections = [];
            this.init();
        }
    }

    async migrateFromLocalStorage() {
        try {
            const raw = localStorage.getItem('novelforge');
            if (!raw) return;

            const parsed = JSON.parse(raw);
            if (!parsed) return;

            // Check if we already migrated (meta exists in IDB)
            const existingMeta = await this.idbGet('meta', 'main');
            if (existingMeta) {
                // Already migrated, clean up localStorage
                localStorage.removeItem('novelforge');
                return;
            }

            // Extract sections
            const sections = parsed.novelSections || [];
            delete parsed.novelSections;

            // Save meta (everything except sections)
            const meta = { ...this.defaults() };
            // Copy over all non-section fields
            for (const key of Object.keys(parsed)) {
                if (key !== 'novelSections') {
                    meta[key] = parsed[key];
                }
            }
            delete meta.novelSections; // meta should never have sections
            await this.idbPut('meta', meta, 'main');

            // Save each section individually
            if (sections.length > 0) {
                await this.idbPutAllSections(sections);
            }

            // Remove from localStorage to free space
            localStorage.removeItem('novelforge');
            console.log(`Migrated ${sections.length} sections from localStorage to IndexedDB`);
        } catch (err) {
            console.warn('Migration from localStorage failed:', err);
        }
    }

    /* ================================================================
       DEFAULTS / LOAD / SAVE
       ================================================================ */

    defaults() {
        return {
            apiProfiles: [
                { id: 'or-free', name: 'OpenRouter Free', provider: 'openrouter', apiKey: '', model: 'deepseek/deepseek-v4-flash:free', baseUrl: '', proxyUrl: '' },
            ],
            activeWriteProfile: 'or-free',
            activeSummaryProfile: 'or-free',
            jbPrompt: '',
            maxTokens: 8192,
            temperature: 0.8,
            characters: '',
            worldSetting: '',
            writingStyle: '',
            rollingSummary: '',
            skillCard: '',
            contextInjections: [
                {
                    id: 'ci_novelist',
                    name: 'Novelist Preamble',
                    content: 'You are a creative novelist. Stay consistent with ALL world details provided.',
                    enabled: false
                },
                {
                    id: 'ci_antirepeat',
                    name: 'Anti-Repetition Rules',
                    content: 'CRITICAL WRITING RULES:\n- NEVER repeat dialogue, phrases, or scenes from previous sections.\n- Each section MUST introduce NEW events, NEW conversations, NEW character dynamics.\n- Advance the plot forward. Show new interactions, new incidents.\n- Vary sentence structure, dialogue, and descriptions. No templates.\n- NEVER add "Notes for Continuity" or meta-commentary. You are writing the novel, not commenting on it.\n- NEVER say "Let me know if you\'d like to adjust" — just write the story.',
                    enabled: false
                },
            ],
        };
    }

    async loadMeta() {
        const saved = await this.idbGet('meta', 'main');
        if (!saved) return this.defaults();
        const merged = { ...this.defaults(), ...saved };
        // Migration: ensure profiles exist
        if (!merged.apiProfiles || merged.apiProfiles.length === 0) {
            merged.apiProfiles = this.defaults().apiProfiles;
        }
        return merged;
    }

    async loadSectionHeaders() {
        const all = await this.idbGetAll('sections');
        // Sort by index
        all.sort((a, b) => a.idx - b.idx);
        // Build lightweight headers (text not kept in memory for collapsed sections)
        return all.map(s => ({
            idx: s.idx,
            direction: s.direction,
            timestamp: s.timestamp,
            wordCount: s.text ? s.text.split(/\s+/).length : 0,
            textPreview: s.text ? s.text.substring(0, 150).replace(/\n/g, ' ') + '...' : '',
        }));
    }

    /* Save only meta (debounced) */
    saveMeta() {
        clearTimeout(this._saveMetaTimer);
        this._saveMetaTimer = setTimeout(async () => {
            try {
                await this.idbPut('meta', { ...this.meta }, 'main');
            } catch (err) {
                console.error('saveMeta failed:', err);
                this.toast('⚠️ Save failed! Storage error.');
            }
        }, 300);
    }

    /* Save meta immediately (for critical operations) */
    async saveMetaSync() {
        try {
            await this.idbPut('meta', { ...this.meta }, 'main');
        } catch (err) {
            console.error('saveMetaSync failed:', err);
            this.toast('⚠️ Save failed!');
        }
    }

    /* Save a single section */
    async saveSection(index, text, direction, timestamp) {
        try {
            await this.idbPut('sections', {
                idx: index,
                text: text,
                direction: direction || null,
                timestamp: timestamp || Date.now(),
            });
            // Update local header cache
            if (index < this.sections.length) {
                this.sections[index].wordCount = text.split(/\s+/).length;
                this.sections[index].textPreview = text.substring(0, 150).replace(/\n/g, ' ') + '...';
                this.sections[index].direction = direction || null;
                this.sections[index].timestamp = timestamp || this.sections[index].timestamp;
            }
            // Update text cache
            this.sectionTexts[index] = text;
        } catch (err) {
            console.error('saveSection failed:', err);
            this.toast('⚠️ Section save failed!');
        }
    }

    /* Load full text for a single section */
    async loadSectionText(index) {
        if (this.sectionTexts[index] !== undefined) return this.sectionTexts[index];
        try {
            const s = await this.idbGet('sections', index);
            const text = s ? s.text : '';
            this.sectionTexts[index] = text;
            return text;
        } catch (err) {
            console.error('loadSectionText failed:', err);
            return '';
        }
    }

    /* ---------- PROFILE HELPERS ---------- */
    getProfile(id) {
        return this.meta.apiProfiles.find(p => p.id === id);
    }

    getWriteProfile() {
        return this.getProfile(this.meta.activeWriteProfile) || this.meta.apiProfiles[0];
    }

    getSummaryProfile() {
        return this.getProfile(this.meta.activeSummaryProfile) || this.meta.apiProfiles[0];
    }

    /* ================================================================
       INIT
       ================================================================ */

    init() {
        this.renderProfileDropdowns();
        this.renderProfileCards();

        // Global settings
        document.getElementById('jbPrompt').value = this.meta.jbPrompt;
        document.getElementById('maxTokens').value = this.meta.maxTokens;
        document.getElementById('temperature').value = this.meta.temperature;
        document.getElementById('tempValue').textContent = this.meta.temperature;

        // World
        document.getElementById('worldCharacters').value = this.meta.characters;
        document.getElementById('worldSetting').value = this.meta.worldSetting;
        document.getElementById('worldStyle').value = this.meta.writingStyle;
        document.getElementById('rollingSummary').value = this.meta.rollingSummary;
        document.getElementById('skillCard').value = this.meta.skillCard;

        this.renderNovel();
        this.updateStats();
        this.renderInjections();

        // Listeners
        document.getElementById('temperature').addEventListener('input', (e) => {
            document.getElementById('tempValue').textContent = e.target.value;
        });
    }

    /* ================================================================
       PROFILE UI
       ================================================================ */

    renderProfileDropdowns() {
        const writeSelect = document.getElementById('writeProfile');
        const summarySelect = document.getElementById('summaryProfile');
        const opts = this.meta.apiProfiles.map(p => {
            const icon = p.provider === 'openrouter' ? '⚡' : p.provider === 'nvidia' ? '🟢' : '🔗';
            return `<option value="${p.id}">${icon} ${p.name} (${p.model})</option>`;
        }).join('');
        writeSelect.innerHTML = opts;
        summarySelect.innerHTML = opts;
        writeSelect.value = this.meta.activeWriteProfile;
        summarySelect.value = this.meta.activeSummaryProfile;
    }

    renderProfileCards() {
        const container = document.getElementById('profileCards');
        if (this.meta.apiProfiles.length === 0) {
            container.innerHTML = '<p class="field-hint" style="text-align:center;padding:1rem">No profiles yet. Add one!</p>';
            return;
        }
        container.innerHTML = this.meta.apiProfiles.map(p => {
            const icon = p.provider === 'openrouter' ? '⚡' : p.provider === 'nvidia' ? '🟢' : '🔗';
            const isWrite = p.id === this.meta.activeWriteProfile;
            const isSummary = p.id === this.meta.activeSummaryProfile;
            const badges = [];
            if (isWrite) badges.push('<span class="badge badge-write">✍️ Write</span>');
            if (isSummary) badges.push('<span class="badge badge-summary">📋 Summary</span>');
            const keyPreview = p.apiKey ? '••••' + p.apiKey.slice(-4) : '⚠️ No key';
            return `
                <div class="profile-card">
                    <div class="pc-header">
                        <span class="pc-icon">${icon}</span>
                        <span class="pc-name">${p.name}</span>
                        ${badges.join('')}
                    </div>
                    <div class="pc-details">
                        <span class="pc-model">${p.model}</span>
                        <span class="pc-key">${keyPreview}</span>
                    </div>
                    <div class="pc-actions">
                        <button class="btn btn-ghost btn-sm" onclick="app.editProfile('${p.id}')">✏️ Edit</button>
                        <button class="btn btn-ghost btn-sm" onclick="app.deleteProfile('${p.id}')" ${this.meta.apiProfiles.length <= 1 ? 'disabled' : ''}>🗑️</button>
                    </div>
                </div>`;
        }).join('');
    }

    showProfileEditor(profileId) {
        const editor = document.getElementById('profileEditor');
        editor.classList.remove('hidden');
        if (profileId) {
            const p = this.getProfile(profileId);
            document.getElementById('profileEditorTitle').textContent = 'Edit Profile';
            document.getElementById('peId').value = p.id;
            document.getElementById('peName').value = p.name;
            document.getElementById('peProvider').value = p.provider;
            document.getElementById('peKey').value = p.apiKey;
            document.getElementById('peBaseUrl').value = p.baseUrl || '';
            document.getElementById('peProxy').value = p.proxyUrl || '';
            document.getElementById('peModel').value = p.model;
        } else {
            document.getElementById('profileEditorTitle').textContent = 'New Profile';
            document.getElementById('peId').value = '';
            document.getElementById('peName').value = '';
            document.getElementById('peProvider').value = 'openrouter';
            document.getElementById('peKey').value = '';
            document.getElementById('peBaseUrl').value = '';
            document.getElementById('peProxy').value = '';
            document.getElementById('peModel').value = '';
        }
        this.onProfileProviderChange();
    }

    hideProfileEditor() {
        document.getElementById('profileEditor').classList.add('hidden');
    }

    editProfile(id) {
        this.showProfileEditor(id);
    }

    deleteProfile(id) {
        if (this.meta.apiProfiles.length <= 1) return;
        this.meta.apiProfiles = this.meta.apiProfiles.filter(p => p.id !== id);
        if (this.meta.activeWriteProfile === id) this.meta.activeWriteProfile = this.meta.apiProfiles[0].id;
        if (this.meta.activeSummaryProfile === id) this.meta.activeSummaryProfile = this.meta.apiProfiles[0].id;
        this.saveMeta();
        this.renderProfileCards();
        this.renderProfileDropdowns();
        this.toast('Profile deleted');
    }

    onProfileProviderChange() {
        const provider = document.getElementById('peProvider').value;
        const needsProxy = provider !== 'openrouter';
        const needsBaseUrl = provider === 'custom';
        document.getElementById('peBaseUrlGroup').classList.toggle('hidden', !needsBaseUrl);
        document.getElementById('peProxyGroup').classList.toggle('hidden', !needsProxy);
    }

    saveProfile() {
        const name = document.getElementById('peName').value.trim();
        const provider = document.getElementById('peProvider').value;
        const apiKey = document.getElementById('peKey').value.trim();
        const model = document.getElementById('peModel').value.trim();
        const baseUrl = document.getElementById('peBaseUrl').value.trim();
        const proxyUrl = document.getElementById('peProxy').value.trim();

        if (!name || !model) {
            this.toast('Name and Model are required!');
            return;
        }

        const existingId = document.getElementById('peId').value;
        if (existingId) {
            const p = this.getProfile(existingId);
            if (p) {
                p.name = name; p.provider = provider; p.apiKey = apiKey;
                p.model = model; p.baseUrl = baseUrl; p.proxyUrl = proxyUrl;
            }
        } else {
            const id = 'p_' + Date.now();
            this.meta.apiProfiles.push({ id, name, provider, apiKey, model, baseUrl, proxyUrl });
        }

        this.saveMeta();
        this.hideProfileEditor();
        this.renderProfileCards();
        this.renderProfileDropdowns();
        this.toast('Profile saved ✓');
    }

    /* ================================================================
       TABS
       ================================================================ */

    switchTab(tabId) {
        document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
        document.querySelector(`[data-tab="${tabId}"]`).classList.add('active');
        document.getElementById(`tab-${tabId}`).classList.add('active');
    }

    /* ================================================================
       SAVE HANDLERS
       ================================================================ */

    saveGlobalSettings() {
        this.meta.jbPrompt = document.getElementById('jbPrompt').value;
        this.meta.maxTokens = parseInt(document.getElementById('maxTokens').value) || 8192;
        this.meta.temperature = parseFloat(document.getElementById('temperature').value) || 0.8;
        this.saveMeta();
        this.toast('Global settings saved ✓');
    }

    saveWorld() {
        this.meta.characters = document.getElementById('worldCharacters').value;
        this.meta.worldSetting = document.getElementById('worldSetting').value;
        this.meta.writingStyle = document.getElementById('worldStyle').value;
        this.saveMeta();
        this.toast('World saved ✓');
    }

    saveSummary() {
        this.meta.rollingSummary = document.getElementById('rollingSummary').value;
        this.saveMeta();
        this.toast('Summary saved ✓');
    }

    toggleSkillCard() {
        const panel = document.getElementById('skillCardPanel');
        const arrow = document.getElementById('skillCardArrow');
        panel.classList.toggle('hidden');
        arrow.textContent = panel.classList.contains('hidden') ? '▼' : '▲';
    }

    saveSkillCard() {
        this.meta.skillCard = document.getElementById('skillCard').value;
        this.saveMeta();
        this.toast('Skill Card saved ✓');
    }

    /* ================================================================
       CONTEXT INJECTIONS — User-controlled system prompts
       ================================================================ */

    renderInjections() {
        const container = document.getElementById('injectionsContainer');
        if (!container) return;
        const injections = this.meta.contextInjections || [];

        if (injections.length === 0) {
            container.innerHTML = '<p class="field-hint" style="text-align:center;padding:0.75rem">No injections yet. Add one to include custom system messages in your prompts.</p>';
            return;
        }

        container.innerHTML = injections.map(ci => {
            const preview = ci.content.length > 80 ? ci.content.substring(0, 80) + '…' : ci.content;
            return `
                <div class="injection-card ${ci.enabled ? 'injection-enabled' : 'injection-disabled'}">
                    <div class="injection-header">
                        <label class="injection-toggle">
                            <input type="checkbox" ${ci.enabled ? 'checked' : ''}
                                onchange="app.toggleInjection('${ci.id}', this.checked)">
                            <span class="injection-name">${ci.name}</span>
                        </label>
                        <div class="injection-actions">
                            <button class="btn btn-ghost btn-sm" onclick="app.editInjection('${ci.id}')">✏️</button>
                            <button class="btn btn-ghost btn-sm" onclick="app.deleteInjection('${ci.id}')">🗑️</button>
                        </div>
                    </div>
                    <div class="injection-preview">${preview}</div>
                </div>`;
        }).join('');
    }

    toggleInjection(id, enabled) {
        const ci = (this.meta.contextInjections || []).find(c => c.id === id);
        if (ci) {
            ci.enabled = enabled;
            this.saveMeta();
            this.renderInjections();
        }
    }

    showInjectionEditor(id) {
        const editor = document.getElementById('injectionEditor');
        editor.classList.remove('hidden');
        if (id) {
            const ci = (this.meta.contextInjections || []).find(c => c.id === id);
            if (!ci) return;
            document.getElementById('ieTitle').textContent = 'Edit Injection';
            document.getElementById('ieId').value = ci.id;
            document.getElementById('ieName').value = ci.name;
            document.getElementById('ieContent').value = ci.content;
        } else {
            document.getElementById('ieTitle').textContent = 'New Injection';
            document.getElementById('ieId').value = '';
            document.getElementById('ieName').value = '';
            document.getElementById('ieContent').value = '';
        }
    }

    hideInjectionEditor() {
        document.getElementById('injectionEditor').classList.add('hidden');
    }

    editInjection(id) {
        this.showInjectionEditor(id);
    }

    saveInjection() {
        const name = document.getElementById('ieName').value.trim();
        const content = document.getElementById('ieContent').value.trim();
        if (!name || !content) {
            this.toast('Name and content are required!');
            return;
        }

        if (!this.meta.contextInjections) this.meta.contextInjections = [];

        const existingId = document.getElementById('ieId').value;
        if (existingId) {
            const ci = this.meta.contextInjections.find(c => c.id === existingId);
            if (ci) {
                ci.name = name;
                ci.content = content;
            }
        } else {
            this.meta.contextInjections.push({
                id: 'ci_' + Date.now(),
                name: name,
                content: content,
                enabled: true,
            });
        }

        this.saveMeta();
        this.hideInjectionEditor();
        this.renderInjections();
        this.toast('Injection saved ✓');
    }

    deleteInjection(id) {
        this.meta.contextInjections = (this.meta.contextInjections || []).filter(c => c.id !== id);
        this.saveMeta();
        this.renderInjections();
        this.toast('Injection deleted');
    }

    /* ================================================================
       COPY PROMPT TO CLIPBOARD
       ================================================================ */

    async copyPromptToClipboard(mode) {
        const sceneInput = document.getElementById('sceneInput').value.trim();
        let userMsg;

        if (mode === 'scene' && sceneInput) {
            userMsg = `Continue the novel. Here is the scene direction: ${sceneInput}\n\nWrite the next section following this direction. Stay in character and maintain the established writing style. DO NOT repeat any previous scenes or dialogue.`;
        } else if (this.sections.length === 0) {
            userMsg = sceneInput
                ? `Begin the novel with this scene: ${sceneInput}\n\nWrite the opening section.`
                : 'Begin the novel. Write the opening section — Day 1.';
        } else {
            const sectionCount = this.sections.length;
            userMsg = sceneInput
                ? `Continue the novel. Direction: ${sceneInput}\n\nDo NOT repeat any previous scenes. Introduce new events and conversations.`
                : `Continue the novel from where we left off. This is section ${sectionCount + 1}.\n\nIMPORTANT: Write a COMPLETELY NEW scene that has NOT appeared before. Advance the plot.`;
        }

        const messages = await this.buildMessages(userMsg);

        const formatted = messages.map(m => {
            const label = m.role === 'system' ? '【SYSTEM】' : m.role === 'assistant' ? '【ASSISTANT】' : '【USER】';
            return `${label}\n${m.content}`;
        }).join('\n\n════════════════════════════════\n\n');

        navigator.clipboard.writeText(formatted).then(() => {
            this.toast('📋 Full prompt copied! Paste into DeepSeek/Qwen chat.');
        }).catch(() => {
            const ta = document.createElement('textarea');
            ta.value = formatted;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            this.toast('📋 Prompt copied!');
        });
    }

    /* ================================================================
       PASTE SECTION MANUALLY
       ================================================================ */

    togglePasteSection() {
        document.getElementById('pasteSectionPanel').classList.toggle('hidden');
    }

    async addPastedSection() {
        const text = document.getElementById('pasteInput').value.trim();
        if (!text) {
            this.toast('Paste some text first!');
            return;
        }

        const sceneDir = document.getElementById('sceneInput').value.trim();
        const newIndex = this.sections.length;
        const timestamp = Date.now();

        // Save to IndexedDB
        await this.saveSection(newIndex, text, sceneDir || '(manually pasted)', timestamp);

        // Update local headers
        this.sections.push({
            idx: newIndex,
            direction: sceneDir || '(manually pasted)',
            timestamp: timestamp,
            wordCount: text.split(/\s+/).length,
            textPreview: text.substring(0, 150).replace(/\n/g, ' ') + '...',
        });

        // Auto-expand the new section
        this.expandedSections.add(newIndex);

        document.getElementById('pasteInput').value = '';
        document.getElementById('sceneInput').value = '';
        this.togglePasteSection();
        this.renderNovel();
        this.updateStats();
        this.toast('Section added ✓');

        // Auto-summarize
        const summaryProfile = this.getSummaryProfile();
        if (summaryProfile && summaryProfile.apiKey) {
            this.autoSummarize(text, summaryProfile).catch(() => {});
        }
    }

    /* ================================================================
       CONTEXT BUILDER (async — loads recent section texts)
       ================================================================ */

    async buildMessages(userMessage) {
        const msgs = [];

        // 1. JB / System prompt (user-written)
        if (this.meta.jbPrompt.trim()) {
            msgs.push({ role: 'system', content: this.meta.jbPrompt });
        }

        // 2. World context (only user-written fields, no auto preamble)
        let worldCtx = '';
        if (this.meta.characters.trim()) worldCtx += `## CHARACTERS\n${this.meta.characters}\n\n`;
        if (this.meta.worldSetting.trim()) worldCtx += `## WORLD & SETTING\n${this.meta.worldSetting}\n\n`;
        if (this.meta.writingStyle.trim()) worldCtx += `## WRITING STYLE\n${this.meta.writingStyle}\n\n`;

        if (worldCtx) {
            msgs.push({ role: 'system', content: worldCtx.trim() });
        }

        // 3. Context Injections — only ENABLED ones, fully user-controlled
        const injections = this.meta.contextInjections || [];
        for (const ci of injections) {
            if (ci.enabled && ci.content.trim()) {
                msgs.push({ role: 'system', content: ci.content });
            }
        }

        // 4. Rolling summary (user-written / auto-generated)
        if (this.meta.rollingSummary.trim()) {
            msgs.push({
                role: 'system',
                content: `## STORY SO FAR (Summary)\n${this.meta.rollingSummary}`
            });
        }

        // 5. Skill card (user-written)
        if (this.meta.skillCard.trim()) {
            msgs.push({
                role: 'system',
                content: `## CURRENT SKILL CARD / GAME STATE\nReference these stats and update them in 「SYSTEM」 notifications when they change:\n\n${this.meta.skillCard}`
            });
        }

        // 6. Recent sections — load last 2 from IndexedDB
        const total = this.sections.length;
        if (total > 0) {
            const startIdx = Math.max(0, total - 2);
            const recentParts = [];
            for (let i = startIdx; i < total; i++) {
                const text = await this.loadSectionText(i);
                let block = '';
                if (this.sections[i].direction) block += `[Scene direction: ${this.sections[i].direction}]\n`;
                let truncated = text;
                if (truncated.length > 2000) {
                    truncated = '... [earlier content truncated] ...\n\n' + truncated.slice(-2000);
                }
                block += truncated;
                recentParts.push(block);
            }
            msgs.push({ role: 'assistant', content: recentParts.join('\n\n---\n\n') });
        }

        // 7. User message
        msgs.push({ role: 'user', content: userMessage });
        return msgs;
    }

    /* ================================================================
       GENERATION
       ================================================================ */

    async generate(mode) {
        if (this.generating) return;
        const profile = this.getWriteProfile();
        if (!profile || !profile.apiKey) {
            this.toast('Set an API key in your writing profile! ⚙️');
            this.switchTab('settings');
            return;
        }

        const sceneInput = document.getElementById('sceneInput').value.trim();
        let userMsg;

        if (mode === 'scene' && sceneInput) {
            userMsg = `Continue the novel. Here is the scene direction: ${sceneInput}\n\nWrite the next section following this direction. Stay in character and maintain the established writing style. DO NOT repeat any previous scenes or dialogue.`;
        } else if (this.sections.length === 0) {
            userMsg = sceneInput
                ? `Begin the novel with this scene: ${sceneInput}\n\nWrite the opening section.`
                : 'Begin the novel. Write the opening section — Day 1.';
        } else {
            const sectionCount = this.sections.length;
            userMsg = sceneInput
                ? `Continue the novel. Direction: ${sceneInput}\n\nDo NOT repeat any previous scenes. Introduce new events and conversations.`
                : `Continue the novel from where we left off. This is section ${sectionCount + 1}.\n\nIMPORTANT: Write a COMPLETELY NEW scene that has NOT appeared before. Advance the plot. Introduce a new event, a new conversation topic, or a new character interaction. DO NOT reuse any dialogue or scene structure from previous sections. Show something the reader hasn't seen yet.`;
        }

        const messages = await this.buildMessages(userMsg);
        this.generating = true;
        this.setGenStatus(true, 'Writing...');
        this.disableControls(true);

        try {
            const response = await this.callAPIWithProfile(messages, profile);

            if (response) {
                const newIndex = this.sections.length;
                const timestamp = Date.now();

                // Save section to IndexedDB
                await this.saveSection(newIndex, response, sceneInput || null, timestamp);

                // Update local headers
                this.sections.push({
                    idx: newIndex,
                    direction: sceneInput || null,
                    timestamp: timestamp,
                    wordCount: response.split(/\s+/).length,
                    textPreview: response.substring(0, 150).replace(/\n/g, ' ') + '...',
                });

                // Auto-expand the new section
                this.expandedSections.add(newIndex);

                document.getElementById('sceneInput').value = '';
                this.renderNovel();

                // Auto-save response to file
                this.autoSaveResponse(response, this.sections.length);

                // Auto-summarize
                const summaryProfile = this.getSummaryProfile();
                if (summaryProfile && summaryProfile.apiKey) {
                    this.setGenStatus(true, 'Summarizing...');
                    await this.autoSummarize(response, summaryProfile);
                }

                this.updateStats();
                this.toast('Section generated ✓');
            }
        } catch (err) {
            this.toast('Error: ' + err.message);
            console.error(err);
        } finally {
            this.generating = false;
            this.setGenStatus(false);
            this.disableControls(false);
        }
    }

    async callAPIWithProfile(messages, profile) {
        const provider = profile.provider;
        let targetUrl;

        if (provider === 'nvidia') {
            targetUrl = 'https://integrate.api.nvidia.com/v1/chat/completions';
        } else if (provider === 'custom') {
            targetUrl = profile.baseUrl;
            if (!targetUrl) throw new Error('Set Base URL in your profile!');
            if (!targetUrl.includes('/chat/completions')) {
                targetUrl = targetUrl.replace(/\/$/, '') + '/chat/completions';
            }
        } else {
            targetUrl = 'https://openrouter.ai/api/v1/chat/completions';
        }

        const bodyObj = {
            model: profile.model,
            messages: messages,
            max_tokens: this.meta.maxTokens,
            temperature: this.meta.temperature,
        };
        if (provider === 'nvidia') {
            bodyObj.chat_template_kwargs = { enable_thinking: true, thinking: true };
        }

        let fetchUrl, headers;

        if (provider === 'openrouter') {
            fetchUrl = targetUrl;
            headers = {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${profile.apiKey}`,
                'HTTP-Referer': window.location.href,
                'X-Title': 'NovelForge',
            };
        } else {
            fetchUrl = profile.proxyUrl;
            if (!fetchUrl) throw new Error('Set CORS Proxy URL in your profile for non-OpenRouter providers!');
            headers = {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${profile.apiKey}`,
            };
            bodyObj._proxyTarget = targetUrl;
        }

        const res = await fetch(fetchUrl, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(bodyObj)
        });

        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error?.message || err.detail || `API Error ${res.status}`);
        }

        if (provider !== 'openrouter') {
            return await this.readSSEStream(res);
        }

        const data = await res.json();
        return data.choices?.[0]?.message?.content || '';
    }

    /* ---------- SSE STREAM PARSER ---------- */
    async readSSEStream(response) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fullText = '';
        let buffer = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;
                const data = trimmed.slice(5).trim();
                if (data === '[DONE]') continue;
                try {
                    const parsed = JSON.parse(data);
                    const content = parsed.choices?.[0]?.delta?.content;
                    if (content) fullText += content;
                } catch { /* skip malformed chunks */ }
            }
        }

        if (!fullText) throw new Error('No content received from API stream');
        return fullText;
    }

    /* ---------- AUTO-SAVE ---------- */
    autoSaveResponse(text, sectionNum) {
        try {
            const timestamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
            const filename = `novel_section_${sectionNum}_${timestamp}.txt`;
            const blob = new Blob([`--- Section ${sectionNum} ---\n\n${text}`], { type: 'text/plain' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = filename;
            a.click();
            URL.revokeObjectURL(a.href);
        } catch (err) {
            console.warn('Auto-save failed:', err);
        }
    }

    /* ---------- AUTO-SUMMARIZE ---------- */
    async autoSummarize(newText, summaryProfile) {
        try {
            const summaryPrompt = [
                {
                    role: 'system',
                    content: 'You are a concise summarizer. Summarize the following novel section in 3-5 sentences. Focus on: key events, character actions, emotional beats, and any plot developments. Be factual and brief.'
                },
                {
                    role: 'user',
                    content: `Summarize this section:\n\n${newText}`
                }
            ];

            const summary = await this.callAPIWithProfile(summaryPrompt, summaryProfile);
            if (summary) {
                const sectionNum = this.sections.length;
                const newEntry = `\n\n[Section ${sectionNum}] ${summary.trim()}`;
                this.meta.rollingSummary = (this.meta.rollingSummary + newEntry).trim();
                document.getElementById('rollingSummary').value = this.meta.rollingSummary;
                this.saveMeta();
            }
        } catch (err) {
            console.warn('Auto-summarize failed:', err);
        }
    }

    /* ================================================================
       RENDER NOVEL — COLLAPSIBLE SECTIONS
       ================================================================ */

    renderNovel() {
        const output = document.getElementById('novelOutput');
        if (this.sections.length === 0) {
            output.innerHTML = `
                <div class="novel-empty">
                    <div class="empty-icon">📖</div>
                    <h3>Your Novel Starts Here</h3>
                    <p>Set up your world in the 🌍 World tab, then come back and start writing!</p>
                </div>`;
            // Hide toolbar
            const toolbar = document.getElementById('novelToolbar');
            if (toolbar) toolbar.classList.add('hidden');
            return;
        }

        // Show toolbar
        const toolbar = document.getElementById('novelToolbar');
        if (toolbar) toolbar.classList.remove('hidden');

        output.innerHTML = this.sections.map((s, i) => {
            const date = new Date(s.timestamp).toLocaleDateString();
            const isExpanded = this.expandedSections.has(i);
            const chevron = isExpanded ? '▲' : '▼';
            const dirPreview = s.direction ? ` · 🎬 ${s.direction.substring(0, 50)}${s.direction.length > 50 ? '…' : ''}` : '';

            return `
                <div class="novel-section ${isExpanded ? 'section-expanded' : 'section-collapsed'}" data-section-idx="${i}">
                    <div class="section-header" onclick="app.toggleSection(${i})">
                        <div class="section-header-left">
                            <span class="section-num">§${i + 1}</span>
                            <span class="section-header-info">
                                <span class="section-header-date">${date}</span>
                                <span class="section-header-words">${s.wordCount.toLocaleString()} words</span>
                                ${dirPreview ? `<span class="section-header-dir">${dirPreview}</span>` : ''}
                            </span>
                        </div>
                        <span class="section-chevron">${chevron}</span>
                    </div>
                    <div class="section-body" id="section-body-${i}">
                        ${isExpanded ? this.renderSectionContent(i, s) : ''}
                    </div>
                </div>`;
        }).join('');

        // Auto-scroll to bottom if last section is expanded
        if (this.expandedSections.has(this.sections.length - 1)) {
            requestAnimationFrame(() => {
                output.scrollTop = output.scrollHeight;
            });
        }
    }

    renderSectionContent(index, header) {
        const text = this.sectionTexts[index];
        if (text === undefined) {
            // Text not loaded yet — show loading placeholder, then fetch
            this.loadSectionText(index).then(t => {
                const body = document.getElementById(`section-body-${index}`);
                if (body) {
                    body.innerHTML = this.formatSectionBody(header, t);
                }
            });
            return '<div class="section-loading">Loading...</div>';
        }
        return this.formatSectionBody(header, text);
    }

    formatSectionBody(header, text) {
        const dirHtml = header.direction ? `<div class="section-direction">🎬 ${header.direction}</div>` : '';
        return `${dirHtml}${this.parseMd(text)}`;
    }

    async toggleSection(index) {
        if (this.expandedSections.has(index)) {
            // Collapse
            this.expandedSections.delete(index);
            const section = document.querySelector(`[data-section-idx="${index}"]`);
            const body = document.getElementById(`section-body-${index}`);
            const chevron = section.querySelector('.section-chevron');
            if (section) section.classList.replace('section-expanded', 'section-collapsed');
            if (body) body.innerHTML = '';
            if (chevron) chevron.textContent = '▼';
        } else {
            // Expand
            this.expandedSections.add(index);
            const section = document.querySelector(`[data-section-idx="${index}"]`);
            const body = document.getElementById(`section-body-${index}`);
            const chevron = section.querySelector('.section-chevron');
            if (section) section.classList.replace('section-collapsed', 'section-expanded');
            if (chevron) chevron.textContent = '▲';

            // Load text
            const text = await this.loadSectionText(index);
            if (body) {
                body.innerHTML = this.formatSectionBody(this.sections[index], text);
            }
        }
    }

    collapseAll() {
        this.expandedSections.clear();
        this.renderNovel();
        this.toast('All sections collapsed');
    }

    expandAll() {
        // Expand all and load all texts
        for (let i = 0; i < this.sections.length; i++) {
            this.expandedSections.add(i);
        }
        this.renderNovel();
        this.toast('All sections expanded');
    }

    scrollToLatest() {
        const output = document.getElementById('novelOutput');
        output.scrollTop = output.scrollHeight;
    }

    parseMd(text) {
        return text
            .split('\n\n')
            .map(para => {
                let p = para.trim();
                if (!p) return '';
                if (p.startsWith('---')) return '<hr>';
                // Bold & italic
                p = p.replace(/\*\*\*(.*?)\*\*\*/g, '<strong><em>$1</em></strong>');
                p = p.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
                p = p.replace(/\*(.*?)\*/g, '<em>$1</em>');
                return `<p>${p}</p>`;
            })
            .join('');
    }

    /* ================================================================
       UI HELPERS
       ================================================================ */

    setGenStatus(show, text) {
        const el = document.getElementById('genStatus');
        el.classList.toggle('hidden', !show);
        if (text) document.getElementById('genStatusText').textContent = text;
    }

    disableControls(disabled) {
        document.getElementById('btnContinue').disabled = disabled;
        document.getElementById('btnScene').disabled = disabled;
    }

    toast(msg) {
        const el = document.createElement('div');
        el.className = 'toast';
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(() => el.classList.add('visible'), 10);
        setTimeout(() => { el.classList.remove('visible'); setTimeout(() => el.remove(), 300); }, 2500);
    }

    async undoLast() {
        if (this.sections.length === 0) return;
        const lastIdx = this.sections.length - 1;
        await this.idbDelete('sections', lastIdx);
        this.sections.pop();
        delete this.sectionTexts[lastIdx];
        this.expandedSections.delete(lastIdx);
        this.renderNovel();
        this.updateStats();
        this.toast('Last section removed');
    }

    /* ---------- STATS ---------- */
    updateStats() {
        const totalWords = this.sections.reduce((sum, s) => sum + s.wordCount, 0);
        document.getElementById('statNovelWords').textContent = totalWords.toLocaleString() + ' words';
        document.getElementById('statChapters').textContent = this.sections.length;

        const contextSize = (this.meta.characters + this.meta.worldSetting + this.meta.writingStyle + this.meta.rollingSummary).length;
        document.getElementById('statContext').textContent = `~${Math.round(contextSize / 4).toLocaleString()} tokens`;

        // Storage size estimate
        const storageEl = document.getElementById('statStorage');
        if (storageEl) {
            // Estimate: sum of all word counts * ~6 bytes per word average
            const estimateBytes = totalWords * 6 + contextSize + JSON.stringify(this.meta).length;
            storageEl.textContent = this.formatBytes(estimateBytes);
        }
    }

    formatBytes(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    async previewContext() {
        const preview = document.getElementById('contextPreview');
        preview.classList.toggle('hidden');
        if (!preview.classList.contains('hidden')) {
            const msgs = await this.buildMessages('[Your next prompt here]');
            preview.textContent = msgs.map(m => `[${m.role.toUpperCase()}]\n${m.content}`).join('\n\n---\n\n');
        }
    }

    /* ================================================================
       EXPORT / IMPORT  — Full project, all sections from IndexedDB
       ================================================================ */

    async exportNovel() {
        this.toast('Preparing export...');
        const allSections = await this.idbGetAll('sections');
        allSections.sort((a, b) => a.idx - b.idx);

        const text = allSections.map((s, i) => {
            let block = `=== Section ${i + 1} ===\n`;
            if (s.direction) block += `Direction: ${s.direction}\n`;
            block += `\n${s.text}\n`;
            return block;
        }).join('\n\n');

        this.downloadFile('novelforge_novel.txt', text, 'text/plain');
        this.toast('Novel exported ✓');
    }

    async exportAll() {
        this.toast('Preparing full backup...');
        const allSections = await this.idbGetAll('sections');
        allSections.sort((a, b) => a.idx - b.idx);

        // Reconstruct the original format for backwards compatibility
        const exportData = {
            ...this.meta,
            novelSections: allSections.map(s => ({
                text: s.text,
                direction: s.direction,
                timestamp: s.timestamp,
            })),
        };

        this.downloadFile('novelforge_backup.json', JSON.stringify(exportData, null, 2), 'application/json');
        this.toast('Full backup exported ✓');
    }

    importAll(event) {
        const file = event.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const imported = JSON.parse(e.target.result);
                const sections = imported.novelSections || [];
                delete imported.novelSections;

                // Save meta
                const newMeta = { ...this.defaults(), ...imported };
                delete newMeta.novelSections;
                this.meta = newMeta;
                await this.saveMetaSync();

                // Clear existing sections, write new ones
                await this.idbClear('sections');
                this.sectionTexts = {};
                this.expandedSections.clear();

                if (sections.length > 0) {
                    await this.idbPutAllSections(sections);
                }

                // Reload headers
                this.sections = await this.loadSectionHeaders();

                // Auto-expand last 3
                for (let i = Math.max(0, this.sections.length - 3); i < this.sections.length; i++) {
                    this.expandedSections.add(i);
                }

                this.init();
                this.toast(`Project imported ✓ (${sections.length} sections)`);
            } catch (err) {
                console.error('Import failed:', err);
                this.toast('Invalid JSON file');
            }
        };
        reader.readAsText(file);
    }

    downloadFile(name, content, type) {
        const blob = new Blob([content], { type });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        URL.revokeObjectURL(a.href);
    }

    /* ================================================================
       CLEAR
       ================================================================ */

    async clearNovel() {
        if (!this._clearNovelConfirm) {
            this._clearNovelConfirm = true;
            this.toast('Tap again to confirm clear');
            setTimeout(() => this._clearNovelConfirm = false, 3000);
            return;
        }
        await this.idbClear('sections');
        this.sections = [];
        this.sectionTexts = {};
        this.expandedSections.clear();
        this.meta.rollingSummary = '';
        document.getElementById('rollingSummary').value = '';
        this.saveMeta();
        this.renderNovel();
        this.updateStats();
        this.toast('Novel cleared');
        this._clearNovelConfirm = false;
    }

    async clearAll() {
        if (!this._clearAllConfirm) {
            this._clearAllConfirm = true;
            this.toast('Tap again to confirm FULL reset');
            setTimeout(() => this._clearAllConfirm = false, 3000);
            return;
        }
        await this.idbClear('sections');
        await this.idbClear('meta');
        this.meta = this.defaults();
        this.sections = [];
        this.sectionTexts = {};
        this.expandedSections.clear();
        await this.saveMetaSync();
        this.init();
        this.toast('Everything reset');
        this._clearAllConfirm = false;
    }
}

// Boot
const app = new NovelApp();
