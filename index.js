(() => {
    'use strict';

    const EXT_KEY = 'keep-notes';
    const SCHEMA_VERSION = 1;
    const DRAWER_ID = 'keep-notes-drawer';
    const MENU_BTN_ID = 'keep-notes-menu-btn';
    const DEFAULT_COLOR = '#4f6d7a';

    const PRESET_COLORS = [
        { label: 'Default', value: '' },
        { label: 'Slate', value: '#4f6d7a' },
        { label: 'Coral', value: '#c85a53' },
        { label: 'Amber', value: '#c98a3b' },
        { label: 'Olive', value: '#6f8f4b' },
        { label: 'Teal', value: '#3f8f8b' },
        { label: 'Indigo', value: '#5c6bc0' },
        { label: 'Plum', value: '#8e5a9b' },
        { label: 'Rose', value: '#b85c82' },
    ];

    const DEFAULT_SETTINGS = {
        entries: [],
        viewMode: 'cards',         // 'cards' | 'list'
        displayMode: 'side-right', // 'side-left' | 'side-right' | 'popup' | 'bottom'
        closeOnPaste: false,
        lastExportAt: null,
        unsyncedStats: {
            added: 0,
            edited: 0,
            deleted: 0,
        },
    };

    // Runtime UI state
    const ui = {
        isOpen: false,
        activeScreen: 'list', // 'list' | 'editor' | 'settings'
        showLabels: false,
        selectedLabel: null,  // null = All
        searchQuery: '',
        editingId: null,      // null = new entry
        draftLabels: [],
        draftColor: DEFAULT_COLOR,
        draftPinned: false,
    };

    let drawerEl = null;
    let bottomObserver = null;
    let bottomListenersBound = false;

    /* ---------------- Helpers ---------------- */

    function getContext() {
        return SillyTavern.getContext();
    }

    function getSettings() {
        const ctx = getContext();
        const store = ctx.extensionSettings;

        if (!store[EXT_KEY] || typeof store[EXT_KEY] !== 'object') {
            store[EXT_KEY] = structuredClone(DEFAULT_SETTINGS);
        }

        const s = store[EXT_KEY];
        if (!Array.isArray(s.entries)) s.entries = [];
        for (const entry of s.entries) {
            if (entry && typeof entry.pinned !== 'boolean') {
                entry.pinned = false;
            }
        }
        if (s.viewMode !== 'cards' && s.viewMode !== 'list') s.viewMode = 'cards';
        if (!['side-left', 'side-right', 'popup', 'bottom'].includes(s.displayMode)) {
            s.displayMode = 'side-right';
        }
        if (typeof s.closeOnPaste !== 'boolean') s.closeOnPaste = false;
        if (s.lastExportAt !== null && typeof s.lastExportAt !== 'number') s.lastExportAt = null;
        if (!s.unsyncedStats || typeof s.unsyncedStats !== 'object') {
            s.unsyncedStats = { added: 0, edited: 0, deleted: 0 };
        }
        for (const k of ['added', 'edited', 'deleted']) {
            if (typeof s.unsyncedStats[k] !== 'number' || s.unsyncedStats[k] < 0) {
                s.unsyncedStats[k] = 0;
            }
        }
        return s;
    }

    function saveSettings() {
        const ctx = getContext();
        if (typeof ctx.saveSettingsDebounced === 'function') {
            ctx.saveSettingsDebounced();
        }
    }

    function makeId() {
        // Safe fallback for non-HTTPS LAN access on Android (e.g. http://192.168.x.x)
        if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
            try {
                return globalThis.crypto.randomUUID();
            } catch {
                // fallback below
            }
        }
        return `kn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function sanitizeColor(value) {
        if (typeof value !== 'string') return '';
        const trimmed = value.trim();
        if (!trimmed) return '';
        if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
        if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.test(trimmed)) {
            return trimmed;
        }
        return '';
    }

    function hexToRgba(color, alpha) {
        const clean = sanitizeColor(color);
        if (!clean) return '';
        if (clean.startsWith('#')) {
            let hex = clean.slice(1);
            if (hex.length === 3) {
                hex = hex.split('').map(c => c + c).join('');
            }
            if (hex.length === 6 || hex.length === 8) {
                const r = parseInt(hex.slice(0, 2), 16);
                const g = parseInt(hex.slice(2, 4), 16);
                const b = parseInt(hex.slice(4, 6), 16);
                return `rgba(${r}, ${g}, ${b}, ${alpha})`;
            }
        }
        const m = clean.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i);
        if (m) {
            return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})`;
        }
        return '';
    }

    function getTotalUnsynced(settings) {
        const u = settings.unsyncedStats;
        return (u.added || 0) + (u.edited || 0) + (u.deleted || 0);
    }

    function formatUnsyncedSummary(settings) {
        const { added, edited, deleted } = settings.unsyncedStats;
        const parts = [];
        if (added > 0) parts.push(`${added} added`);
        if (edited > 0) parts.push(`${edited} edited`);
        if (deleted > 0) parts.push(`${deleted} deleted`);
        if (parts.length === 0) return 'No unsynced changes since last export.';
        return `${parts.join(', ')} since last export.`;
    }

    function formatTimestamp(ts) {
        if (!ts) return 'Never';
        try {
            return new Date(ts).toLocaleString();
        } catch {
            return 'Unknown';
        }
    }

    function getAllLabels(entries) {
        const map = new Map();
        for (const entry of entries) {
            if (!Array.isArray(entry.labels)) continue;
            for (const raw of entry.labels) {
                const label = String(raw).trim();
                if (!label) continue;
                map.set(label, (map.get(label) || 0) + 1);
            }
        }
        return Array.from(map.entries())
            .sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
    }

    function normalizeLabels(labels) {
        if (!Array.isArray(labels)) return [];
        const seen = new Set();
        const out = [];
        for (const raw of labels) {
            const cleaned = String(raw ?? '').trim();
            if (!cleaned) continue;
            const key = cleaned.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(cleaned);
        }
        return out;
    }

    function notify(type, message) {
        const toast = globalThis.toastr;
        if (toast && typeof toast[type] === 'function') {
            toast[type](message, 'Keep Notes');
        }
    }

    function isMobileViewport() {
        return window.matchMedia('(max-width: 768px)').matches;
    }

    /* ---------------- Bottom Sheet Positioning ---------------- */

    function updateBottomSheetOffset() {
        if (!drawerEl || !ui.isOpen) return;
        const { displayMode } = getSettings();
        if (displayMode !== 'bottom') return;

        const formEl =
            document.getElementById('form_sheld') ||
            document.getElementById('send_form');

        let offset = 76; // fallback if form is temporarily unavailable
        if (formEl) {
            const rect = formEl.getBoundingClientRect();
            const style = window.getComputedStyle(formEl);
            if (style.display !== 'none' && style.visibility !== 'hidden' && rect.height > 0) {
                const viewportBottom = window.innerHeight;
                const measured = Math.round(viewportBottom - rect.top);
                if (measured >= 0 && measured < viewportBottom * 0.85) {
                    offset = measured;
                }
            }
        }

        drawerEl.style.setProperty('--kn-bottom-offset', `${offset}px`);
    }

    function ensureBottomSheetTracking() {
        if (bottomListenersBound) return;
        bottomListenersBound = true;

        const onMeasure = () => {
            if (ui.isOpen && getSettings().displayMode === 'bottom') {
                requestAnimationFrame(updateBottomSheetOffset);
            }
        };

        window.addEventListener('resize', onMeasure, { passive: true });
        window.addEventListener('orientationchange', onMeasure, { passive: true });
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', onMeasure, { passive: true });
            window.visualViewport.addEventListener('scroll', onMeasure, { passive: true });
        }

        document.addEventListener('input', (evt) => {
            if (evt.target && evt.target.id === 'send_textarea') {
                onMeasure();
            }
        }, { passive: true });

        if (globalThis.ResizeObserver) {
            bottomObserver = new ResizeObserver(onMeasure);
            for (const id of ['form_sheld', 'send_form']) {
                const el = document.getElementById(id);
                if (el) bottomObserver.observe(el);
            }
        }
    }

    /* ---------------- Dialogs ---------------- */

    async function confirmAction(htmlMessage, title = 'Keep Notes') {
        const ctx = getContext();
        if (ctx.callGenericPopup && ctx.POPUP_TYPE) {
            const result = await ctx.callGenericPopup(
                `<div class="kn-dialog-body"><strong>${escapeHtml(title)}</strong><p>${htmlMessage}</p></div>`,
                ctx.POPUP_TYPE.CONFIRM,
                '',
                { okButton: 'Confirm', cancelButton: 'Cancel' },
            );
            return Boolean(result);
        }
        const plain = htmlMessage.replace(/<[^>]+>/g, '');
        return window.confirm(`${title}\n\n${plain}`);
    }

    async function chooseImportMode(incomingCount, existingCount) {
        const ctx = getContext();
        if (ctx.callGenericPopup && ctx.POPUP_TYPE && ctx.POPUP_RESULT) {
            const content = `
                <div class="kn-dialog-body">
                    <h3 style="margin:0 0 8px 0;">Import Notes</h3>
                    <p style="margin:0 0 8px 0;">Found <strong>${incomingCount}</strong> note(s) in this file. You currently have <strong>${existingCount}</strong> note(s) on this device.</p>
                    <p style="margin:0; font-size:0.9em; opacity:0.85;">
                        <strong>Merge</strong> keeps local notes, adds new ones, and updates matching IDs if the imported copy is newer.<br>
                        <strong>Replace</strong> overwrites your current list with the imported file.
                    </p>
                </div>
            `;
            const res = await ctx.callGenericPopup(content, ctx.POPUP_TYPE.CONFIRM, '', {
                okButton: 'Merge',
                cancelButton: 'Cancel',
                customButtons: [
                    { text: 'Replace', result: 2, classes: ['redWarningBG'] },
                ],
            });
            if (res === ctx.POPUP_RESULT.AFFIRMATIVE || res === true || res === 1) return 'merge';
            if (res === 2) return 'replace';
            return 'cancel';
        }

        const merge = window.confirm(
            `Found ${incomingCount} note(s).\n\nClick OK to MERGE with existing notes (${existingCount}), or Cancel to stop.`,
        );
        return merge ? 'merge' : 'cancel';
    }

    /* ---------------- Core Actions ---------------- */

    function openDrawer() {
        ensureDrawer();
        ensureBottomSheetTracking();
        ui.isOpen = true;
        applyDisplayMode();
        drawerEl.classList.add('kn-open');
        updateBottomSheetOffset();
        render();
    }

    function closeDrawer() {
        if (!drawerEl) return;
        ui.isOpen = false;
        drawerEl.classList.remove('kn-open');
    }

    function toggleDrawer() {
        if (ui.isOpen) closeDrawer();
        else openDrawer();
    }

    function applyDisplayMode() {
        if (!drawerEl) return;
        const { displayMode } = getSettings();
        drawerEl.classList.remove(
            'kn-mode-side-left',
            'kn-mode-side-right',
            'kn-mode-popup',
            'kn-mode-bottom',
        );
        drawerEl.classList.add(`kn-mode-${displayMode}`);
        if (displayMode === 'bottom') {
            updateBottomSheetOffset();
        }
    }

    function pasteEntryToChat(entry) {
        const textarea = document.getElementById('send_textarea');
        if (!textarea) {
            notify('error', 'Could not find the chatbox (#send_textarea).');
            return;
        }

        const snippet = String(entry.body ?? '');
        const existing = textarea.value;

        let nextValue;
        if (existing.trim().length === 0) {
            nextValue = snippet;
        } else if (/\r?\n\s*\r?\n$/.test(existing)) {
            nextValue = existing + snippet;
        } else if (/\r?\n$/.test(existing)) {
            nextValue = existing + '\n' + snippet;
        } else {
            nextValue = existing + '\n\n' + snippet;
        }

        textarea.value = nextValue;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));

        const settings = getSettings();
        if (settings.closeOnPaste) {
            closeDrawer();
            textarea.focus();
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        } else {
            if (!isMobileViewport()) {
                textarea.focus();
                textarea.setSelectionRange(textarea.value.length, textarea.value.length);
            }
            // Reposition bottom sheet after chatbox grows
            requestAnimationFrame(updateBottomSheetOffset);
        }

        notify('success', `Pasted "${entry.title || 'Untitled'}"`);
    }

    function togglePinEntry(entryId) {
        const settings = getSettings();
        const entry = settings.entries.find(e => e.id === entryId);
        if (!entry) return;

        entry.pinned = !entry.pinned;
        entry.updatedAt = Date.now();
        settings.unsyncedStats.edited += 1;

        saveSettings();
        render();
        notify('info', entry.pinned ? 'Note pinned.' : 'Note unpinned.');
    }

    function startNewEntry() {
        ui.editingId = null;
        ui.draftLabels = ui.selectedLabel ? [ui.selectedLabel] : [];
        ui.draftColor = DEFAULT_COLOR;
        ui.draftPinned = false;
        ui.activeScreen = 'editor';
        render();
    }

    function startEditEntry(entryId) {
        const entry = getSettings().entries.find(e => e.id === entryId);
        if (!entry) return;
        ui.editingId = entry.id;
        ui.draftLabels = [...normalizeLabels(entry.labels)];
        ui.draftColor = sanitizeColor(entry.color) || '';
        ui.draftPinned = Boolean(entry.pinned);
        ui.activeScreen = 'editor';
        render();
    }

    async function deleteEntry(entryId) {
        const settings = getSettings();
        const idx = settings.entries.findIndex(e => e.id === entryId);
        if (idx === -1) return;

        const entry = settings.entries[idx];
        const title = escapeHtml(entry.title || 'Untitled note');
        const confirmed = await confirmAction(`Delete <strong>${title}</strong>? This cannot be undone.`, 'Delete Note');
        if (!confirmed) return;

        settings.entries.splice(idx, 1);
        settings.unsyncedStats.deleted += 1;

        if (ui.selectedLabel) {
            const stillExists = settings.entries.some(e =>
                Array.isArray(e.labels) && e.labels.includes(ui.selectedLabel),
            );
            if (!stillExists) ui.selectedLabel = null;
        }

        saveSettings();
        render();
        notify('info', 'Note deleted.');
    }

    function saveEditorForm() {
        const titleInput = drawerEl.querySelector('#kn-edit-title');
        const bodyInput = drawerEl.querySelector('#kn-edit-body');
        const labelInput = drawerEl.querySelector('#kn-edit-label-input');
        const pinnedInput = drawerEl.querySelector('#kn-edit-pinned');

        if (labelInput && labelInput.value.trim()) {
            addDraftLabel(labelInput.value);
            labelInput.value = '';
        }

        const title = (titleInput?.value ?? '').trim();
        const body = bodyInput?.value ?? '';
        const pinned = Boolean(pinnedInput?.checked);

        if (!title && !body.trim()) {
            notify('warning', 'Please enter a title or some text.');
            return;
        }

        const settings = getSettings();
        const now = Date.now();
        const color = sanitizeColor(ui.draftColor);
        const labels = normalizeLabels(ui.draftLabels);

        if (ui.editingId) {
            const existing = settings.entries.find(e => e.id === ui.editingId);
            if (existing) {
                existing.title = title;
                existing.body = body;
                existing.labels = labels;
                existing.color = color;
                existing.pinned = pinned;
                existing.updatedAt = now;
                settings.unsyncedStats.edited += 1;
            }
        } else {
            settings.entries.unshift({
                id: makeId(),
                title,
                body,
                labels,
                color,
                pinned,
                createdAt: now,
                updatedAt: now,
            });
            settings.unsyncedStats.added += 1;
        }

        saveSettings();
        ui.activeScreen = 'list';
        ui.editingId = null;
        render();
        notify('success', 'Note saved.');
    }

    function addDraftLabel(raw) {
        const parts = String(raw ?? '').split(',').map(p => p.trim()).filter(Boolean);
        for (const p of parts) {
            const exists = ui.draftLabels.some(l => l.toLowerCase() === p.toLowerCase());
            if (!exists) ui.draftLabels.push(p);
        }
    }

    /* ---------------- Import / Export ---------------- */

    function exportNotesJson() {
        const settings = getSettings();
        const now = Date.now();
        const dateStamp = new Date(now).toISOString().slice(0, 10);

        const payload = {
            extension: EXT_KEY,
            schemaVersion: SCHEMA_VERSION,
            exportedAt: now,
            entries: settings.entries,
        };

        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `keep-notes-${dateStamp}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);

        settings.lastExportAt = now;
        settings.unsyncedStats = { added: 0, edited: 0, deleted: 0 };
        saveSettings();
        render();
        notify('success', `Exported ${settings.entries.length} note(s).`);
    }

    function sanitizeImportedEntry(raw) {
        if (!raw || typeof raw !== 'object') return null;
        const title = typeof raw.title === 'string' ? raw.title.trim() : '';
        const body = typeof raw.body === 'string' ? raw.body : '';
        if (!title && !body.trim()) return null;

        const now = Date.now();
        const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now;
        const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;

        return {
            id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeId(),
            title,
            body,
            labels: normalizeLabels(raw.labels),
            color: sanitizeColor(raw.color),
            pinned: Boolean(raw.pinned),
            createdAt,
            updatedAt,
        };
    }

    async function handleImportFile(file) {
        if (!file) return;
        let parsed;
        try {
            const text = await file.text();
            parsed = JSON.parse(text);
        } catch {
            notify('error', 'Invalid JSON file.');
            return;
        }

        const rawList = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.entries)
                ? parsed.entries
                : null;

        if (!rawList) {
            notify('error', 'This JSON file does not contain a valid notes list.');
            return;
        }

        const validEntries = rawList.map(sanitizeImportedEntry).filter(Boolean);
        if (validEntries.length === 0 && rawList.length > 0) {
            notify('error', 'No valid notes were found in this file.');
            return;
        }

        const settings = getSettings();
        const mode = await chooseImportMode(validEntries.length, settings.entries.length);
        if (mode === 'cancel') return;

        if (mode === 'replace') {
            settings.entries = validEntries;
            settings.unsyncedStats = { added: 0, edited: 0, deleted: 0 };
            if (typeof parsed?.exportedAt === 'number') {
                settings.lastExportAt = parsed.exportedAt;
            }
            ui.selectedLabel = null;
            saveSettings();
            render();
            notify('success', `Replaced list with ${validEntries.length} note(s).`);
            return;
        }

        // Merge
        const map = new Map(settings.entries.map(e => [e.id, e]));
        let addedCount = 0;
        let updatedCount = 0;

        for (const incoming of validEntries) {
            const existing = map.get(incoming.id);
            if (!existing) {
                map.set(incoming.id, incoming);
                addedCount += 1;
            } else if ((incoming.updatedAt || 0) > (existing.updatedAt || 0)) {
                map.set(incoming.id, incoming);
                updatedCount += 1;
            }
        }

        settings.entries = Array.from(map.values())
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

        if (addedCount > 0) settings.unsyncedStats.added += addedCount;
        if (updatedCount > 0) settings.unsyncedStats.edited += updatedCount;

        saveSettings();
        render();
        notify('success', `Merged: ${addedCount} added, ${updatedCount} updated.`);
    }

    /* ---------------- Filtering ---------------- */

    function getFilteredEntries(settings) {
        const q = ui.searchQuery.trim().toLowerCase();
        return settings.entries.filter(entry => {
            if (ui.selectedLabel) {
                if (!Array.isArray(entry.labels) || !entry.labels.includes(ui.selectedLabel)) {
                    return false;
                }
            }
            if (q) {
                const haystackTitle = String(entry.title ?? '').toLowerCase();
                const haystackBody = String(entry.body ?? '').toLowerCase();
                const haystackLabels = Array.isArray(entry.labels)
                    ? entry.labels.join(' ').toLowerCase()
                    : '';
                if (!haystackTitle.includes(q) && !haystackBody.includes(q) && !haystackLabels.includes(q)) {
                    return false;
                }
            }
            return true;
        });
    }

    /* ---------------- Rendering ---------------- */

    function ensureDrawer() {
        if (drawerEl && document.body.contains(drawerEl)) return drawerEl;

        const existing = document.getElementById(DRAWER_ID);
        if (existing) {
            drawerEl = existing;
            return drawerEl;
        }

        drawerEl = document.createElement('aside');
        drawerEl.id = DRAWER_ID;
        drawerEl.setAttribute('aria-label', 'Keep Notes Drawer');
        drawerEl.innerHTML = `
            <div class="kn-header">
                <div class="kn-header-title">
                    <i class="fa-solid fa-note-sticky"></i>
                    <span id="kn-header-label">Keep Notes</span>
                </div>
                <div class="kn-header-actions">
                    <button type="button" class="kn-icon-btn" id="kn-view-toggle" title="Toggle Card / List View">
                        <i class="fa-solid fa-list"></i>
                    </button>
                    <button type="button" class="kn-icon-btn" id="kn-settings-toggle" title="Settings & Sync">
                        <i class="fa-solid fa-gear"></i>
                        <span class="kn-badge" id="kn-unsynced-badge" hidden>0</span>
                    </button>
                    <button type="button" class="kn-icon-btn" id="kn-close-btn" title="Close">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>
            <div class="kn-body" id="kn-body"></div>
            <div class="kn-popup-footer">
                <button type="button" class="menu_button kn-ok-btn" id="kn-ok-btn">OK</button>
            </div>
            <input type="file" id="kn-import-file" accept=".json,application/json" hidden>
        `;

        document.body.appendChild(drawerEl);
        bindStaticDrawerEvents();
        applyDisplayMode();
        return drawerEl;
    }

    function bindStaticDrawerEvents() {
        drawerEl.querySelector('#kn-close-btn').addEventListener('click', closeDrawer);
        drawerEl.querySelector('#kn-ok-btn').addEventListener('click', closeDrawer);

        drawerEl.querySelector('#kn-view-toggle').addEventListener('click', () => {
            const settings = getSettings();
            settings.viewMode = settings.viewMode === 'cards' ? 'list' : 'cards';
            saveSettings();
            if (ui.activeScreen !== 'list') ui.activeScreen = 'list';
            render();
        });

        drawerEl.querySelector('#kn-settings-toggle').addEventListener('click', () => {
            ui.activeScreen = ui.activeScreen === 'settings' ? 'list' : 'settings';
            render();
        });

        const fileInput = drawerEl.querySelector('#kn-import-file');
        fileInput.addEventListener('change', async (evt) => {
            const file = evt.target.files?.[0];
            evt.target.value = '';
            if (file) await handleImportFile(file);
        });
    }

    function updateHeader() {
        const settings = getSettings();
        const headerLabel = drawerEl.querySelector('#kn-header-label');
        const viewBtn = drawerEl.querySelector('#kn-view-toggle');
        const settingsBtn = drawerEl.querySelector('#kn-settings-toggle');
        const badge = drawerEl.querySelector('#kn-unsynced-badge');

        if (ui.activeScreen === 'editor') {
            headerLabel.textContent = ui.editingId ? 'Edit Note' : 'New Note';
        } else if (ui.activeScreen === 'settings') {
            headerLabel.textContent = 'Settings & Sync';
        } else {
            headerLabel.textContent = 'Keep Notes';
        }

        const isListView = settings.viewMode === 'list';
        viewBtn.innerHTML = isListView
            ? '<i class="fa-solid fa-table-cells-large"></i>'
            : '<i class="fa-solid fa-list"></i>';
        viewBtn.title = isListView ? 'Switch to Card View' : 'Switch to List View';
        viewBtn.classList.toggle('kn-active', ui.activeScreen === 'list');
        settingsBtn.classList.toggle('kn-active', ui.activeScreen === 'settings');

        const unsyncedTotal = getTotalUnsynced(settings);
        if (unsyncedTotal > 0) {
            badge.textContent = unsyncedTotal > 99 ? '99+' : String(unsyncedTotal);
            badge.hidden = false;
        } else {
            badge.hidden = true;
        }
    }

    function render() {
        if (!drawerEl) return;
        updateHeader();

        const bodyEl = drawerEl.querySelector('#kn-body');
        if (ui.activeScreen === 'editor') {
            renderEditor(bodyEl);
        } else if (ui.activeScreen === 'settings') {
            renderSettings(bodyEl);
        } else {
            renderListScreen(bodyEl);
        }
    }

    function buildEntryHtml(entry, viewMode) {
        const color = sanitizeColor(entry.color);
        const tint = hexToRgba(color, 0.16);
        const styleAttr = color
            ? `style="--kn-accent:${escapeHtml(color)};--kn-tint:${escapeHtml(tint || 'transparent')};"`
            : '';
        const titleHtml = escapeHtml(entry.title || 'Untitled');
        const bodyHtml = escapeHtml(entry.body || '');
        const isPinned = Boolean(entry.pinned);
        const pinTitle = isPinned ? 'Unpin note' : 'Pin note';
        const labelsHtml = Array.isArray(entry.labels) && entry.labels.length > 0
            ? `<div class="kn-card-labels">${entry.labels.map(l => `<span class="kn-chip">${escapeHtml(l)}</span>`).join('')}</div>`
            : '';

        if (viewMode === 'list') {
            return `
                <div class="kn-item kn-item-list ${color ? 'kn-has-color' : ''} ${isPinned ? 'kn-is-pinned' : ''}" data-id="${escapeHtml(entry.id)}" ${styleAttr}>
                    <div class="kn-list-top">
                        <button type="button" class="kn-pin-btn ${isPinned ? 'kn-pinned' : ''}" data-action="pin" title="${pinTitle}" aria-label="${pinTitle}">
                            <i class="fa-solid fa-thumbtack"></i>
                        </button>
                        <div class="kn-item-list-title" title="${titleHtml}">${titleHtml}</div>
                    </div>
                    <div class="kn-item-actions">
                        <button type="button" class="menu_button kn-act-btn kn-act-paste" data-action="paste" title="Paste to chatbox">
                            <i class="fa-solid fa-paste"></i><span>Paste</span>
                        </button>
                        <button type="button" class="menu_button kn-act-btn" data-action="edit" title="Edit">
                            <i class="fa-solid fa-pen"></i><span>Edit</span>
                        </button>
                        <button type="button" class="menu_button kn-act-btn kn-act-delete" data-action="delete" title="Delete">
                            <i class="fa-solid fa-trash"></i><span>Delete</span>
                        </button>
                    </div>
                </div>
            `;
        }

        return `
            <div class="kn-item kn-item-card ${color ? 'kn-has-color' : ''} ${isPinned ? 'kn-is-pinned' : ''}" data-id="${escapeHtml(entry.id)}" ${styleAttr}>
                <div class="kn-card-header">
                    <div class="kn-card-title">${titleHtml}</div>
                    <button type="button" class="kn-pin-btn ${isPinned ? 'kn-pinned' : ''}" data-action="pin" title="${pinTitle}" aria-label="${pinTitle}">
                        <i class="fa-solid fa-thumbtack"></i>
                    </button>
                </div>
                ${bodyHtml ? `<div class="kn-card-preview">${bodyHtml}</div>` : ''}
                ${labelsHtml}
                <div class="kn-item-actions">
                    <button type="button" class="menu_button kn-act-btn kn-act-paste" data-action="paste" title="Paste to chatbox">
                        <i class="fa-solid fa-paste"></i><span>Paste</span>
                    </button>
                    <button type="button" class="menu_button kn-act-btn" data-action="edit" title="Edit">
                        <i class="fa-solid fa-pen"></i><span>Edit</span>
                    </button>
                    <button type="button" class="menu_button kn-act-btn kn-act-delete" data-action="delete" title="Delete">
                        <i class="fa-solid fa-trash"></i><span>Delete</span>
                    </button>
                </div>
            </div>
        `;
    }

    function renderListScreen(container) {
        const settings = getSettings();
        const allLabels = getAllLabels(settings.entries);

        container.innerHTML = `
            <div class="kn-toolbar">
                <div class="kn-toolbar-row">
                    <button type="button" class="menu_button kn-util-btn ${ui.showLabels ? 'kn-util-active' : ''}" id="kn-toggle-labels">
                        <i class="fa-solid fa-tags"></i>
                        <span>${ui.showLabels ? 'Hide labels' : 'Show labels'}</span>
                    </button>
                    <button type="button" class="menu_button kn-util-btn kn-primary-btn" id="kn-new-btn">
                        <i class="fa-solid fa-plus"></i>
                        <span>New</span>
                    </button>
                </div>
                <div class="kn-search-wrap">
                    <i class="fa-solid fa-magnifying-glass kn-search-icon"></i>
                    <input type="text" id="kn-search-input" class="text_pole kn-search-input" placeholder="Search title or contents..." value="${escapeHtml(ui.searchQuery)}">
                    <button type="button" class="kn-search-clear" id="kn-search-clear" title="Clear search" ${ui.searchQuery ? '' : 'hidden'}>
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
                <div class="kn-labels-bar ${ui.showLabels ? '' : 'kn-hidden'}" id="kn-labels-bar"></div>
            </div>
            <div class="kn-entries-container" id="kn-entries-container"></div>
        `;

        const labelsBar = container.querySelector('#kn-labels-bar');
        const entriesContainer = container.querySelector('#kn-entries-container');
        const searchInput = container.querySelector('#kn-search-input');
        const searchClear = container.querySelector('#kn-search-clear');

        const populateLabels = () => {
            if (allLabels.length === 0) {
                labelsBar.innerHTML = '<span class="kn-muted">No labels yet. Add labels inside any note.</span>';
                return;
            }
            const chips = [
                `<button type="button" class="kn-label-pill ${ui.selectedLabel === null ? 'kn-pill-active' : ''}" data-label="">All (${settings.entries.length})</button>`,
                ...allLabels.map(([name, count]) =>
                    `<button type="button" class="kn-label-pill ${ui.selectedLabel === name ? 'kn-pill-active' : ''}" data-label="${escapeHtml(name)}">${escapeHtml(name)} (${count})</button>`,
                ),
            ];
            labelsBar.innerHTML = chips.join('');
            labelsBar.querySelectorAll('.kn-label-pill').forEach(btn => {
                btn.addEventListener('click', () => {
                    const label = btn.getAttribute('data-label') || null;
                    ui.selectedLabel = ui.selectedLabel === label ? null : label;
                    renderListScreen(container);
                });
            });
        };

        const populateEntries = () => {
            const list = getFilteredEntries(settings);
            if (settings.entries.length === 0) {
                entriesContainer.innerHTML = `
                    <div class="kn-empty">
                        <i class="fa-regular fa-note-sticky"></i>
                        <p>No boilerplate notes yet.</p>
                        <p class="kn-muted">Click <strong>+ New</strong> to add your first note.</p>
                    </div>
                `;
                return;
            }
            if (list.length === 0) {
                entriesContainer.innerHTML = `
                    <div class="kn-empty">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <p>No matching notes found.</p>
                    </div>
                `;
                return;
            }

            const viewClass = settings.viewMode === 'cards' ? 'kn-view-cards' : 'kn-view-list';
            const pinned = list.filter(e => Boolean(e.pinned));
            const others = list.filter(e => !e.pinned);

            const parts = [];
            if (pinned.length > 0) {
                parts.push(`<div class="kn-section-label"><i class="fa-solid fa-thumbtack"></i> Pinned</div>`);
                parts.push(`<div class="${viewClass}">${pinned.map(e => buildEntryHtml(e, settings.viewMode)).join('')}</div>`);
            }
            if (others.length > 0) {
                if (pinned.length > 0) {
                    parts.push(`<div class="kn-section-label">Others</div>`);
                }
                parts.push(`<div class="${viewClass}">${others.map(e => buildEntryHtml(e, settings.viewMode)).join('')}</div>`);
            }

            entriesContainer.innerHTML = parts.join('');

            entriesContainer.querySelectorAll('.kn-item').forEach(card => {
                const id = card.getAttribute('data-id');
                card.querySelector('[data-action="pin"]').addEventListener('click', () => {
                    togglePinEntry(id);
                });
                card.querySelector('[data-action="paste"]').addEventListener('click', () => {
                    const entry = getSettings().entries.find(e => e.id === id);
                    if (entry) pasteEntryToChat(entry);
                });
                card.querySelector('[data-action="edit"]').addEventListener('click', () => {
                    startEditEntry(id);
                });
                card.querySelector('[data-action="delete"]').addEventListener('click', () => {
                    deleteEntry(id);
                });
            });
        };

        populateLabels();
        populateEntries();

        container.querySelector('#kn-toggle-labels').addEventListener('click', () => {
            ui.showLabels = !ui.showLabels;
            labelsBar.classList.toggle('kn-hidden', !ui.showLabels);
            const btn = container.querySelector('#kn-toggle-labels');
            btn.classList.toggle('kn-util-active', ui.showLabels);
            btn.querySelector('span').textContent = ui.showLabels ? 'Hide labels' : 'Show labels';
        });

        container.querySelector('#kn-new-btn').addEventListener('click', startNewEntry);

        searchInput.addEventListener('input', () => {
            ui.searchQuery = searchInput.value;
            searchClear.hidden = !ui.searchQuery;
            populateEntries();
        });

        searchClear.addEventListener('click', () => {
            ui.searchQuery = '';
            searchInput.value = '';
            searchClear.hidden = true;
            populateEntries();
            searchInput.focus();
        });
    }

    function renderEditor(container) {
        const settings = getSettings();
        const existing = ui.editingId
            ? settings.entries.find(e => e.id === ui.editingId)
            : null;

        const existingLabels = getAllLabels(settings.entries).map(([name]) => name);
        const currentColor = sanitizeColor(ui.draftColor);
        const hasToolCool = Boolean(globalThis.customElements?.get?.('toolcool-color-picker'));

        container.innerHTML = `
            <div class="kn-editor">
                <div class="kn-field">
                    <label for="kn-edit-title">Title</label>
                    <input type="text" id="kn-edit-title" class="text_pole" placeholder="e.g. Scene transition..." value="${escapeHtml(existing?.title ?? '')}">
                </div>

                <label class="kn-checkbox-row" for="kn-edit-pinned">
                    <input type="checkbox" id="kn-edit-pinned" ${ui.draftPinned ? 'checked' : ''}>
                    <span><i class="fa-solid fa-thumbtack"></i> Pin this note to the top</span>
                </label>

                <div class="kn-field kn-field-grow">
                    <label for="kn-edit-body">Text</label>
                    <textarea id="kn-edit-body" class="text_pole kn-textarea" placeholder="Write your boilerplate response here...">${escapeHtml(existing?.body ?? '')}</textarea>
                </div>

                <div class="kn-field">
                    <label for="kn-edit-label-input">Labels</label>
                    <div class="kn-draft-labels" id="kn-draft-labels"></div>
                    <div class="kn-label-add-row">
                        <input type="text" id="kn-edit-label-input" class="text_pole" placeholder="Add label (comma-separated or Enter)...">
                        <button type="button" class="menu_button" id="kn-add-label-btn">Add</button>
                    </div>
                    <div class="kn-existing-labels" id="kn-existing-labels"></div>
                </div>

                <div class="kn-field kn-color-field">
                    <label>Color Code</label>
                    <div class="kn-color-row">
                        <div class="kn-picker-slot" id="kn-picker-slot">
                            ${hasToolCool
                                ? `<toolcool-color-picker id="kn-color-picker" color="${escapeHtml(currentColor || DEFAULT_COLOR)}"></toolcool-color-picker>`
                                : `<input type="color" id="kn-color-fallback" value="${escapeHtml(currentColor || DEFAULT_COLOR)}">`
                            }
                        </div>
                        <div class="kn-swatches" id="kn-swatches">
                            ${PRESET_COLORS.map(p => `
                                <button type="button"
                                    class="kn-swatch ${p.value === currentColor ? 'kn-swatch-active' : ''} ${!p.value ? 'kn-swatch-none' : ''}"
                                    data-color="${escapeHtml(p.value)}"
                                    title="${escapeHtml(p.label)}"
                                    ${p.value ? `style="background:${escapeHtml(p.value)};"` : ''}>
                                    ${!p.value ? '<i class="fa-solid fa-ban"></i>' : ''}
                                </button>
                            `).join('')}
                        </div>
                    </div>
                    <div class="kn-color-preview" id="kn-color-preview"></div>
                </div>

                <div class="kn-editor-footer">
                    <button type="button" class="menu_button" id="kn-cancel-edit">Cancel</button>
                    <button type="button" class="menu_button kn-primary-btn" id="kn-save-edit">
                        <i class="fa-solid fa-floppy-disk"></i> Save
                    </button>
                </div>
            </div>
        `;

        const draftLabelsEl = container.querySelector('#kn-draft-labels');
        const existingLabelsEl = container.querySelector('#kn-existing-labels');
        const labelInput = container.querySelector('#kn-edit-label-input');
        const previewEl = container.querySelector('#kn-color-preview');
        const swatchesEl = container.querySelector('#kn-swatches');

        const renderDraftLabels = () => {
            if (ui.draftLabels.length === 0) {
                draftLabelsEl.innerHTML = '<span class="kn-muted">No labels attached.</span>';
            } else {
                draftLabelsEl.innerHTML = ui.draftLabels.map(l => `
                    <span class="kn-chip kn-chip-removable">
                        ${escapeHtml(l)}
                        <button type="button" data-remove-label="${escapeHtml(l)}" title="Remove label">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </span>
                `).join('');
                draftLabelsEl.querySelectorAll('[data-remove-label]').forEach(btn => {
                    btn.addEventListener('click', () => {
                        const target = btn.getAttribute('data-remove-label');
                        ui.draftLabels = ui.draftLabels.filter(l => l !== target);
                        renderDraftLabels();
                    });
                });
            }

            const suggestions = existingLabels.filter(
                l => !ui.draftLabels.some(d => d.toLowerCase() === l.toLowerCase()),
            );
            if (suggestions.length === 0) {
                existingLabelsEl.innerHTML = '';
            } else {
                existingLabelsEl.innerHTML = `
                    <span class="kn-muted kn-suggest-lead">Existing:</span>
                    ${suggestions.map(l => `<button type="button" class="kn-label-pill kn-pill-sm" data-add-existing="${escapeHtml(l)}">+ ${escapeHtml(l)}</button>`).join('')}
                `;
                existingLabelsEl.querySelectorAll('[data-add-existing]').forEach(btn => {
                    btn.addEventListener('click', () => {
                        addDraftLabel(btn.getAttribute('data-add-existing'));
                        renderDraftLabels();
                    });
                });
            }
        };

        const syncColorPreview = () => {
            const color = sanitizeColor(ui.draftColor);
            const tint = hexToRgba(color, 0.16);
            previewEl.textContent = color ? `Preview accent: ${color}` : 'Preview accent: Theme default';
            previewEl.style.borderLeft = color ? `4px solid ${color}` : '4px solid var(--SmartThemeBorderColor)';
            previewEl.style.background = color ? tint : 'transparent';

            swatchesEl.querySelectorAll('.kn-swatch').forEach(sw => {
                const swColor = sw.getAttribute('data-color') || '';
                sw.classList.toggle('kn-swatch-active', swColor.toLowerCase() === color.toLowerCase());
            });
        };

        renderDraftLabels();
        syncColorPreview();

        const triggerAddLabel = () => {
            if (!labelInput.value.trim()) return;
            addDraftLabel(labelInput.value);
            labelInput.value = '';
            renderDraftLabels();
        };

        container.querySelector('#kn-add-label-btn').addEventListener('click', triggerAddLabel);
        labelInput.addEventListener('keydown', (evt) => {
            if (evt.key === 'Enter') {
                evt.preventDefault();
                triggerAddLabel();
            }
        });

        const tcPicker = container.querySelector('#kn-color-picker');
        if (tcPicker) {
            if (currentColor) {
                try { tcPicker.color = currentColor; } catch { /* ignore */ }
            }
            tcPicker.addEventListener('change', (evt) => {
                const picked = evt.detail?.hex || evt.detail?.rgba || tcPicker.color || '';
                const clean = sanitizeColor(picked);
                if (clean) {
                    ui.draftColor = clean;
                    syncColorPreview();
                }
            });
        }

        const fallbackPicker = container.querySelector('#kn-color-fallback');
        if (fallbackPicker) {
            fallbackPicker.addEventListener('input', () => {
                ui.draftColor = sanitizeColor(fallbackPicker.value);
                syncColorPreview();
            });
        }

        swatchesEl.querySelectorAll('.kn-swatch').forEach(sw => {
            sw.addEventListener('click', () => {
                const picked = sw.getAttribute('data-color') || '';
                ui.draftColor = sanitizeColor(picked);
                if (tcPicker && picked) {
                    tcPicker.setAttribute('color', picked);
                    try { tcPicker.color = picked; } catch { /* ignore */ }
                }
                if (fallbackPicker && picked) {
                    fallbackPicker.value = picked;
                }
                syncColorPreview();
            });
        });

        container.querySelector('#kn-cancel-edit').addEventListener('click', () => {
            ui.activeScreen = 'list';
            ui.editingId = null;
            render();
        });

        container.querySelector('#kn-save-edit').addEventListener('click', saveEditorForm);
    }

    function renderSettings(container) {
        const settings = getSettings();
        const unsyncedTotal = getTotalUnsynced(settings);

        container.innerHTML = `
            <div class="kn-settings">
                <div class="kn-settings-card">
                    <h4>Display Style</h4>
                    <p class="kn-muted">Stored per SillyTavern instance, so PC and Android can use different layouts.</p>
                    <select id="kn-display-mode" class="text_pole">
                        <option value="side-left" ${settings.displayMode === 'side-left' ? 'selected' : ''}>Side Panel — Left</option>
                        <option value="side-right" ${settings.displayMode === 'side-right' ? 'selected' : ''}>Side Panel — Right</option>
                        <option value="popup" ${settings.displayMode === 'popup' ? 'selected' : ''}>Popup Window</option>
                        <option value="bottom" ${settings.displayMode === 'bottom' ? 'selected' : ''}>Bottom Sheet</option>
                    </select>
                </div>

                <div class="kn-settings-card">
                    <h4>Behavior</h4>
                    <label class="kn-checkbox-row" for="kn-close-on-paste">
                        <input type="checkbox" id="kn-close-on-paste" ${settings.closeOnPaste ? 'checked' : ''}>
                        <span>Close drawer after clicking Paste</span>
                    </label>
                </div>

                <div class="kn-settings-card">
                    <h4>Sync &amp; Backup (JSON)</h4>
                    <div class="kn-sync-status ${unsyncedTotal > 0 ? 'kn-sync-warn' : 'kn-sync-ok'}">
                        <i class="fa-solid ${unsyncedTotal > 0 ? 'fa-triangle-exclamation' : 'fa-circle-check'}"></i>
                        <div>
                            <div><strong>${escapeHtml(formatUnsyncedSummary(settings))}</strong></div>
                            <div class="kn-muted">Last export: ${escapeHtml(formatTimestamp(settings.lastExportAt))}</div>
                        </div>
                    </div>
                    <div class="kn-sync-actions">
                        <button type="button" class="menu_button kn-primary-btn" id="kn-export-btn">
                            <i class="fa-solid fa-file-export"></i> Export JSON
                        </button>
                        <button type="button" class="menu_button" id="kn-import-btn">
                            <i class="fa-solid fa-file-import"></i> Import JSON
                        </button>
                    </div>
                </div>

                <div class="kn-settings-footer">
                    <button type="button" class="menu_button" id="kn-settings-back">
                        <i class="fa-solid fa-arrow-left"></i> Back to Notes
                    </button>
                </div>
            </div>
        `;

        container.querySelector('#kn-display-mode').addEventListener('change', (evt) => {
            const val = evt.target.value;
            if (['side-left', 'side-right', 'popup', 'bottom'].includes(val)) {
                settings.displayMode = val;
                saveSettings();
                applyDisplayMode();
            }
        });

        container.querySelector('#kn-close-on-paste').addEventListener('change', (evt) => {
            settings.closeOnPaste = Boolean(evt.target.checked);
            saveSettings();
        });

        container.querySelector('#kn-export-btn').addEventListener('click', exportNotesJson);
        container.querySelector('#kn-import-btn').addEventListener('click', () => {
            drawerEl.querySelector('#kn-import-file').click();
        });

        container.querySelector('#kn-settings-back').addEventListener('click', () => {
            ui.activeScreen = 'list';
            render();
        });
    }

    /* ---------------- Mount into Magic Wand Menu ---------------- */

    function mountMenuButton() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu) return false;
        if (document.getElementById(MENU_BTN_ID)) return true;

        const btn = document.createElement('div');
        btn.id = MENU_BTN_ID;
        btn.className = 'list-group-item flex-container flexGap5 interactable';
        btn.setAttribute('tabindex', '0');
        btn.setAttribute('role', 'listitem');
        btn.innerHTML = `
            <div class="fa-solid fa-note-sticky extensionsMenuExtensionButton"></div>
            <span>Keep Notes</span>
        `;

        btn.addEventListener('click', () => {
            toggleDrawer();
            const menuBtn = document.getElementById('extensionsMenuButton');
            if (menuBtn && menu.style.display !== 'none') {
                menu.style.display = 'none';
            }
        });

        menu.appendChild(btn);

        const wandBtn = document.getElementById('extensionsMenuButton');
        if (wandBtn) wandBtn.style.display = '';
        return true;
    }

    function init() {
        getSettings();

        if (!mountMenuButton()) {
            const observer = new MutationObserver(() => {
                if (mountMenuButton()) observer.disconnect();
            });
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();