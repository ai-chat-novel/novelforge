/* =============================================
   NovelForge Studio (v8.1)
   Zero-Hardcoded Blueprints · 3-Brain Workflow
   Google AI Studio Native SSE + Safety Controls
   Visual Cast Gallery · IndexedDB v2
   ============================================= */

const AVAILABLE_SLOTS = [
    '{{SYSTEM}}',
    '{{INJECTIONS}}',
    '{{CAST}}',
    '{{WORLD}}',
    '{{STYLE}}',
    '{{ARC_GOAL}}',
    '{{STATE}}',
    '{{SUMMARY}}',
    '{{RECENT_PROSE}}',
    '{{DIRECTION}}',
    '{{NEXT_SECTION}}',
    '{{SECTION_COUNT}}',
];

const SAFETY_CATEGORIES = [
    { key: 'HARM_CATEGORY_HARASSMENT', label: 'Harassment', defaultThreshold: 'BLOCK_NONE' },
    { key: 'HARM_CATEGORY_HATE_SPEECH', label: 'Hate Speech', defaultThreshold: 'BLOCK_NONE' },
    { key: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', label: 'Sexually Explicit', defaultThreshold: 'BLOCK_NONE' },
    { key: 'HARM_CATEGORY_DANGEROUS_CONTENT', label: 'Dangerous Content', defaultThreshold: 'BLOCK_NONE' },
    { key: 'HARM_CATEGORY_CIVIC_INTEGRITY', label: 'Civic Integrity', defaultThreshold: 'OMIT' },
];

const SAFETY_THRESHOLDS = [
    { value: 'BLOCK_NONE', label: 'BLOCK_NONE' },
    { value: 'OFF', label: 'OFF (Gemini 2.0+)' },
    { value: 'BLOCK_ONLY_HIGH', label: 'BLOCK_ONLY_HIGH' },
    { value: 'BLOCK_MEDIUM_AND_ABOVE', label: 'BLOCK_MEDIUM_AND_ABOVE' },
    { value: 'BLOCK_LOW_AND_ABOVE', label: 'BLOCK_LOW_AND_ABOVE' },
    { value: 'OMIT', label: 'OMIT (Model Default)' },
];

const DEFAULT_WRITER_BLUEPRINT = `{{SYSTEM}}

{{INJECTIONS}}

## CAST
{{CAST}}

## WORLD & SETTING
{{WORLD}}

## WRITING STYLE
{{STYLE}}

## LIVE STORY STATE
{{STATE}}

## STORY SO FAR
{{SUMMARY}}

## RECENT PROSE
{{RECENT_PROSE}}

## SCENE DIRECTION (Section {{NEXT_SECTION}})
{{DIRECTION}}`;

const DEFAULT_DIRECTOR_BLUEPRINT = `You are Brain 2 (Scene Director). Read the current Arc Goal, Story State, and Rolling Summary below, then output a focused, concrete Scene Direction for Section {{NEXT_SECTION}} that moves toward the Arc Goal without rushing.

## CURRENT ARC GOAL (FROM MASTER BRAIN)
{{ARC_GOAL}}

## ACTIVE CAST
{{CAST}}

## LIVE STORY STATE
{{STATE}}

## STORY SO FAR
{{SUMMARY}}`;

const DEFAULT_SUMMARY_INJECTION = `At the very end of your response, after the prose scene ends, output a concise chronological log strictly inside the markers below so it can be appended directly to the rolling summary. No prose or fluff—facts only.

===SUMMARY_START===
[§{{NEXT_SECTION}} | Year/Term/Day, Time | Exact Location]
- Events: 2–4 factual bullets of what happened, decisions made, outcomes.
- Clues & Secrets: Any clue planted/found, lie told, or secret revealed/hidden (or "None").
- Dynamics: Any shift in tension, blackmail, active bet, or intimacy stage between named characters.
- End State: Exact physical position/cliffhanger where the next scene picks up.
===SUMMARY_END===`;

class NovelStudioApp {
    constructor() {
        this.db = null;
        this.meta = null;
        this.sections = [];
        this.sectionTexts = {};
        this.expandedSections = new Set();
        this.castImages = {};
        this.castFilter = 'all';
        this.editingSectionIdx = null;

        this._editorImageDataUrl = null;
        this._editorImageChanged = false;
        this._saveTimer = null;
        this._confirmFlags = {};

        // Streaming state
        this.streaming = false;
        this._abortController = null;

        this.boot();
    }

    /* ================================================================
       INDEXEDDB LAYER (v2 — preserves v1 stores, adds 'images')
       ================================================================ */

    openDB() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open('NovelForgeDB', 2);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('meta')) {
                    db.createObjectStore('meta');
                }
                if (!db.objectStoreNames.contains('sections')) {
                    db.createObjectStore('sections', { keyPath: 'idx' });
                }
                if (!db.objectStoreNames.contains('images')) {
                    db.createObjectStore('images', { keyPath: 'id' });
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

    idbPutAllSections(sectionArray) {
        return new Promise((resolve, reject) => {
            const tx = this.db.transaction('sections', 'readwrite');
            const store = tx.objectStore('sections');
            sectionArray.forEach((s, i) => {
                store.put({
                    idx: i,
                    text: s.text || '',
                    direction: s.direction || null,
                    timestamp: s.timestamp || Date.now(),
                });
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    /* ================================================================
       BOOT & DEFAULTS
       ================================================================ */

    defaultSafetySettings() {
        const map = {};
        for (const cat of SAFETY_CATEGORIES) {
            map[cat.key] = cat.defaultThreshold;
        }
        return map;
    }

    defaults() {
        return {
            apiProfiles: [
                {
                    id: 'aistudio-default',
                    name: 'Google AI Studio',
                    provider: 'aistudio',
                    apiKey: '',
                    model: 'gemini-2.5-pro',
                    baseUrl: '',
                    proxyUrl: '',
                },
            ],
            activeWriteProfile: 'aistudio-default',
            temperature: 0.85,
            topP: 0.95,
            maxTokens: 8192,
            thinkingBudget: '',
            useNativeSystemInstruction: true,
            autoCommitStream: true,
            safetySettings: this.defaultSafetySettings(),

            jbPrompt: '',
            worldSetting: '',
            writingStyle: '',
            arcGoal: '',
            storyState: '',
            rollingSummary: '',
            draftDirection: '',
            recentProseCount: 1,
            writerBlueprint: DEFAULT_WRITER_BLUEPRINT,
            directorBlueprint: DEFAULT_DIRECTOR_BLUEPRINT,
            summaryStartMarker: '===SUMMARY_START===',
            summaryEndMarker: '===SUMMARY_END===',
            handoffNotes: '',
            cast: [],
            contextInjections: [
                {
                    id: 'ci_summary_format',
                    name: 'Appendable Summary Block',
                    content: DEFAULT_SUMMARY_INJECTION,
                    enabled: true,
                },
            ],
        };
    }

    async boot() {
        try {
            this.db = await this.openDB();
            this.meta = await this.loadMeta();
            this.sections = await this.loadSectionHeaders();
            await this.loadAllCastImages();

            const total = this.sections.length;
            for (let i = Math.max(0, total - 2); i < total; i++) {
                this.expandedSections.add(i);
            }

            this.initUI();
        } catch (err) {
            console.error('Boot failed:', err);
            this.meta = this.defaults();
            this.sections = [];
            this.initUI();
            this.toast('Storage warning: running in fallback mode');
        }
    }

    async loadMeta() {
        const saved = await this.idbGet('meta', 'main');
        if (!saved) return this.defaults();
        return this.normalizeMeta(saved);
    }

    normalizeMeta(raw) {
        const def = this.defaults();
        const merged = { ...def, ...raw };

        // Migrate legacy v6/v7 fields cleanly
        if ((!merged.cast || merged.cast.length === 0) && typeof raw.characters === 'string' && raw.characters.trim()) {
            merged.cast = [
                {
                    id: 'char_imported_' + Date.now(),
                    name: 'Imported Cast Sheet',
                    tag: 'Legacy Backup',
                    profile: raw.characters.trim(),
                    enabled: true,
                    hasImage: false,
                },
            ];
        }
        if (!merged.storyState && typeof raw.skillCard === 'string' && raw.skillCard.trim()) {
            merged.storyState = raw.skillCard;
        }
        if (!Array.isArray(merged.apiProfiles) || merged.apiProfiles.length === 0) {
            merged.apiProfiles = def.apiProfiles;
        }
        if (!merged.apiProfiles.some((p) => p.id === merged.activeWriteProfile)) {
            merged.activeWriteProfile = merged.apiProfiles[0].id;
        }
        merged.safetySettings = { ...def.safetySettings, ...(raw.safetySettings || {}) };
        if (!Array.isArray(merged.contextInjections)) merged.contextInjections = def.contextInjections;
        if (!Array.isArray(merged.cast)) merged.cast = [];

        return merged;
    }

    async loadSectionHeaders() {
        const all = await this.idbGetAll('sections');
        all.sort((a, b) => a.idx - b.idx);
        return all.map((s) => ({
            idx: s.idx,
            direction: s.direction || null,
            timestamp: s.timestamp || Date.now(),
            wordCount: this.countWords(s.text || ''),
        }));
    }

    async loadAllCastImages() {
        this.castImages = {};
        const imgs = await this.idbGetAll('images');
        for (const item of imgs) {
            if (item && item.id && item.dataUrl) {
                this.castImages[item.id] = item.dataUrl;
            }
        }
    }

    saveMeta() {
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(async () => {
            try {
                await this.idbPut('meta', { ...this.meta }, 'main');
            } catch (err) {
                console.error('saveMeta failed:', err);
                this.toast('Save failed');
            }
        }, 250);
    }

    async saveMetaSync() {
        await this.idbPut('meta', { ...this.meta }, 'main');
    }

    async saveSection(index, text, direction, timestamp) {
        await this.idbPut('sections', {
            idx: index,
            text,
            direction: direction || null,
            timestamp: timestamp || Date.now(),
        });
        this.sectionTexts[index] = text;
        const header = {
            idx: index,
            direction: direction || null,
            timestamp: timestamp || Date.now(),
            wordCount: this.countWords(text),
        };
        if (index < this.sections.length) {
            this.sections[index] = header;
        } else {
            this.sections.push(header);
        }
    }

    async loadSectionText(index) {
        if (this.sectionTexts[index] !== undefined) return this.sectionTexts[index];
        const s = await this.idbGet('sections', index);
        const text = s ? s.text : '';
        this.sectionTexts[index] = text;
        return text;
    }

    /* ================================================================
       INIT & BINDING
       ================================================================ */

    initUI() {
        document.getElementById('sceneInput').value = this.meta.draftDirection || '';
        document.getElementById('worldSetting').value = this.meta.worldSetting || '';
        document.getElementById('worldStyle').value = this.meta.writingStyle || '';
        document.getElementById('arcGoal').value = this.meta.arcGoal || '';
        document.getElementById('storyState').value = this.meta.storyState || '';
        document.getElementById('rollingSummary').value = this.meta.rollingSummary || '';
        document.getElementById('jbPrompt').value = this.meta.jbPrompt || '';
        document.getElementById('writerBlueprint').value = this.meta.writerBlueprint || '';
        document.getElementById('directorBlueprint').value = this.meta.directorBlueprint || '';
        document.getElementById('summaryStartMarker').value = this.meta.summaryStartMarker || '';
        document.getElementById('summaryEndMarker').value = this.meta.summaryEndMarker || '';
        document.getElementById('handoffNotes').value = this.meta.handoffNotes || '';

        // API Params
        document.getElementById('apiTemp').value = this.meta.temperature;
        document.getElementById('apiTempVal').textContent = this.meta.temperature;
        document.getElementById('apiTopP').value = this.meta.topP;
        document.getElementById('apiTopPVal').textContent = this.meta.topP;
        document.getElementById('apiMaxTokens').value = this.meta.maxTokens;
        document.getElementById('apiThinkingBudget').value =
            this.meta.thinkingBudget === '' || this.meta.thinkingBudget === null ? '' : this.meta.thinkingBudget;
        document.getElementById('apiUseNativeSystem').checked = !!this.meta.useNativeSystemInstruction;
        document.getElementById('apiAutoCommit').checked = !!this.meta.autoCommitStream;

        this.renderProfileUI();
        this.renderSafetyUI();
        this.renderSlotPills('writerSlotPills', 'writerBlueprint');
        this.renderSlotPills('directorSlotPills', 'directorBlueprint');
        this.renderRecentProseSelector();
        this.renderInjections();
        this.renderCast();
        this.renderNovel();
        this.updateStats();
        this.setupCastDropAndPaste();
    }

    switchTab(tabId) {
        document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
        document.querySelector(`[data-tab="${tabId}"]`).classList.add('active');
        document.getElementById(`tab-${tabId}`).classList.add('active');
        if (tabId === 'context') this.updateStats();
    }

    bindMetaField(key, value) {
        this.meta[key] = value;
        this.saveMeta();
        this.updateStats();
    }

    updateRangeMeta(key, value, displayId) {
        const num = parseFloat(value);
        this.meta[key] = num;
        document.getElementById(displayId).textContent = String(num);
        this.saveMeta();
    }

    onDirectionInput() {
        this.meta.draftDirection = document.getElementById('sceneInput').value;
        this.saveMeta();
    }

    /* ================================================================
       API PROFILES & SAFETY SETTINGS UI
       ================================================================ */

    getActiveProfile() {
        return (
            (this.meta.apiProfiles || []).find((p) => p.id === this.meta.activeWriteProfile) ||
            this.meta.apiProfiles?.[0] ||
            null
        );
    }

    providerLabel(provider) {
        if (provider === 'aistudio') return 'AI Studio';
        if (provider === 'openrouter') return 'OpenRouter';
        if (provider === 'nvidia') return 'NVIDIA NIM';
        return 'Custom';
    }

    renderProfileUI() {
        const profiles = this.meta.apiProfiles || [];
        const select = document.getElementById('activeApiProfile');
        select.innerHTML = profiles
            .map(
                (p) =>
                    `<option value="${this.escapeAttr(p.id)}">${this.escapeHtml(p.name)} — ${this.escapeHtml(p.model)} (${this.providerLabel(p.provider)})</option>`
            )
            .join('');
        select.value = this.meta.activeWriteProfile;

        const container = document.getElementById('profileCards');
        container.innerHTML = profiles
            .map((p) => {
                const isActive = p.id === this.meta.activeWriteProfile;
                const keyMask = p.apiKey ? 'key ••••' + p.apiKey.slice(-4) : 'no API key';
                return `
                    <div class="profile-card ${isActive ? 'active-profile' : ''}">
                        <div class="pc-info">
                            <div class="pc-top">
                                <span class="pc-name">${this.escapeHtml(p.name)}</span>
                                <span class="pc-tag">${this.providerLabel(p.provider)}</span>
                                ${isActive ? '<span class="pc-tag active">Active</span>' : ''}
                            </div>
                            <div class="pc-sub">${this.escapeHtml(p.model)} · ${this.escapeHtml(keyMask)}</div>
                        </div>
                        <div class="toolbar-group">
                            ${!isActive ? `<button class="btn btn-ghost btn-sm" onclick="app.setActiveApiProfile('${p.id}')">Use</button>` : ''}
                            <button class="btn btn-ghost btn-sm" onclick="app.showProfileEditor('${p.id}')">Edit</button>
                            <button class="btn btn-ghost btn-sm" onclick="app.deleteProfile('${p.id}')" ${profiles.length <= 1 ? 'disabled' : ''}>Del</button>
                        </div>
                    </div>`;
            })
            .join('');

        this.updateApiBadge();
    }

    updateApiBadge() {
        const badge = document.getElementById('activeApiBadge');
        if (!badge) return;
        const p = this.getActiveProfile();
        if (!p) {
            badge.textContent = 'API: No profile';
            badge.classList.remove('ready');
            return;
        }
        const status = p.apiKey ? 'SSE Ready' : 'No key';
        badge.textContent = `${this.providerLabel(p.provider)} · ${p.model} (${status})`;
        badge.classList.toggle('ready', !!p.apiKey);
    }

    setActiveApiProfile(id) {
        this.meta.activeWriteProfile = id;
        this.saveMeta();
        this.renderProfileUI();
    }

    showProfileEditor(id) {
        const ed = document.getElementById('profileEditor');
        ed.classList.remove('hidden');
        if (id) {
            const p = this.meta.apiProfiles.find((x) => x.id === id);
            if (!p) return;
            document.getElementById('profileEditorTitle').textContent = 'Edit API Profile';
            document.getElementById('peId').value = p.id;
            document.getElementById('peName').value = p.name || '';
            document.getElementById('peProvider').value = p.provider || 'aistudio';
            document.getElementById('peModel').value = p.model || '';
            document.getElementById('peKey').value = p.apiKey || '';
            document.getElementById('peBaseUrl').value = p.baseUrl || '';
            document.getElementById('peProxy').value = p.proxyUrl || '';
        } else {
            document.getElementById('profileEditorTitle').textContent = 'New API Profile';
            document.getElementById('peId').value = '';
            document.getElementById('peName').value = '';
            document.getElementById('peProvider').value = 'aistudio';
            document.getElementById('peModel').value = 'gemini-2.5-pro';
            document.getElementById('peKey').value = '';
            document.getElementById('peBaseUrl').value = '';
            document.getElementById('peProxy').value = '';
        }
        this.onProfileProviderChange();
    }

    hideProfileEditor() {
        document.getElementById('profileEditor').classList.add('hidden');
    }

    onProfileProviderChange() {
        const provider = document.getElementById('peProvider').value;
        document.getElementById('peBaseUrlGroup').classList.toggle('hidden', provider !== 'custom');
        document.getElementById('peProxyGroup').classList.toggle('hidden', provider === 'aistudio' || provider === 'openrouter');
    }

    saveProfile() {
        const name = document.getElementById('peName').value.trim();
        const provider = document.getElementById('peProvider').value;
        const model = document.getElementById('peModel').value.trim();
        const apiKey = document.getElementById('peKey').value.trim();
        const baseUrl = document.getElementById('peBaseUrl').value.trim();
        const proxyUrl = document.getElementById('peProxy').value.trim();

        if (!name || !model) {
            this.toast('Profile name and model ID are required');
            return;
        }

        const existingId = document.getElementById('peId').value;
        if (existingId) {
            const p = this.meta.apiProfiles.find((x) => x.id === existingId);
            if (p) {
                Object.assign(p, { name, provider, model, apiKey, baseUrl, proxyUrl });
            }
        } else {
            const id = 'p_' + Date.now();
            this.meta.apiProfiles.push({ id, name, provider, model, apiKey, baseUrl, proxyUrl });
            this.meta.activeWriteProfile = id;
        }

        this.saveMeta();
        this.hideProfileEditor();
        this.renderProfileUI();
        this.toast('API profile saved');
    }

    deleteProfile(id) {
        if ((this.meta.apiProfiles || []).length <= 1) return;
        this.meta.apiProfiles = this.meta.apiProfiles.filter((p) => p.id !== id);
        if (this.meta.activeWriteProfile === id) {
            this.meta.activeWriteProfile = this.meta.apiProfiles[0].id;
        }
        this.saveMeta();
        this.renderProfileUI();
        this.toast('Profile deleted');
    }

    renderSafetyUI() {
        const container = document.getElementById('safetyContainer');
        if (!container) return;
        const settings = this.meta.safetySettings || this.defaultSafetySettings();

        container.innerHTML = SAFETY_CATEGORIES.map((cat) => {
            const current = settings[cat.key] || cat.defaultThreshold;
            const opts = SAFETY_THRESHOLDS.map(
                (t) => `<option value="${t.value}" ${current === t.value ? 'selected' : ''}>${t.label}</option>`
            ).join('');
            return `
                <div class="safety-row">
                    <label for="sf_${cat.key}">${cat.label}</label>
                    <select id="sf_${cat.key}" class="input-field mono-sm"
                        onchange="app.setSafetyThreshold('${cat.key}', this.value)">${opts}</select>
                </div>`;
        }).join('');
    }

    setSafetyThreshold(categoryKey, value) {
        if (!this.meta.safetySettings) this.meta.safetySettings = this.defaultSafetySettings();
        this.meta.safetySettings[categoryKey] = value;
        this.saveMeta();
    }

    setAllSafety(threshold) {
        if (!this.meta.safetySettings) this.meta.safetySettings = {};
        for (const cat of SAFETY_CATEGORIES) {
            this.meta.safetySettings[cat.key] = threshold;
        }
        this.saveMeta();
        this.renderSafetyUI();
        this.toast(`All safety categories set to ${threshold}`);
    }

    resetSafetyDefaults() {
        this.meta.safetySettings = this.defaultSafetySettings();
        this.saveMeta();
        this.renderSafetyUI();
        this.toast('Safety settings reset');
    }

    buildGeminiSafetyArray() {
        const settings = this.meta.safetySettings || this.defaultSafetySettings();
        const arr = [];
        for (const cat of SAFETY_CATEGORIES) {
            const threshold = settings[cat.key];
            if (threshold && threshold !== 'OMIT') {
                arr.push({ category: cat.key, threshold });
            }
        }
        return arr;
    }

    /* ================================================================
       BLUEPRINT ENGINE (100% Transparent — Zero Hardcoded Wrappers)
       ================================================================ */

    async getSlotMap(options = {}) {
        const nextNum = this.sections.length + 1;

        const injectionsText = (this.meta.contextInjections || [])
            .filter((ci) => ci.enabled && ci.content.trim())
            .map((ci) => ci.content.replace(/\{\{NEXT_SECTION\}\}/g, String(nextNum)))
            .join('\n\n');

        const castText = (this.meta.cast || [])
            .filter((c) => c.enabled)
            .map((c) => {
                const header = c.tag ? `### ${c.name} (${c.tag})` : `### ${c.name}`;
                return c.profile && c.profile.trim() ? `${header}\n${c.profile.trim()}` : header;
            })
            .join('\n\n');

        const n = Number(this.meta.recentProseCount) || 0;
        let recentProse = '';
        if (n > 0 && this.sections.length > 0) {
            const start = Math.max(0, this.sections.length - n);
            const parts = [];
            for (let i = start; i < this.sections.length; i++) {
                const txt = await this.loadSectionText(i);
                parts.push(`[Section ${i + 1}]\n${txt.trim()}`);
            }
            recentProse = parts.join('\n\n---\n\n');
        }

        const direction = (document.getElementById('sceneInput')?.value || this.meta.draftDirection || '').trim();

        return {
            '{{SYSTEM}}': options.omitSystemSlot ? '' : (this.meta.jbPrompt || '').trim(),
            '{{INJECTIONS}}': injectionsText.trim(),
            '{{CAST}}': castText.trim(),
            '{{WORLD}}': (this.meta.worldSetting || '').trim(),
            '{{STYLE}}': (this.meta.writingStyle || '').trim(),
            '{{ARC_GOAL}}': (this.meta.arcGoal || '').trim(),
            '{{STATE}}': (this.meta.storyState || '').trim(),
            '{{SUMMARY}}': (this.meta.rollingSummary || '').trim(),
            '{{RECENT_PROSE}}': recentProse.trim(),
            '{{DIRECTION}}': direction,
            '{{NEXT_SECTION}}': String(nextNum),
            '{{SECTION_COUNT}}': String(this.sections.length),
        };
    }

    async renderBlueprint(kind, options = {}) {
        const template =
            kind === 'director'
                ? this.meta.directorBlueprint || ''
                : this.meta.writerBlueprint || '';
        const slots = await this.getSlotMap(options);

        let output = template;
        for (const [token, val] of Object.entries(slots)) {
            output = output.split(token).join(val);
        }
        return output.replace(/\n{3,}/g, '\n\n').trim();
    }

    async buildApiRequestParts() {
        const useNativeSys = !!this.meta.useNativeSystemInstruction;
        const systemText = useNativeSys ? (this.meta.jbPrompt || '').trim() : '';
        const userText = await this.renderBlueprint('writer', { omitSystemSlot: useNativeSys });
        return { systemText, userText };
    }

    async copyBuiltPrompt(kind) {
        const text = await this.renderBlueprint(kind);
        if (!text) {
            this.toast('Blueprint is empty');
            return;
        }
        await this.copyText(
            text,
            kind === 'director' ? 'Director packet copied' : 'Writer prompt copied'
        );
    }

    renderSlotPills(containerId, targetTextareaId) {
        const el = document.getElementById(containerId);
        if (!el) return;
        el.innerHTML = AVAILABLE_SLOTS.map(
            (slot) =>
                `<button type="button" class="slot-pill" onclick="app.insertSlot('${targetTextareaId}', '${slot}')">${slot}</button>`
        ).join('');
    }

    insertSlot(textareaId, slot) {
        const ta = document.getElementById(textareaId);
        if (!ta) return;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? ta.value.length;
        ta.value = ta.value.slice(0, start) + slot + ta.value.slice(end);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = start + slot.length;
        this.bindMetaField(textareaId, ta.value);
    }

    resetBlueprint(kind) {
        if (kind === 'director') {
            this.meta.directorBlueprint = DEFAULT_DIRECTOR_BLUEPRINT;
            document.getElementById('directorBlueprint').value = DEFAULT_DIRECTOR_BLUEPRINT;
        } else {
            this.meta.writerBlueprint = DEFAULT_WRITER_BLUEPRINT;
            document.getElementById('writerBlueprint').value = DEFAULT_WRITER_BLUEPRINT;
        }
        this.saveMeta();
        this.toast('Blueprint reset to default');
    }

    /* ================================================================
       DIRECT SSE STREAMING (Google AI Studio + OpenAI-Compatible)
       ================================================================ */

    async generateViaAPI() {
        if (this.streaming) return;

        const profile = this.getActiveProfile();
        if (!profile || !profile.apiKey) {
            this.toast('Add an API key in Settings first');
            this.switchTab('settings');
            return;
        }

        const { systemText, userText } = await this.buildApiRequestParts();
        if (!userText) {
            this.toast('Writer blueprint rendered empty');
            return;
        }

        this.streaming = true;
        this._abortController = new AbortController();
        this.setStreamingButtons(true);

        const streamEl = this.mountStreamCard(profile);
        let fullProse = '';
        let fullThought = '';
        let finishReason = '';
        let wasAborted = false;
        let rafPending = false;

        const scheduleRender = () => {
            if (rafPending) return;
            rafPending = true;
            requestAnimationFrame(() => {
                rafPending = false;
                const proseNode = document.getElementById('liveStreamProse');
                const wordsNode = document.getElementById('liveStreamWords');
                const thoughtWrap = document.getElementById('liveStreamThoughtWrap');
                const thoughtBody = document.getElementById('liveStreamThoughtBody');

                if (proseNode) {
                    proseNode.innerHTML = fullProse ? this.parseMd(fullProse) : '<span class="muted-xs">Waiting for tokens...</span>';
                }
                if (wordsNode) {
                    wordsNode.textContent = `${this.countWords(fullProse).toLocaleString()}w`;
                }
                if (fullThought && thoughtWrap && thoughtBody) {
                    thoughtWrap.classList.remove('hidden');
                    thoughtBody.textContent = fullThought;
                }
                const out = document.getElementById('novelOutput');
                if (out) out.scrollTop = out.scrollHeight;
            });
        };

        try {
            const onChunk = ({ text, thought, reason }) => {
                if (text) fullProse += text;
                if (thought) fullThought += thought;
                if (reason) finishReason = reason;
                scheduleRender();
            };

            if (profile.provider === 'aistudio') {
                await this.streamGoogleAIStudio(profile, systemText, userText, onChunk, this._abortController.signal);
            } else {
                await this.streamOpenAICompat(profile, systemText, userText, onChunk, this._abortController.signal);
            }
        } catch (err) {
            if (err.name === 'AbortError') {
                wasAborted = true;
                this.toast('Stream stopped');
            } else {
                console.error('API Stream Error:', err);
                this.toast(`API Error: ${err.message}`);
            }
        } finally {
            this.streaming = false;
            this._abortController = null;
            this.setStreamingButtons(false);
            if (streamEl && streamEl.parentNode) streamEl.remove();
        }

        if (!fullProse.trim()) {
            this.renderNovel();
            return;
        }

        if (finishReason && finishReason !== 'STOP' && finishReason !== 'stop') {
            this.toast(`Stream ended (${finishReason})`);
        }

        // Auto-commit on clean completion if enabled; otherwise drop into Split Drawer for review
        if (this.meta.autoCommitStream && !wasAborted) {
            const { sceneText, summaryText } = this.splitResponseText(fullProse);
            const direction = document.getElementById('sceneInput').value.trim();
            const newIndex = this.sections.length;

            await this.saveSection(newIndex, sceneText, direction || null, Date.now());
            this.expandedSections.add(newIndex);

            if (summaryText) {
                const current = (this.meta.rollingSummary || '').trim();
                this.meta.rollingSummary = current ? `${current}\n\n${summaryText}` : summaryText;
                document.getElementById('rollingSummary').value = this.meta.rollingSummary;
            }

            this.meta.draftDirection = '';
            document.getElementById('sceneInput').value = '';
            await this.saveMetaSync();
            this.renderNovel();
            this.updateStats();
            this.scrollToLatest();
            this.toast(summaryText ? 'Stream saved & summary appended' : 'Stream saved as new section');
        } else {
            this.renderNovel();
            document.getElementById('pasteRawInput').value = fullProse;
            this.parsePastedResponse();
            this.togglePastePanel(true);
            this.toast(wasAborted ? 'Partial stream moved to Split Drawer' : 'Stream ready in Split Drawer');
        }
    }

    stopStream() {
        if (this._abortController) {
            this._abortController.abort();
        }
    }

    setStreamingButtons(isStreaming) {
        document.getElementById('btnGenerateApi').classList.toggle('hidden', isStreaming);
        document.getElementById('btnStopApi').classList.toggle('hidden', !isStreaming);
    }

    mountStreamCard(profile) {
        const out = document.getElementById('novelOutput');
        const empty = out.querySelector('.empty-state');
        if (empty) empty.remove();

        const card = document.createElement('div');
        card.className = 'stream-card';
        card.innerHTML = `
            <div class="stream-header">
                <span class="stream-title">
                    <span class="stream-dot"></span>
                    Streaming §${this.sections.length + 1} · ${this.escapeHtml(profile.model)}
                </span>
                <span id="liveStreamWords" class="section-words-pill">0w</span>
            </div>
            <details id="liveStreamThoughtWrap" class="stream-thought-details hidden">
                <summary>Model Thinking (excluded from novel)</summary>
                <div id="liveStreamThoughtBody" class="stream-thought-body"></div>
            </details>
            <div id="liveStreamProse" class="stream-prose"><span class="muted-xs">Connecting to SSE stream...</span></div>
        `;
        out.appendChild(card);
        out.scrollTop = out.scrollHeight;
        return card;
    }

    /* ---------- GOOGLE AI STUDIO SSE ---------- */
    async streamGoogleAIStudio(profile, systemText, userText, onChunk, signal) {
        const modelId = profile.model.replace(/^models\//, '').trim();
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;

        const body = {
            contents: [{ role: 'user', parts: [{ text: userText }] }],
            generationConfig: {
                temperature: Number(this.meta.temperature ?? 0.85),
                topP: Number(this.meta.topP ?? 0.95),
                maxOutputTokens: Number(this.meta.maxTokens || 8192),
            },
        };

        if (systemText) {
            body.systemInstruction = { parts: [{ text: systemText }] };
        }

        const safetySettings = this.buildGeminiSafetyArray();
        if (safetySettings.length > 0) {
            body.safetySettings = safetySettings;
        }

        if (this.meta.thinkingBudget !== '' && this.meta.thinkingBudget !== null && !Number.isNaN(Number(this.meta.thinkingBudget))) {
            body.generationConfig.thinkingConfig = {
                thinkingBudget: Number(this.meta.thinkingBudget),
            };
        }

        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': profile.apiKey,
            },
            body: JSON.stringify(body),
            signal,
        });

        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            throw new Error(errJson.error?.message || `HTTP ${res.status}`);
        }

        await this.consumeSSE(res, (dataStr) => {
            const parsed = JSON.parse(dataStr);

            if (parsed.promptFeedback?.blockReason) {
                throw new Error(`Prompt blocked: ${parsed.promptFeedback.blockReason}`);
            }

            const cand = parsed.candidates?.[0];
            if (!cand) return;

            const parts = cand.content?.parts || [];
            for (const part of parts) {
                if (typeof part.text === 'string' && part.text.length > 0) {
                    if (part.thought) {
                        onChunk({ thought: part.text });
                    } else {
                        onChunk({ text: part.text });
                    }
                }
            }
            if (cand.finishReason) {
                onChunk({ reason: cand.finishReason });
            }
        });
    }

    /* ---------- OPENAI-COMPATIBLE SSE (OpenRouter / NVIDIA / Custom) ---------- */
    async streamOpenAICompat(profile, systemText, userText, onChunk, signal) {
        let targetUrl;
        if (profile.provider === 'openrouter') {
            targetUrl = 'https://openrouter.ai/api/v1/chat/completions';
        } else if (profile.provider === 'nvidia') {
            targetUrl = 'https://integrate.api.nvidia.com/v1/chat/completions';
        } else {
            targetUrl = (profile.baseUrl || '').trim();
            if (!targetUrl) throw new Error('Set Base URL in your Custom profile');
            if (!targetUrl.includes('/chat/completions')) {
                targetUrl = targetUrl.replace(/\/$/, '') + '/chat/completions';
            }
        }

        const messages = [];
        if (systemText) messages.push({ role: 'system', content: systemText });
        messages.push({ role: 'user', content: userText });

        const body = {
            model: profile.model,
            messages,
            temperature: Number(this.meta.temperature ?? 0.85),
            top_p: Number(this.meta.topP ?? 0.95),
            max_tokens: Number(this.meta.maxTokens || 8192),
            stream: true,
        };

        let fetchUrl = targetUrl;
        const headers = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${profile.apiKey}`,
        };

        if (profile.provider === 'openrouter') {
            headers['HTTP-Referer'] = window.location.href;
            headers['X-Title'] = 'NovelForge Studio';
        } else if (profile.proxyUrl && profile.proxyUrl.trim()) {
            fetchUrl = profile.proxyUrl.trim();
            body._proxyTarget = targetUrl;
        } else if (profile.provider === 'nvidia') {
            throw new Error('NVIDIA NIM requires a CORS Proxy URL in the profile');
        }

        const res = await fetch(fetchUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal,
        });

        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            throw new Error(errJson.error?.message || errJson.detail || `HTTP ${res.status}`);
        }

        await this.consumeSSE(res, (dataStr) => {
            const parsed = JSON.parse(dataStr);
            const choice = parsed.choices?.[0];
            if (!choice) return;
            const delta = choice.delta || {};
            if (delta.reasoning_content || delta.reasoning) {
                onChunk({ thought: delta.reasoning_content || delta.reasoning });
            }
            if (delta.content) {
                onChunk({ text: delta.content });
            }
            if (choice.finish_reason) {
                onChunk({ reason: choice.finish_reason });
            }
        });
    }

    async consumeSSE(response, onData) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                try {
                    onData(payload);
                } catch (err) {
                    if (err.message?.startsWith('Prompt blocked:')) throw err;
                    // Ignore partial/malformed SSE keepalive frames
                }
            }
        }
    }

    /* ================================================================
       ONE-PASTE AUTO-SPLIT WORKFLOW
       ================================================================ */

    splitResponseText(raw) {
        const startMarker = (this.meta.summaryStartMarker || '').trim();
        const endMarker = (this.meta.summaryEndMarker || '').trim();

        let sceneText = raw.trim();
        let summaryText = '';
        let matched = false;

        if (startMarker && raw.includes(startMarker)) {
            matched = true;
            const startIdx = raw.indexOf(startMarker);
            const afterStart = startIdx + startMarker.length;
            const endIdx = endMarker ? raw.indexOf(endMarker, afterStart) : -1;

            if (endIdx !== -1) {
                summaryText = raw.slice(afterStart, endIdx).trim();
                const before = raw.slice(0, startIdx).trim();
                const after = raw.slice(endIdx + endMarker.length).trim();
                sceneText = [before, after].filter(Boolean).join('\n\n');
            } else {
                summaryText = raw.slice(afterStart).trim();
                sceneText = raw.slice(0, startIdx).trim();
            }
        }
        return { sceneText, summaryText, matched };
    }

    togglePastePanel(forceState) {
        const panel = document.getElementById('pastePanel');
        const show = forceState !== undefined ? forceState : panel.classList.contains('hidden');
        panel.classList.toggle('hidden', !show);
        if (show) document.getElementById('pasteRawInput').focus();
    }

    parsePastedResponse() {
        const raw = document.getElementById('pasteRawInput').value;
        const badge = document.getElementById('splitStatusBadge');
        const { sceneText, summaryText, matched } = this.splitResponseText(raw);

        if (matched) {
            badge.textContent = 'Summary marker detected';
            badge.classList.add('ok');
        } else {
            badge.textContent = raw.trim() ? 'No marker found — prose only' : 'Waiting for paste';
            badge.classList.remove('ok');
        }

        document.getElementById('pasteScenePreview').value = sceneText;
        document.getElementById('pasteSummaryPreview').value = summaryText;
        this.updatePasteWordCount();
    }

    updatePasteWordCount() {
        const text = document.getElementById('pasteScenePreview').value;
        document.getElementById('pasteSceneWords').textContent = `${this.countWords(text).toLocaleString()} words`;
    }

    async commitPastedResponse() {
        const sceneText = document.getElementById('pasteScenePreview').value.trim();
        const summaryEntry = document.getElementById('pasteSummaryPreview').value.trim();

        if (!sceneText) {
            this.toast('Scene prose is empty');
            return;
        }

        const direction = document.getElementById('sceneInput').value.trim();
        const newIndex = this.sections.length;
        await this.saveSection(newIndex, sceneText, direction || null, Date.now());
        this.expandedSections.add(newIndex);

        if (summaryEntry) {
            const current = (this.meta.rollingSummary || '').trim();
            this.meta.rollingSummary = current ? `${current}\n\n${summaryEntry}` : summaryEntry;
            document.getElementById('rollingSummary').value = this.meta.rollingSummary;
        }

        this.meta.draftDirection = '';
        document.getElementById('sceneInput').value = '';
        document.getElementById('pasteRawInput').value = '';
        document.getElementById('pasteScenePreview').value = '';
        document.getElementById('pasteSummaryPreview').value = '';
        this.updatePasteWordCount();
        this.togglePastePanel(false);

        await this.saveMetaSync();
        this.renderNovel();
        this.updateStats();
        this.scrollToLatest();
        this.toast(summaryEntry ? 'Scene added & summary appended' : 'Scene added');
    }

    /* ================================================================
       NOVEL RENDERING & INLINE SECTION EDITING
       ================================================================ */

    renderNovel() {
        const output = document.getElementById('novelOutput');
        const toolbar = document.getElementById('novelToolbar');

        if (this.sections.length === 0) {
            toolbar.classList.add('hidden');
            output.innerHTML = `
                <div class="empty-state">
                    <h3>Blank Manuscript</h3>
                    <p>Set up your Cast and World, paste a scene direction from Brain 2 below, then either stream via API or copy your Writer prompt.</p>
                </div>`;
            return;
        }

        toolbar.classList.remove('hidden');
        document.getElementById('toolbarCount').textContent = `${this.sections.length} sections`;

        output.innerHTML = this.sections
            .map((s, i) => {
                const date = new Date(s.timestamp).toLocaleDateString();
                const isExpanded = this.expandedSections.has(i);
                const dirPreview = s.direction
                    ? this.escapeHtml(s.direction.length > 55 ? s.direction.slice(0, 55) + '…' : s.direction)
                    : '';

                return `
                    <article class="novel-section ${isExpanded ? 'section-expanded' : 'section-collapsed'}" data-section-idx="${i}">
                        <div class="section-header" onclick="app.toggleSection(${i})">
                            <div class="section-header-left">
                                <span class="section-num">§${i + 1}</span>
                                <div class="section-meta-inline">
                                    <span>${date}</span>
                                    <span class="section-words-pill">${s.wordCount.toLocaleString()}w</span>
                                    ${dirPreview ? `<span class="section-dir-preview">${dirPreview}</span>` : ''}
                                </div>
                            </div>
                            <div class="section-header-right" onclick="event.stopPropagation()">
                                <button class="btn btn-ghost btn-sm" onclick="app.startEditSection(${i})">Edit</button>
                                <button class="btn btn-ghost btn-sm" onclick="app.copySection(${i})">Copy</button>
                                <span class="section-chevron" onclick="app.toggleSection(${i})">${isExpanded ? '▲' : '▼'}</span>
                            </div>
                        </div>
                        <div class="section-body" id="section-body-${i}">
                            ${isExpanded ? this.renderSectionContent(i, s) : ''}
                        </div>
                    </article>`;
            })
            .join('');
    }

    renderSectionContent(index, header) {
        if (this.editingSectionIdx === index) {
            const text = this.sectionTexts[index] ?? '';
            return `
                <div class="section-inline-editor">
                    <input type="text" id="editDir-${index}" class="input-field"
                        value="${this.escapeAttr(header.direction || '')}" placeholder="Scene direction (optional)">
                    <textarea id="editText-${index}" class="input-area" rows="12">${this.escapeHtml(text)}</textarea>
                    <div class="dock-actions">
                        <button class="btn btn-primary btn-sm" onclick="app.saveEditSection(${index})">Save Changes</button>
                        <button class="btn btn-ghost btn-sm" onclick="app.cancelEditSection()">Cancel</button>
                        <button class="btn btn-danger btn-sm" style="margin-left:auto" onclick="app.deleteSection(${index})">Delete Section</button>
                    </div>
                </div>`;
        }

        const text = this.sectionTexts[index];
        if (text === undefined) {
            this.loadSectionText(index).then((t) => {
                const body = document.getElementById(`section-body-${index}`);
                if (body && this.expandedSections.has(index) && this.editingSectionIdx !== index) {
                    body.innerHTML = this.formatSectionBody(header, t);
                }
            });
            return '<div class="section-loading">Loading section...</div>';
        }
        return this.formatSectionBody(header, text);
    }

    formatSectionBody(header, text) {
        const dirHtml = header.direction
            ? `<div class="section-direction-bar">${this.escapeHtml(header.direction)}</div>`
            : '';
        return `${dirHtml}${this.parseMd(text)}`;
    }

    async toggleSection(index) {
        if (this.editingSectionIdx === index) return;
        if (this.expandedSections.has(index)) {
            this.expandedSections.delete(index);
        } else {
            this.expandedSections.add(index);
            await this.loadSectionText(index);
        }
        this.renderNovel();
    }

    async startEditSection(index) {
        this.expandedSections.add(index);
        await this.loadSectionText(index);
        this.editingSectionIdx = index;
        this.renderNovel();
    }

    async saveEditSection(index) {
        const newDir = document.getElementById(`editDir-${index}`).value.trim();
        const newText = document.getElementById(`editText-${index}`).value.trim();
        if (!newText) {
            this.toast('Section text cannot be empty');
            return;
        }
        const ts = this.sections[index]?.timestamp || Date.now();
        await this.saveSection(index, newText, newDir || null, ts);
        this.editingSectionIdx = null;
        this.renderNovel();
        this.updateStats();
        this.toast(`Section §${index + 1} updated`);
    }

    cancelEditSection() {
        this.editingSectionIdx = null;
        this.renderNovel();
    }

    async deleteSection(index) {
        if (!this.confirmAction(`del_sec_${index}`, 'Tap Delete again to confirm')) return;
        const all = await this.idbGetAll('sections');
        all.sort((a, b) => a.idx - b.idx);
        all.splice(index, 1);

        await this.idbClear('sections');
        if (all.length > 0) await this.idbPutAllSections(all);

        this.sectionTexts = {};
        this.expandedSections.clear();
        this.editingSectionIdx = null;
        this.sections = await this.loadSectionHeaders();
        if (this.sections.length > 0) this.expandedSections.add(this.sections.length - 1);

        this.renderNovel();
        this.updateStats();
        this.toast('Section deleted');
    }

    async copySection(index) {
        const text = await this.loadSectionText(index);
        await this.copyText(text, `Section §${index + 1} copied`);
    }

    async undoLast() {
        if (this.sections.length === 0) return;
        if (!this.confirmAction('undo_last', 'Tap Undo again to remove last section')) return;
        const lastIdx = this.sections.length - 1;
        await this.idbDelete('sections', lastIdx);
        this.sections.pop();
        delete this.sectionTexts[lastIdx];
        this.expandedSections.delete(lastIdx);
        this.renderNovel();
        this.updateStats();
        this.toast('Last section removed');
    }

    collapseAll() {
        this.expandedSections.clear();
        this.editingSectionIdx = null;
        this.renderNovel();
    }

    expandAll() {
        for (let i = 0; i < this.sections.length; i++) {
            this.expandedSections.add(i);
        }
        this.renderNovel();
    }

    scrollToLatest() {
        const out = document.getElementById('novelOutput');
        out.scrollTop = out.scrollHeight;
    }

    /* ================================================================
       CAST GALLERY & IMAGE MANAGEMENT
       ================================================================ */

    setCastFilter(filter) {
        this.castFilter = filter;
        document.querySelectorAll('.filter-pills .pill').forEach((p) => {
            p.classList.toggle('active', p.dataset.filter === filter);
        });
        this.renderCast();
    }

    renderCast() {
        const grid = document.getElementById('castGrid');
        if (!grid) return;

        const query = (document.getElementById('castSearch')?.value || '').trim().toLowerCase();
        const cast = this.meta.cast || [];

        const filtered = cast.filter((c) => {
            if (this.castFilter === 'active' && !c.enabled) return false;
            if (this.castFilter === 'gallery' && c.enabled) return false;
            if (query) {
                const hay = `${c.name} ${c.tag || ''} ${c.profile || ''}`.toLowerCase();
                if (!hay.includes(query)) return false;
            }
            return true;
        });

        if (filtered.length === 0) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column:1/-1;min-height:240px">
                    <h3>${cast.length === 0 ? 'No Characters Yet' : 'No Matching Characters'}</h3>
                    <p>${cast.length === 0 ? 'Add your cast with portraits and profiles. Toggle each card ON/OFF to control what enters {{CAST}}.' : 'Try clearing your search or filter.'}</p>
                </div>`;
            return;
        }

        grid.innerHTML = filtered
            .map((c) => {
                const imgUrl = this.castImages[c.id];
                const initials = c.name
                    .split(/\s+/)
                    .slice(0, 2)
                    .map((w) => w[0] || '')
                    .join('')
                    .toUpperCase();

                const portraitHtml = imgUrl
                    ? `<img src="${imgUrl}" alt="${this.escapeAttr(c.name)}" loading="lazy">`
                    : `<div class="cast-portrait-empty"><div class="cast-initials">${this.escapeHtml(initials || '?')}</div><span>No portrait</span></div>`;

                return `
                    <div class="cast-card ${c.enabled ? 'in-prompt' : ''}">
                        <div class="cast-portrait" onclick="${imgUrl ? `app.openLightbox('${c.id}')` : `app.openCastEditor('${c.id}')`}">
                            ${portraitHtml}
                        </div>
                        <div class="cast-body">
                            <div>
                                <div class="cast-name">${this.escapeHtml(c.name)}</div>
                                ${c.tag ? `<div class="cast-tag">${this.escapeHtml(c.tag)}</div>` : ''}
                            </div>
                            <div class="cast-excerpt">${this.escapeHtml(c.profile || 'No profile notes yet.')}</div>
                            <div class="cast-footer">
                                <label class="switch-label">
                                    <input type="checkbox" ${c.enabled ? 'checked' : ''}
                                        onchange="app.toggleCastEnabled('${c.id}', this.checked)">
                                    <span>${c.enabled ? 'In Prompt' : 'Gallery Only'}</span>
                                </label>
                                <div class="toolbar-group">
                                    <button class="btn btn-ghost btn-sm" onclick="app.openCastEditor('${c.id}')">Edit</button>
                                    <button class="btn btn-ghost btn-sm" onclick="app.deleteCastMember('${c.id}')">Del</button>
                                </div>
                            </div>
                        </div>
                    </div>`;
            })
            .join('');
    }

    toggleCastEnabled(id, enabled) {
        const c = (this.meta.cast || []).find((x) => x.id === id);
        if (!c) return;
        c.enabled = enabled;
        this.saveMeta();
        this.renderCast();
        this.updateStats();
    }

    openCastEditor(id) {
        const modal = document.getElementById('castModal');
        modal.classList.remove('hidden');
        this._editorImageChanged = false;

        if (id) {
            const c = (this.meta.cast || []).find((x) => x.id === id);
            if (!c) return;
            document.getElementById('ceTitle').textContent = 'Edit Character';
            document.getElementById('ceId').value = c.id;
            document.getElementById('ceName').value = c.name || '';
            document.getElementById('ceTag').value = c.tag || '';
            document.getElementById('ceProfile').value = c.profile || '';
            document.getElementById('ceEnabled').checked = !!c.enabled;
            this.setEditorImagePreview(this.castImages[c.id] || null);
        } else {
            document.getElementById('ceTitle').textContent = 'Add Character';
            document.getElementById('ceId').value = '';
            document.getElementById('ceName').value = '';
            document.getElementById('ceTag').value = '';
            document.getElementById('ceProfile').value = '';
            document.getElementById('ceEnabled').checked = true;
            this.setEditorImagePreview(null);
        }
        document.getElementById('ceName').focus();
    }

    closeCastEditor() {
        document.getElementById('castModal').classList.add('hidden');
        document.getElementById('ceImageInput').value = '';
    }

    setEditorImagePreview(dataUrl) {
        this._editorImageDataUrl = dataUrl;
        const img = document.getElementById('ceImagePreview');
        const placeholder = document.getElementById('ceDropPlaceholder');
        const rmBtn = document.getElementById('ceRemoveImgBtn');

        if (dataUrl) {
            img.src = dataUrl;
            img.classList.remove('hidden');
            placeholder.classList.add('hidden');
            rmBtn.classList.remove('hidden');
        } else {
            img.src = '';
            img.classList.add('hidden');
            placeholder.classList.remove('hidden');
            rmBtn.classList.add('hidden');
        }
    }

    clearEditorImage() {
        this._editorImageChanged = true;
        this.setEditorImagePreview(null);
    }

    handleCastImageFile(event) {
        const file = event.target.files?.[0];
        if (file) this.processImageBlob(file);
    }

    setupCastDropAndPaste() {
        const dz = document.getElementById('ceDropzone');
        if (dz) {
            dz.addEventListener('dragover', (e) => {
                e.preventDefault();
                dz.classList.add('dragover');
            });
            dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
            dz.addEventListener('drop', (e) => {
                e.preventDefault();
                dz.classList.remove('dragover');
                const file = e.dataTransfer?.files?.[0];
                if (file && file.type.startsWith('image/')) {
                    this.processImageBlob(file);
                }
            });
        }

        document.addEventListener('paste', (e) => {
            const modal = document.getElementById('castModal');
            if (!modal || modal.classList.contains('hidden')) return;
            const items = e.clipboardData?.items || [];
            for (const item of items) {
                if (item.type && item.type.startsWith('image/')) {
                    e.preventDefault();
                    const blob = item.getAsFile();
                    if (blob) this.processImageBlob(blob);
                    break;
                }
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                this.closeLightbox();
                this.closeCastEditor();
            }
        });
    }

    processImageBlob(blob) {
        const reader = new FileReader();
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                const maxSide = 1280;
                let { width, height } = img;
                if (width > maxSide || height > maxSide) {
                    const scale = maxSide / Math.max(width, height);
                    width = Math.round(width * scale);
                    height = Math.round(height * scale);
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                canvas.getContext('2d').drawImage(img, 0, 0, width, height);
                const compressed = canvas.toDataURL('image/webp', 0.88);
                this._editorImageChanged = true;
                this.setEditorImagePreview(compressed);
                this.toast('Portrait loaded');
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(blob);
    }

    async saveCastMember() {
        const name = document.getElementById('ceName').value.trim();
        const tag = document.getElementById('ceTag').value.trim();
        const profile = document.getElementById('ceProfile').value.trim();
        const enabled = document.getElementById('ceEnabled').checked;

        if (!name) {
            this.toast('Character name is required');
            return;
        }

        const existingId = document.getElementById('ceId').value;
        const id = existingId || 'char_' + Date.now();
        if (!this.meta.cast) this.meta.cast = [];

        if (existingId) {
            const c = this.meta.cast.find((x) => x.id === existingId);
            if (c) Object.assign(c, { name, tag, profile, enabled, hasImage: !!this._editorImageDataUrl });
        } else {
            this.meta.cast.push({ id, name, tag, profile, enabled, hasImage: !!this._editorImageDataUrl });
        }

        if (this._editorImageChanged || !existingId) {
            if (this._editorImageDataUrl) {
                await this.idbPut('images', { id, dataUrl: this._editorImageDataUrl });
                this.castImages[id] = this._editorImageDataUrl;
            } else {
                await this.idbDelete('images', id);
                delete this.castImages[id];
            }
        }

        await this.saveMetaSync();
        this.closeCastEditor();
        this.renderCast();
        this.updateStats();
        this.toast('Character saved');
    }

    async deleteCastMember(id) {
        if (!this.confirmAction(`del_cast_${id}`, 'Tap Del again to remove character')) return;
        this.meta.cast = (this.meta.cast || []).filter((c) => c.id !== id);
        await this.idbDelete('images', id);
        delete this.castImages[id];
        await this.saveMetaSync();
        this.renderCast();
        this.updateStats();
        this.toast('Character removed');
    }

    openLightbox(id) {
        const c = (this.meta.cast || []).find((x) => x.id === id);
        const url = this.castImages[id];
        if (!c || !url) return;
        document.getElementById('lightboxImg').src = url;
        document.getElementById('lightboxName').textContent = c.name;
        document.getElementById('lightboxTag').textContent = c.tag || '';
        document.getElementById('lightbox').classList.remove('hidden');
    }

    closeLightbox() {
        document.getElementById('lightbox').classList.add('hidden');
    }

    /* ================================================================
       CONTEXT INJECTIONS & SLIDING WINDOW
       ================================================================ */

    renderRecentProseSelector() {
        const current = Number(this.meta.recentProseCount) || 0;
        document.querySelectorAll('#recentProseSelector .seg-btn').forEach((btn) => {
            btn.classList.toggle('active', Number(btn.dataset.val) === current);
        });
    }

    setRecentProseCount(val) {
        this.meta.recentProseCount = val;
        this.saveMeta();
        this.renderRecentProseSelector();
        this.updateStats();
    }

    renderInjections() {
        const container = document.getElementById('injectionsContainer');
        if (!container) return;
        const list = this.meta.contextInjections || [];

        if (list.length === 0) {
            container.innerHTML = '<p class="field-hint">No injections configured.</p>';
            return;
        }

        container.innerHTML = list
            .map((ci) => {
                const preview = ci.content.replace(/\s+/g, ' ').slice(0, 95);
                return `
                    <div class="injection-card ${ci.enabled ? 'enabled' : 'disabled'}">
                        <div class="injection-header">
                            <label class="switch-label">
                                <input type="checkbox" ${ci.enabled ? 'checked' : ''}
                                    onchange="app.toggleInjection('${ci.id}', this.checked)">
                                <strong>${this.escapeHtml(ci.name)}</strong>
                            </label>
                            <div class="toolbar-group">
                                <button class="btn btn-ghost btn-sm" onclick="app.showInjectionEditor('${ci.id}')">Edit</button>
                                <button class="btn btn-ghost btn-sm" onclick="app.deleteInjection('${ci.id}')">Del</button>
                            </div>
                        </div>
                        <div class="injection-preview">${this.escapeHtml(preview)}</div>
                    </div>`;
            })
            .join('');
    }

    toggleInjection(id, enabled) {
        const ci = (this.meta.contextInjections || []).find((x) => x.id === id);
        if (!ci) return;
        ci.enabled = enabled;
        this.saveMeta();
        this.renderInjections();
        this.updateStats();
    }

    showInjectionEditor(id) {
        const ed = document.getElementById('injectionEditor');
        ed.classList.remove('hidden');
        if (id) {
            const ci = (this.meta.contextInjections || []).find((x) => x.id === id);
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

    saveInjection() {
        const name = document.getElementById('ieName').value.trim();
        const content = document.getElementById('ieContent').value.trim();
        if (!name || !content) {
            this.toast('Name and content are required');
            return;
        }
        if (!this.meta.contextInjections) this.meta.contextInjections = [];
        const existingId = document.getElementById('ieId').value;

        if (existingId) {
            const ci = this.meta.contextInjections.find((x) => x.id === existingId);
            if (ci) Object.assign(ci, { name, content });
        } else {
            this.meta.contextInjections.push({ id: 'ci_' + Date.now(), name, content, enabled: true });
        }
        this.saveMeta();
        this.hideInjectionEditor();
        this.renderInjections();
        this.updateStats();
        this.toast('Injection saved');
    }

    deleteInjection(id) {
        this.meta.contextInjections = (this.meta.contextInjections || []).filter((x) => x.id !== id);
        this.saveMeta();
        this.renderInjections();
        this.updateStats();
        this.toast('Injection deleted');
    }

    /* ================================================================
       LIVE PREVIEW, STATS & RAW AI HANDOFF SPEC
       ================================================================ */

    async refreshPreview(kind) {
        const el = document.getElementById('contextPreview');
        el.classList.remove('hidden');

        if (kind === 'api') {
            const profile = this.getActiveProfile();
            const { systemText, userText } = await this.buildApiRequestParts();
            const lines = [
                `=== ACTIVE PROFILE ===`,
                profile ? `${profile.name} | ${this.providerLabel(profile.provider)} | ${profile.model} | SSE Stream` : 'None',
                `Params: temp=${this.meta.temperature}, topP=${this.meta.topP}, maxTokens=${this.meta.maxTokens}${this.meta.thinkingBudget !== '' ? `, thinkingBudget=${this.meta.thinkingBudget}` : ''}`,
            ];
            if (profile?.provider === 'aistudio') {
                lines.push(`Safety: ${JSON.stringify(this.buildGeminiSafetyArray())}`);
            }
            lines.push(
                ``,
                `=== NATIVE SYSTEM INSTRUCTION ===`,
                systemText || '(empty / sent inside user blueprint)',
                ``,
                `=== USER TURN CONTENT ===`,
                userText || '(empty)'
            );
            el.textContent = lines.join('\n');
            return;
        }

        el.textContent = await this.renderBlueprint(kind);
    }

    hidePreview() {
        document.getElementById('contextPreview').classList.add('hidden');
    }

    async updateStats() {
        const totalWords = this.sections.reduce((sum, s) => sum + s.wordCount, 0);
        document.getElementById('topbarStats').textContent = `${totalWords.toLocaleString()}w · §${this.sections.length}`;
        document.getElementById('statNovelWords').textContent = `${totalWords.toLocaleString()} words`;
        document.getElementById('statChapters').textContent = String(this.sections.length);

        const cast = this.meta.cast || [];
        const activeCast = cast.filter((c) => c.enabled).length;
        document.getElementById('statCastCount').textContent = `${activeCast} / ${cast.length}`;

        const promptText = await this.renderBlueprint('writer');
        const tok = Math.round(promptText.length / 4);
        document.getElementById('statWriterTokens').textContent = `~${tok.toLocaleString()} tok`;
    }

    buildHandoffSpec() {
        const activeCastNames = (this.meta.cast || [])
            .filter((c) => c.enabled)
            .map((c) => (c.tag ? `${c.name} (${c.tag})` : c.name));
        const activeInjections = (this.meta.contextInjections || [])
            .filter((ci) => ci.enabled)
            .map((ci) => `- ${ci.name}:\n${ci.content}`);
        const p = this.getActiveProfile();

        const parts = [
            `# NOVELFORGE STUDIO — WORKFLOW & FORMAT SPEC`,
            ``,
            `## 3-BRAIN PIPELINE`,
            `- Brain 1 (Master Brain): Plans 25–33% arc patches -> pasted into {{ARC_GOAL}}.`,
            `- Brain 2 (Director): Receives Director Packet -> outputs next scene direction -> pasted into {{DIRECTION}}.`,
            `- Brain 3 (Writer — Fresh Chat OR Direct SSE API): Uses Writer Prompt + System Instructions -> writes prose + appendable summary block inside markers -> auto-splits prose & appends summary.`,
            ``,
            `## CURRENT PROJECT STATUS`,
            `- Sections written: ${this.sections.length}`,
            `- Recent prose sliding window: Last ${this.meta.recentProseCount || 0} section(s)`,
            `- Active API Profile: ${p ? `${this.providerLabel(p.provider)} / ${p.model} (SSE)` : 'None'}`,
            `- Active Cast in Prompt (${activeCastNames.length}): ${activeCastNames.join(', ') || 'None'}`,
            `- Summary Auto-Split Markers: \`${this.meta.summaryStartMarker}\` ... \`${this.meta.summaryEndMarker}\``,
        ];

        if ((this.meta.handoffNotes || '').trim()) {
            parts.push(``, `## CUSTOM WORKFLOW NOTES`, this.meta.handoffNotes.trim());
        }

        if (activeInjections.length > 0) {
            parts.push(``, `## ENABLED CONTEXT INJECTIONS`, activeInjections.join('\n\n'));
        }

        parts.push(
            ``,
            `## WRITER PROMPT BLUEPRINT`,
            '```text',
            (this.meta.writerBlueprint || '').trim(),
            '```',
            ``,
            `## DIRECTOR PACKET BLUEPRINT`,
            '```text',
            (this.meta.directorBlueprint || '').trim(),
            '```'
        );

        return parts.join('\n');
    }

    toggleHandoffPreview() {
        const el = document.getElementById('handoffPreview');
        el.classList.toggle('hidden');
        if (!el.classList.contains('hidden')) {
            el.textContent = this.buildHandoffSpec();
        }
    }

    async copyHandoffSpec() {
        await this.copyText(this.buildHandoffSpec(), 'Raw AI Handoff Spec copied');
    }

    /* ================================================================
       EXPORT / IMPORT (Backwards-Compatible with v6/v7 JSON)
       ================================================================ */

    async exportNovel(format) {
        const all = await this.idbGetAll('sections');
        all.sort((a, b) => a.idx - b.idx);

        const text = all
            .map((s, i) => {
                if (format === 'md') {
                    let block = `## Section ${i + 1}\n`;
                    block += s.direction ? `> ${s.direction}\n\n` : `\n`;
                    return block + s.text;
                }
                let block = `=== Section ${i + 1} ===\n`;
                if (s.direction) block += `Direction: ${s.direction}\n`;
                return `${block}\n${s.text}`;
            })
            .join('\n\n---\n\n');

        const ext = format === 'md' ? 'md' : 'txt';
        this.downloadFile(`novelforge_novel.${ext}`, text, 'text/plain;charset=utf-8');
        this.toast(`Exported .${ext}`);
    }

    async exportAll(includeImages) {
        this.toast('Preparing backup...');
        const allSections = await this.idbGetAll('sections');
        allSections.sort((a, b) => a.idx - b.idx);

        const payload = {
            version: 8.1,
            ...this.meta,
            novelSections: allSections.map((s) => ({
                text: s.text,
                direction: s.direction,
                timestamp: s.timestamp,
            })),
        };

        if (includeImages) {
            payload.castImages = { ...this.castImages };
        }

        const name = includeImages ? 'novelforge_full_backup.json' : 'novelforge_text_backup.json';
        this.downloadFile(name, JSON.stringify(payload, null, 2), 'application/json');
        this.toast(includeImages ? 'Full backup exported' : 'Text backup exported');
    }

    importAll(event) {
        const file = event.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const imported = JSON.parse(e.target.result);
                const sections = imported.novelSections || [];
                const importedImages = imported.castImages || {};
                delete imported.novelSections;
                delete imported.castImages;

                this.meta = this.normalizeMeta(imported);
                await this.saveMetaSync();

                await this.idbClear('sections');
                this.sectionTexts = {};
                this.expandedSections.clear();
                if (sections.length > 0) {
                    await this.idbPutAllSections(sections);
                }

                if (Object.keys(importedImages).length > 0) {
                    await this.idbClear('images');
                    for (const [id, dataUrl] of Object.entries(importedImages)) {
                        await this.idbPut('images', { id, dataUrl });
                    }
                    await this.loadAllCastImages();
                }

                this.sections = await this.loadSectionHeaders();
                for (let i = Math.max(0, this.sections.length - 2); i < this.sections.length; i++) {
                    this.expandedSections.add(i);
                }

                this.initUI();
                this.toast(`Imported ${sections.length} sections`);
            } catch (err) {
                console.error('Import error:', err);
                this.toast('Invalid JSON backup');
            } finally {
                event.target.value = '';
            }
        };
        reader.readAsText(file);
    }

    async clearNovel() {
        if (!this.confirmAction('clear_novel', 'Tap again to clear Novel & Summary')) return;
        await this.idbClear('sections');
        this.sections = [];
        this.sectionTexts = {};
        this.expandedSections.clear();
        this.meta.rollingSummary = '';
        document.getElementById('rollingSummary').value = '';
        await this.saveMetaSync();
        this.renderNovel();
        this.updateStats();
        this.toast('Novel and summary cleared');
    }

    async clearAll() {
        if (!this.confirmAction('clear_all', 'Tap again to reset EVERYTHING')) return;
        await this.idbClear('sections');
        await this.idbClear('meta');
        await this.idbClear('images');
        this.meta = this.defaults();
        this.sections = [];
        this.sectionTexts = {};
        this.castImages = {};
        this.expandedSections.clear();
        await this.saveMetaSync();
        this.initUI();
        this.toast('Workspace reset');
    }

    /* ================================================================
       UTILITIES
       ================================================================ */

    countWords(str) {
        const t = (str || '').trim();
        return t ? t.split(/\s+/).length : 0;
    }

    escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    escapeAttr(str) {
        return this.escapeHtml(str).replace(/"/g, '&quot;');
    }

    parseMd(text) {
        return this.escapeHtml(text)
            .split(/\n{2,}/)
            .map((para) => {
                let p = para.trim();
                if (!p) return '';
                if (/^---+$/.test(p)) return '<hr>';
                p = p.replace(/\*\*\*(.*?)\*\*\*/g, '<strong><em>$1</em></strong>');
                p = p.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
                p = p.replace(/\*(.*?)\*/g, '<em>$1</em>');
                p = p.replace(/\n/g, '<br>');
                return `<p>${p}</p>`;
            })
            .join('');
    }

    async copyText(text, successMsg) {
        try {
            await navigator.clipboard.writeText(text);
            this.toast(successMsg);
        } catch {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            this.toast(successMsg);
        }
    }

    downloadFile(name, content, type) {
        const blob = new Blob([content], { type });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        URL.revokeObjectURL(a.href);
    }

    confirmAction(key, promptMsg) {
        if (!this._confirmFlags[key]) {
            this._confirmFlags[key] = true;
            this.toast(promptMsg);
            setTimeout(() => {
                this._confirmFlags[key] = false;
            }, 3000);
            return false;
        }
        this._confirmFlags[key] = false;
        return true;
    }

    toast(msg) {
        const el = document.createElement('div');
        el.className = 'toast';
        el.textContent = msg;
        document.body.appendChild(el);
        requestAnimationFrame(() => el.classList.add('visible'));
        setTimeout(() => {
            el.classList.remove('visible');
            setTimeout(() => el.remove(), 220);
        }, 2200);
    }
}

const app = new NovelStudioApp();
