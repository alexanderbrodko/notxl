// Notxl — виртуальный редактор таблицы.
// Подключается через <script src="text-editor.js"></script> ДО основного скрипта.
// Внешних зависимостей нет; геометрия строки задаётся полями класса.

// Виртуальный редактор: в DOM находится только окно строк, данные хранятся в draft.
class TextEditor {
    lineHeight = 32;   // высота строки, CSS px
    padding = 10;      // горизонтальный отступ текста, CSS px

    constructor(container = document.body) {
        this.container = container;
        this.viewport = container.parentElement;
        this.textarea = document.createElement('textarea');
        this.textarea.className = 'text-editor';
        this.textarea.wrap = 'off';
        this.textarea.spellcheck = false;
        this.textarea.autocomplete = 'off';
        this.textarea.autocapitalize = 'off';
        this.textarea.hidden = true;
        container.appendChild(this.textarea);

        this.editStart = -1;
        this.editEnd = -1;
        this.viewStart = 0;
        this.hiddenColumns = [];
        this.columnFormats = [];
        this.widths = [];
        this.original = [];
        this.rows = [];
        this.windowStart = 0;
        this.windowCount = 0;
        this.windowRows = 64;
        this.windowMargin = 60;
        this.history = [];
        this.redoHistory = [];
        this.historyLimit = 120;
        this.lastHistoryTime = 0;
        this.coalesceMs = 650;
        this.loading = false;
        this.committing = false;
        this.beforeInputValue = '';
        this.beforeInputSel = null;
        this.lastInputType = '';
        this.renderQueued = false;
        this.dirty = false;
        this.session = 0;
        this.docId = -1;
        this.onHistoryWrite = null;
        this.onHistorySplice = null;

        // Флаги для корректной работы выделения в виртуальном окне:
        // lastInputAt — время последней реальной активности пользователя.
        this.lastInputAt = 0;

        const fontSize = Math.max(8, this.lineHeight - this.padding * 2) + 'px';
        this.textarea.style.fontSize = fontSize;
        this.textarea.style.padding = `1px ${this.padding}px`;
        this.textarea.style.lineHeight = this.lineHeight + 'px';
        this.textarea.style.boxSizing = 'border-box';
        this.textarea.style.marginLeft = '0';
        // Отдельный compositing layer снижает вероятность пропадания текста
        // в Chromium при прокрутке и обновлении виртуального окна.
        this.textarea.style.transform = 'translate3d(0, 0, 0)';
        this.textarea.style.backfaceVisibility = 'hidden';
        this.textarea.style.willChange = 'transform';

        this.selA = null; this.selH = null;          // {row, ch} в координатах документа (полных, не окна)
        this.restoringSel = false;
        this.dragging = false;
        this.maxChars = 0;
        this.lineLens = []; this.linePrefix = [0];

        this.textarea.addEventListener('select', () => this.captureSelection());
        this.textarea.addEventListener('keyup', e => {
            // Модификаторы сами по себе ничего не вводят и не двигают курсор —
            // не пересчитываем выделение и не скроллим (иначе откат при отпускании Shift).
            if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') return;
            this.lastInputAt = performance.now();
            this.captureSelection(); this.ensureCaretVisible();
        });
        this.textarea.addEventListener('mouseup', () => {
            this.lastInputAt = performance.now();
            this.captureSelection();
        });
        this.textarea.addEventListener('scroll', () => { this.textarea.scrollLeft = 0; this.textarea.scrollTop = 0; });
        this.textarea.addEventListener('copy', e => this.handleCopyCut(e, false));
        this.textarea.addEventListener('cut',  e => this.handleCopyCut(e, true));
        this.textarea.addEventListener('paste', e => this.handlePaste(e));
        this.textarea.addEventListener('mousedown', e => {
            if (e.button !== 0) return;
            this.dragging = true;
            this.lastInputAt = performance.now();
            const p = this.docPosFromMouse(e);
            if (!e.shiftKey) this.selA = p;   // Shift+клик продолжает прежнее выделение
            this.selH = p;
            this.restoreSelection();
        });
        window.addEventListener('mouseup', () => {
            if (!this.dragging) return;
            this.dragging = false;
            this.lastInputAt = performance.now();
            this.restoreSelection();          // doc -> native, не читаем затёртый native
        });
        window.addEventListener('mousemove', e => this.dragExtend(e));

        this.textarea.addEventListener('beforeinput', e => {
            if (!this.loading) {
                this.beforeInputValue = this.textarea.value;
                this.lastInputType = e.inputType || '';
                this.beforeInputSel = this.docSelection();
                this.lastInputAt = performance.now();
            }
        });
        this.textarea.addEventListener('input', e => {
            if (this.loading || !this.isOpen()) return;
            this.lastInputAt = performance.now();
            const before = this.beforeInputValue;
            const after = this.textarea.value;
            if (before !== after) this.captureEdit(before, after, e.inputType || this.lastInputType || 'input');
            this.captureSelection(); this.ensureCaretVisible();
            this.beforeInputValue = this.textarea.value;
        });
        this.textarea.addEventListener('keydown', e => this.handleKeyDown(e));
        this.textarea.addEventListener('dragstart', e => e.preventDefault());
        this.textarea.addEventListener('drop', e => e.preventDefault());
        // Не сохраняем автоматически при blur: переключение раскладки
        // может временно увести фокус. Сохранение выполняется явно
        // (Ctrl+Enter, клик вне редактора или переход к фильтру).

        this.viewport.addEventListener('scroll', () => this.scheduleWindowCheck(), { passive: true });
        window.addEventListener('resize', () => {
            if (this.isOpen()) this.updateGeometry();
        });

        // После переключения раскладки/возврата фокуса Chromium иногда
        // не перерисовывает textarea до следующей прокрутки. Принудительно
        // обновляем виртуальное окно, не меняя данные таблицы.
        const refreshAfterFocus = () => {
            if (!this.isOpen()) return;
            requestAnimationFrame(() => {
                if (!this.isOpen()) return;
                // Восстанавливаем проекцию нашего выделения на окно;
                // запоздалые 'select'-события от Chromium отсеиваются в captureSelection
                // по отсутствию недавней активности пользователя.
                this.restoreSelection();
                this.renderWindow(this.windowStart, true);
            });
        };
        window.addEventListener('focus', refreshAfterFocus);
        window.addEventListener('pageshow', refreshAfterFocus);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refreshAfterFocus();
        });
        this.textarea.addEventListener('compositionend', refreshAfterFocus);

        // Горячие клавиши независимы от раскладки: KeyZ/KeyY — физические клавиши.
        document.addEventListener('keydown', e => {
            if (!this.isOpen() || !(e.ctrlKey || e.metaKey)) return;
            // Не перехватываем у других полей ввода (фильтр, диалоги) — там свои Ctrl+Z/Ctrl+X/Ctrl+A и т.п.
            const t = e.target;
            if (t !== this.textarea && t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
            if (e.code === 'KeyZ' || e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'я') {
                e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
                e.shiftKey ? this.redo() : this.undo();
            } else if (e.code === 'KeyY' || e.key.toLowerCase() === 'y' || e.key.toLowerCase() === 'н') {
                e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
                this.redo();
            }
        }, true);
    }

    measureRow(row) {
        const map = this.visibleColumnMap();
        let len = 0;
        for (const c of map) {
            const actual = this.escapeCell(this.unquoteValue(row[c] ?? '')).length;
            len += Math.max(1, this.widths[c] || 1, actual);
        }
        return len + map.length * 3 + 1;
    }

    // Длины строк, префиксные смещения и максимальная ширина — за один проход.
    rebuildLineIndex() {
        this.lineLens = this.rows.map(r => this.measureRow(r));
        this.linePrefix = new Array(this.lineLens.length + 1);
        this.linePrefix[0] = 0;
        for (let i = 0; i < this.lineLens.length; i++)
            this.linePrefix[i + 1] = this.linePrefix[i] + this.lineLens[i] + 1;
        this.maxChars = 0;
        for (const len of this.lineLens) this.maxChars = Math.max(this.maxChars, len);
    }

    updateGeometry() {
        const width = Math.max(this.viewport.clientWidth,
            this.maxChars * this.charWidth() + this.padding * 2 + this.charWidth() * 2 + 8);
        this.textarea.style.width = width + 'px';
        this.container.style.width = width + 'px';
        this.container.style.height = Math.max(1, this.viewStart + this.rows.length) * this.lineHeight + 'px';
    }

    shiftItems(arr, at, rn, delta, spliceItem) {
        const lo = at, hi = at + rn;
        const kept = [];
        for (const it of arr) {
            if (!it.committed) { kept.push(it); continue; }
            if (it.kind === 'cells') {
                const stay = [], bury = [];
                for (const c of it.changes) {
                    if (lo <= c.idx && c.idx < hi) bury.push(c);
                    else { if (c.idx >= hi) c.idx += delta; stay.push(c); }
                }
                if (bury.length && spliceItem) {
                    (spliceItem.buried ||= []).push({
                        changes: bury.map(c => ({ offset: c.idx - lo, col: c.col, before: c.before, after: c.after })),
                        inputType: it.inputType
                    });
                }
                if (stay.length) {
                    it.changes = stay;
                    this.shiftCaret(it.caretBefore, lo, hi, delta);
                    this.shiftCaret(it.caretAfter, lo, hi, delta);
                    kept.push(it);
                }
            } else {
                if (lo <= it.at && it.at < hi) continue;
                if (it.at >= hi) {
                    it.at += delta;
                    this.shiftCaret(it.caretBefore, lo, hi, delta);
                    this.shiftCaret(it.caretAfter, lo, hi, delta);
                }
                kept.push(it);
            }
        }
        arr.length = 0;
        arr.push(...kept);
    }

    shiftCaret(caret, lo, hi, delta) {
        if (!caret) return;
        for (const p of [caret.a, caret.h]) {
            if (p.row >= hi) p.row += delta;
            else if (p.row >= lo) p.row = lo;
        }
    }

    cloneRows(source) { return source.map(row => row.slice()); }
    isOpen() { return !this.textarea.hidden; }

    setDocument(content, sourceIndices, widths) {
        this.widths = widths || [];
        this.original = this.cloneRows(content || []);
        this.rows = this.cloneRows(content || []);
        this.selA = this.selH = { row: 0, ch: 0 };
        this.rebuildLineIndex();
        this.sourceIndices = sourceIndices || this.rows.map((_, i) => i);
        this.editStart = this.sourceIndices.length ? this.sourceIndices[0] : 0;
        this.editEnd = this.sourceIndices.length ? this.sourceIndices[this.sourceIndices.length - 1] : -1;
        this.history = [];
        this.redoHistory = [];
        this.dirty = false;
        this.viewStart = 0;
        this.textarea.hidden = false;
        this.textarea.style.left = '0px';
        this.textarea.style.minWidth = '100%';
        this.renderWindow(0);
        this.beforeInputValue = this.textarea.value;
        this.session++;
    }

    escapeCell(value) {
        return String(value ?? '').replace(/\\/g, '\\\\')
            .replace(/\|/g, '\\|').replace(/\r\n?|\n/g, '\\n');
    }

    splitPipeRow(line) {
        let s = String(line).replace(/\r/g, '').trim();
        if (s.startsWith('|')) s = s.slice(1);
        if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
        const cells = [];
        let cell = '';
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (ch === '\\' && i + 1 < s.length) {
                const next = s[++i];
                if (next === '|') cell += '|';
                else if (next === '\\') cell += '\\';
                else if (next === 'n') cell += '\n';
                else cell += '\\' + next;
            } else if (ch === '|') {
                cells.push(cell.trim()); cell = '';
            } else cell += ch;
        }
        cells.push(cell.trim());
        return cells;
    }

    parseWindow(text) {
        return text.split('\n').map(line => line.trim() === '' ? [''] : this.splitPipeRow(line));
    }

    visibleColumnMap() {
        const count = Math.max(this.hiddenColumns.length, this.widths.length, this.columnFormats.length);
        const map = [];
        for (let i = 0; i < count; i++) if (!this.hiddenColumns[i]) map.push(i);
        return map;
    }

    formatRow(row) {
        const cells = this.visibleColumnMap().map(column => {
            const value = this.unquoteValue(row[column] ?? '');
            const width = this.widths[column] || value.length;
            return this.escapeCell(value).padEnd(Math.max(1, width));
        });
        return '| ' + cells.join(' | ') + ' |';
    }

    formatWindow(start, count) {
        const end = Math.min(this.rows.length, start + count);
        const out = [];
        for (let i = start; i < end; i++) out.push(this.formatRow(this.rows[i]));
        return out.join('\n');
    }

    charWidth() {
        if (this._charW) return this._charW;
        const cs = getComputedStyle(this.textarea);
        const ctx = (this._measureCtx ||= document.createElement('canvas').getContext('2d'));
        ctx.font = `${cs.fontSize} ${cs.fontFamily}`;
        const ls = parseFloat(cs.letterSpacing) || 0;   // 'normal' → NaN → 0
        this._charW = (ctx.measureText('0'.repeat(200)).width / 200 + ls)
            || (parseFloat(cs.fontSize) || 14) * 0.6;
        return this._charW;
    }

    // windowRows — минимальный размер окна, а не жесткий предел.
    // Окно всегда должно целиком покрывать viewport плюс запас строк
    // сверху и снизу. Это позволяет менять windowRows хоть на 32/64,
    // не обрезая видимую область при большой высоте окна браузера.
    getWindowMetrics() {
        const visibleRows = Math.max(1, Math.ceil(this.viewport.clientHeight / this.lineHeight));
        const count = Math.max(this.windowRows, visibleRows + 16);
        const margin = Math.min(this.windowMargin, Math.floor((count - visibleRows) / 2));
        return { visibleRows, count, margin };
    }

    renderWindow(start, preserveCaret = false) {
        const { count } = this.getWindowMetrics();
        const maxStart = Math.max(0, this.rows.length - count);
        start = Math.max(0, Math.min(start, maxStart));
        this.windowStart = start;
        this.windowCount = Math.min(count, Math.max(1, this.rows.length - start));
        this.restoringSel = true;
        this.loading = true;
        this.textarea.value = this.rows.length ? this.formatWindow(start, this.windowCount) : '';
        this.textarea.style.top = (this.viewStart + start) * this.lineHeight + 'px';
        this.textarea.style.backgroundPositionY = (-((this.viewStart + start) * this.lineHeight) % 64) + 'px';
        this.textarea.style.height = Math.max(1, this.windowCount) * this.lineHeight + 'px';
        this.updateGeometry();
        this.loading = false;
        this.restoringSel = false;
        if (preserveCaret) this.restoreSelection();
        this.beforeInputValue = this.textarea.value;
    }

    chooseWindowStart() {
        const { visibleRows, count, margin } = this.getWindowMetrics();
        const visibleTop = Math.max(0, Math.floor(this.viewport.scrollTop / this.lineHeight) - this.viewStart);
        const visibleBottom = visibleTop + visibleRows;
        const currentEnd = this.windowStart + this.windowCount;
        if (visibleTop >= this.windowStart + margin && visibleBottom <= currentEnd - margin) return this.windowStart;
        return Math.max(0, Math.min(Math.max(0, this.rows.length - count), visibleTop - margin));
    }

    scheduleWindowCheck() {
        if (!this.isOpen() || this.renderQueued) return;
        this.renderQueued = true;
        requestAnimationFrame(() => {
            this.renderQueued = false;
            if (!this.isOpen()) return;
            const next = this.chooseWindowStart();
            if (next !== this.windowStart) this.renderWindow(next, true);
        });
    }

    captureEdit(beforeText, afterText, inputType) {
        const parsed = this.parseWindow(afterText);
        const start = this.windowStart;
        const oldCount = Math.min(this.windowCount, Math.max(0, this.rows.length - start));
        const oldRows = this.cloneRows(this.rows.slice(start, start + oldCount));
        const map = this.visibleColumnMap();
        const vis = r => map.map(c => this.unquoteValue(r[c] ?? '').trim());
        const sameVis = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
        const oldVis = oldRows.map(vis);

        let prefix = 0;
        while (prefix < oldVis.length && prefix < parsed.length && sameVis(oldVis[prefix], parsed[prefix])) prefix++;
        let oldEnd = oldVis.length, newEnd = parsed.length;
        while (oldEnd > prefix && newEnd > prefix && sameVis(oldVis[oldEnd - 1], parsed[newEnd - 1])) { oldEnd--; newEnd--; }

        const afterRows = oldRows.slice(0, prefix);
        const midOld = oldRows.slice(prefix, oldEnd);
        const used = new Array(midOld.length).fill(false);
        const structural = newEnd - prefix !== oldEnd - prefix;
        for (let i = prefix; i < newEnd; i++) {
            let old = null;
            if (!structural) {
                old = midOld[i - prefix];
            } else {
                const j = midOld.findIndex((r, k) => !used[k] && sameVis(vis(r), parsed[i]));
                if (j !== -1) { used[j] = true; old = midOld[j]; }
            }
            afterRows.push(this.expandParsedRow(parsed[i], old));
        }
        for (let i = newEnd; i < parsed.length; i++) afterRows.push(oldRows[oldEnd + i - newEnd]);

        let item;
        if (!structural) {
            const changes = [];
            for (let k = prefix; k < oldEnd; k++) {
                const o = oldRows[k], n = afterRows[k];
                const len = Math.max(o.length, n.length);
                for (let col = 0; col < len; col++) {
                    const b = o[col] ?? '', a = n[col] ?? '';
                    if (b !== a) changes.push({ idx: start + k, col, before: b, after: a });
                }
            }
            if (!changes.length) return;
            item = { kind: 'cells', changes, committed: false, session: this.session,
                beforeScroll: this.viewport.scrollTop, afterScroll: this.viewport.scrollTop, inputType };
        } else {
            item = { kind: 'splice', start: start + prefix,
                removed: this.cloneRows(oldRows.slice(prefix, oldEnd)),
                added: this.cloneRows(afterRows.slice(prefix, newEnd)),
                committed: false, session: this.session,
                beforeScroll: this.viewport.scrollTop, afterScroll: this.viewport.scrollTop, inputType };
        }
        this.rows.splice(start, oldCount, ...afterRows);

        const lens = afterRows.map(r => this.measureRow(r));
        this.lineLens.splice(start, oldCount, ...lens);
        this.linePrefix = new Array(this.lineLens.length + 1);
        this.linePrefix[0] = 0;
        for (let i = 0; i < this.lineLens.length; i++)
            this.linePrefix[i + 1] = this.linePrefix[i] + this.lineLens[i] + 1;
        this.maxChars = Math.max(this.maxChars, ...lens);

        for (const row of afterRows) {
            for (let c = 0; c < row.length; c++) {
                if (this.hiddenColumns[c]) continue;
                this.widths[c] = Math.max(this.widths[c] || 1, this.displayLength(row[c]));
            }
        }
        this.dirty = true;
        const now = performance.now();
        const prev = this.history[this.history.length - 1];
        const coalesce = item.kind === 'cells' && item.changes.length === 1 && prev && prev.kind === 'cells' &&
            !prev.committed && prev.session === this.session && now - this.lastHistoryTime <= this.coalesceMs &&
            prev.changes.length === 1 && prev.changes[0].idx === item.changes[0].idx &&
            prev.changes[0].col === item.changes[0].col && prev.inputType === inputType &&
            /^(insertText|deleteContentBackward|deleteContentForward)$/.test(inputType);
        if (coalesce) {
            prev.changes[0].after = item.changes[0].after;
            prev.afterScroll = item.afterScroll;
            prev.caretAfter = this.docSelection();
        } else {
            item.caretBefore = this.beforeInputSel || null;
            item.caretAfter = this.docSelection();
            this.history.push(item);
            if (this.history.length > this.historyLimit) this.history.shift();
        }
        this.lastHistoryTime = now;
        this.redoHistory.length = 0;
        this.windowCount = afterRows.length;
        this.textarea.style.height = Math.max(1, this.windowCount) * this.lineHeight + 'px';
        this.updateGeometry();
    }

    undo() {
        if (!this.history.length) return;
        const it = this.history.pop();
        this.applyHistoryItem(it, 'undo');
        this.redoHistory.push(it);
    }

    redo() {
        if (!this.redoHistory.length) return;
        const it = this.redoHistory.pop();
        this.applyHistoryItem(it, 'redo');
        this.history.push(it);
    }

    applyHistoryItem(item, dir) {
        const undo = dir === 'undo';
        if (item.kind === 'cells') {
            if (item.committed && this.onHistoryWrite) {
                this.onHistoryWrite(item.changes.map(c => ({ idx: c.idx, col: c.col, value: undo ? c.before : c.after })));
                this.placeHistoryCaret(item, undo);
                return;
            }
            for (const c of item.changes) {
                if (!this.rows[c.idx]) continue;
                while (this.rows[c.idx].length <= c.col) this.rows[c.idx].push('');
                this.rows[c.idx][c.col] = undo ? c.before : c.after;
            }
            this.dirty = true;
        } else {
            if (item.committed && this.onHistorySplice) {
                this.applyCommittedSplice(item, undo);
                this.placeHistoryCaret(item, undo);
                return;
            }
            const rem = undo ? item.added : item.removed;
            const ins = undo ? item.removed : item.added;
            this.rows.splice(item.start, rem.length, ...this.cloneRows(ins));
            this.dirty = true;
        }
        this.rebuildLineIndex();
        this.viewport.scrollTop = Math.min(undo ? item.beforeScroll : item.afterScroll,
            Math.max(0, this.container.scrollHeight - this.viewport.clientHeight));
        this.placeHistoryCaret(item, undo);
    }

    // Смещение начала колонки в отформатированной строке: '| ' + ячейки через ' | '.
    cellOffset(row, col) {
        const r = this.rows[row] ?? [];
        let off = 2;
        for (const c of this.visibleColumnMap()) {
            if (c === col) break;
            off += Math.max(1, this.widths[c] || 1, this.displayLength(r[c] ?? '')) + 3;
        }
        return off;
    }

    // Запасной вариант: undo — курсор в начало изменённого фрагмента, redo — в конец.
    historyCaret(item, undo) {
        if (!this.rows.length) return null;
        if (item.kind === 'cells') {
            const c = undo ? item.changes[0] : item.changes[item.changes.length - 1];
            const row = item.committed ? this.sourceIndices.indexOf(c.idx) : c.idx;
            if (row < 0 || !this.rows[row]) return null;
            const a = this.escapeCell(this.unquoteValue(c.before));
            const b = this.escapeCell(this.unquoteValue(c.after));
            let p = 0;
            while (p < a.length && p < b.length && a[p] === b[p]) p++;
            let s = 0;
            const rest = Math.min(a.length, b.length) - p;
            while (s < rest && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
            const ch = this.cellOffset(row, c.col) + (undo ? p : b.length - s);
            return { row, ch: Math.min(ch, this.docLine(row).length) };
        }
        const at = item.committed ? item.at : item.start;
        const row = item.committed ? this.sourceIndices.indexOf(at) : at;
        if (row < 0) return null;
        return { row: Math.min(row, this.rows.length - 1), ch: 0 };
    }

    // Возвращаем курсор туда, где он был до правки (undo) или после неё (redo).
    placeHistoryCaret(item, undo) {
        const stored = undo ? item.caretBefore : item.caretAfter;
        let sel = null;
        if (stored) {
            const toView = pos => {
                if (!item.committed) return { row: pos.row, ch: pos.ch };
                const row = this.sourceIndices.indexOf(pos.row);
                return row < 0 ? null : { row, ch: pos.ch };
            };
            const a = toView(stored.a), h = toView(stored.h);
            if (a && h) sel = { a, h };
        }
        if (!sel) {
            const c = this.historyCaret(item, undo);
            if (c) sel = { a: c, h: c };
        }
        if (sel) {
            this.selA = sel.a; this.selH = sel.h;
            this.scrollToRow(sel.h.row);
        }
        this.renderWindow(this.chooseWindowStart(), true);
        this.ensureCaretVisible();
        this.textarea.focus();
    }

    applyCommittedSplice(item, undo) {
        const rem = undo ? item.added : item.removed;   // что удаляем в этом направлении
        const ins = undo ? item.removed : item.added;   // что вставляем
        const at = item.at, delta = ins.length - rem.length;
        // 1. воскрешаемое — из прошлой (противоположной) стороны; хороним текущую удалённую
        const toReinject = item.buried || [];
        item.buried = [];
        this.redoHistory = this.redoHistory.filter(i => i.committed);
        this.shiftItems(this.history, at, rem.length, delta, item);
        this.shiftItems(this.redoHistory, at, rem.length, delta, item);
        // 2. источник
        this.onHistorySplice(at, rem.length, ins);
        // 3. воскрешаем правки вставленных строк (в хронологическом порядке → свежая сверху)
        for (const b of toReinject) {
            this.history.push({
                kind: 'cells', committed: true, session: this.session, inputType: b.inputType,
                beforeScroll: item.beforeScroll, afterScroll: item.afterScroll,
                changes: b.changes.map(c => ({ idx: at + c.offset, col: c.col, before: c.before, after: c.after }))
            });
        }
    }

    refreshView(content, sourceIndices, widths) {
        // Запоминаем курсор ДО обновления: строка — в координатах источника,
        // позиция — как (колонка, смещение внутри ячейки).
        const oldSrc = this.sourceIndices || [];
        const anchor = p => {
            if (!p || !this.rows.length) return null;
            const row = Math.max(0, Math.min(p.row, this.rows.length - 1));
            const r = this.rows[row] ?? [];
            let off = 2, col = this.visibleColumnMap()[0] ?? 0, inner = 0;
            for (const c of this.visibleColumnMap()) {
                const w = Math.max(1, this.widths[c] || 1, this.displayLength(r[c] ?? ''));
                if (p.ch >= off) { col = c; inner = Math.min(p.ch - off, w); }
                off += w + 3;
            }
            return { src: oldSrc[row] ?? row, col, inner };
        };
        const keepA = anchor(this.selA), keepH = anchor(this.selH);

        this.widths = widths || this.widths;
        this.rows = this.cloneRows(content || []);
        this.sourceIndices = sourceIndices || this.rows.map((_, i) => i);
        this.rebuildLineIndex();
        this.editStart = this.sourceIndices.length ? this.sourceIndices[0] : 0;
        this.editEnd = this.sourceIndices.length ? this.sourceIndices[this.sourceIndices.length - 1] : -1;
        this.original = this.cloneRows(this.rows);
        this.dirty = false;
        this.textarea.hidden = false;

        // Возвращаем курсор в ту же ячейку той же строки.
        const restore = a => {
            if (!a || !this.rows.length) return { row: 0, ch: 0 };
            let row = this.sourceIndices.indexOf(a.src);
            if (row === -1) { // строка ушла из фильтра — берём ближайшую
                row = this.sourceIndices.findIndex(s => s > a.src);
                if (row === -1) row = this.sourceIndices.length - 1;
            }
            return { row, ch: Math.min(this.cellOffset(row, a.col) + a.inner, this.docLineLen(row)) };
        };
        this.selA = restore(keepA);
        this.selH = restore(keepH);

        this.renderWindow(this.chooseWindowStart(), true);
        this.beforeInputValue = this.textarea.value;
    }

    hide() {
        // Редактор теперь постоянно занимает место таблицы.
        if (this.dirty) this.applyChanges();
    }

    cancelChanges() {
        if (!this.isOpen()) return;
        this.rows = this.cloneRows(this.original);
        this.dropUncommitted();
        this.dirty = false;
        this.calculateWidthsFromRows();
        this.renderWindow(Math.max(0, this.windowStart));
    }

    calculateWidthsFromRows() {
        let count = Math.max(this.hiddenColumns.length, this.widths.length);
        for (const row of this.rows) count = Math.max(count, row.length);
        this.widths = Array(count).fill(1);
        for (const row of this.rows) {
            for (let i = 0; i < row.length; i++) {
                if (this.hiddenColumns[i]) continue;
                    this.widths[i] = Math.max(this.widths[i], this.displayLength(row[i]));
            }
        }
    }

    applyChanges() {
        if (!this.isOpen()) return;
        for (const row of this.rows) {
            for (let col = 0; col < row.length; col++) {
                const raw = String(row[col] ?? '');
                const value = this.unquoteValue(raw);
                const needsQuote = /[,"\r\n]/.test(value);
                if (needsQuote) row[col] = '"' + value.replace(/"/g, '""') + '"';
                else if (raw.length >= 2 && raw[0] === '"' && raw[raw.length - 1] === '"') row[col] = value;
            }
        }
        const lines = this.cloneRows(this.rows);
        const map = this.sourceIndices.slice();
        this.committing = true;
        const accepted = this.onEditorChange ? this.onEditorChange(lines) : true;
        this.committing = false;
        if (accepted === false) return false;
        if (this.onEditorChange) this.rebaseHistory(map); else this.clearHistory();
        this.original = this.cloneRows(this.rows);
        this.dirty = false;
        this.beforeInputValue = this.textarea.value;
        return true;
    }

    rebaseHistory(base) {
        this.session++;
        const m = base.slice();
        const remap = caret => {
            if (!caret) return;
            caret.a.row = m[caret.a.row] ?? caret.a.row;
            caret.h.row = m[caret.h.row] ?? caret.h.row;
        };
        const newHist = [];
        for (const it of this.history) {
            if (it.committed) { newHist.push(it); continue; }
            if (it.kind === 'cells') {
                for (const c of it.changes) c.idx = m[c.idx];
                remap(it.caretBefore); remap(it.caretAfter);
                it.committed = true; it.session = this.session;
                newHist.push(it);
            } else {
                const p = it.start, rn = it.removed.length, an = it.added.length;
                const sp = p < m.length ? m[p] : (m.length ? m[m.length - 1] + 1 : 0);
                it.at = sp; it.committed = true; it.session = this.session;
                remap(it.caretBefore);
                this.shiftItems(newHist, sp, rn, an - rn, it);
                m.splice(p, rn, ...Array.from({ length: an }, (_, k) => sp + k));
                for (let i = p + an; i < m.length; i++) m[i] += an - rn;
                remap(it.caretAfter);
                newHist.push(it);
            }
        }
        this.history = newHist;
        this.redoHistory = this.redoHistory.filter(i => i.committed);
    }

    clearHistory() { this.history = []; this.redoHistory = []; this.session++; }

    dropUncommitted() {
        this.history = this.history.filter(i => i.committed);
        this.redoHistory = this.redoHistory.filter(i => i.committed);
    }

    // --- Выделение: проекция doc-координат на нативное выделение окна ---

    // Проекция doc-выделения (selA/selH) на нативное выделение окна.
    // Точки вне окна прижимаются к краям текста, а не схлопываются.
    selectionProjection() {
        const len = this.textarea.value.length;
        const end = this.windowStart + this.windowCount;
        const proj = p => p.row < this.windowStart ? 0
            : p.row >= end ? len
            : this.offsetFromDocPos(p);
        const pa = proj(this.selA), ph = proj(this.selH);
        return {
            s: Math.min(pa, ph),
            e: Math.max(pa, ph),
            dir: this.cmp(this.selA, this.selH) <= 0 ? 'forward' : 'backward'
        };
    }

    // Перемещение головы выделения в doc-координатах (с окном и скроллом).
    moveHead(row, ch, extend) {
        if (!this.rows.length) return;
        row = Math.max(0, Math.min(row, this.rows.length - 1));
        ch = Math.max(0, Math.min(ch, this.docLineLen(row)));
        this.selH = { row, ch };
        if (!extend) this.selA = { row, ch };
        this.scrollToRow(row);
        const next = this.chooseWindowStart();
        if (next !== this.windowStart || row < this.windowStart || row >= this.windowStart + this.windowCount) {
            this.renderWindow(next, true);
        } else {
            this.restoreSelection();
        }
        this.ensureCaretVisible();
    }

    handleKeyDown(e) {
        if (e.isComposing) return;
        this.lastInputAt = performance.now();
        const mod = e.ctrlKey || e.metaKey;
        if (mod && (e.key === 'a' || e.key === 'A' || e.key === 'ф')) { e.preventDefault(); this.selectAll(); return; }

        const h = this.selH || { row: 0, ch: 0 };
        const extend = e.shiftKey;
        const last = this.rows.length - 1;
        const page = this.getWindowMetrics().visibleRows;

        // Вертикальная навигация: полностью в doc-координатах,
        // поэтому курсор/выделение не упирается в границы окна.
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown') {
            e.preventDefault();
            const dr = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : e.key === 'PageUp' ? -page : page;
            this.moveHead(h.row + dr, h.ch, extend);
            return;
        }
        if (e.key === 'Home' || e.key === 'End') {
            e.preventDefault();
            const row = mod ? (e.key === 'Home' ? 0 : last) : h.row;
            this.moveHead(row, e.key === 'Home' ? 0 : this.docLineLen(row), extend);
            return;
        }
        // Горизонтальная навигация через стык строк.
        if (e.key === 'ArrowLeft' && !mod && h.ch === 0 && h.row > 0) {
            e.preventDefault(); this.moveHead(h.row - 1, this.docLineLen(h.row - 1), extend); return;
        }
        if (e.key === 'ArrowRight' && !mod && h.ch >= this.docLineLen(h.row) && h.row < last) {
            e.preventDefault(); this.moveHead(h.row + 1, 0, extend); return;
        }

        // Выделение пересекает границу окна — обрабатываем в doc-координатах.
        if (!this.selCollapsed()) {
            const [a, b] = this.orderedSel();
            const cross = a.row < this.windowStart || b.row >= this.windowStart + this.windowCount;
            if (cross) {
                if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); this.deleteDocRange(a, b); return; }
                if (e.key === 'Tab') { e.preventDefault(); this.deleteDocRange(a, b); this.insertAtCaret('    '); return; }
                if (e.key.length === 1 && !mod) { e.preventDefault(); this.deleteDocRange(a, b); this.insertAtCaret(e.key); return; }
            }
        } else {
            if (e.key === 'Backspace' && h.ch === 0 && h.row > 0) {
                e.preventDefault(); this.deleteDocRange({ row: h.row - 1, ch: this.docLineLen(h.row - 1) }, { row: h.row, ch: 0 }); return;
            }
            if (e.key === 'Delete' && h.ch >= this.docLineLen(h.row) && h.row < last) {
                e.preventDefault(); this.deleteDocRange({ row: h.row, ch: this.docLineLen(h.row) }, { row: h.row + 1, ch: 0 }); return;
            }
        }

        if (e.key === 'Tab') {
            e.preventDefault();
            const before = this.textarea.value;
            this.beforeInputSel = this.docSelection();
            this.textarea.setRangeText('    ', this.textarea.selectionStart, this.textarea.selectionEnd, 'end');
            this.captureEdit(before, this.textarea.value, 'insertText');
            this.beforeInputValue = this.textarea.value;
        } else if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation();
            this.cancelChanges();
        } else if (mod && e.key === 'Enter') {
            e.preventDefault(); this.applyChanges();
        }
    }

    unquoteValue(v) {
        v = String(v ?? '');
        return v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"'
            ? v.slice(1, -1).replace(/""/g, '"') : v;
    }

    displayLength(v) {
        return this.escapeCell(this.unquoteValue(v)).length;
    }

    expandParsedRow(visibleCells, oldRow) {
        const visible = new Set(this.visibleColumnMap());
        let total = Math.max(this.hiddenColumns.length, this.widths.length);
        if (oldRow) total = Math.max(total, oldRow.length);
        const full = new Array(total).fill('');
        let vi = 0;
        for (let col = 0; col < total; col++) {
            if (!visible.has(col)) {
                full[col] = oldRow ? (oldRow[col] ?? '') : '';
                continue;
            }
            const newDisplay = String(visibleCells[vi++] ?? '');
            const oldRaw = oldRow ? String(oldRow[col] ?? '') : '';
            if (oldRow && newDisplay === this.unquoteValue(oldRaw).trim()) {
                full[col] = oldRaw;
            } else {
                const wasQuoted = oldRaw.length >= 2 && oldRaw[0] === '"' && oldRaw[oldRaw.length - 1] === '"';
                full[col] = wasQuoted ? '"' + newDisplay.replace(/"/g, '""') + '"' : newDisplay;
            }
        }
        return full;
    }

    cmp(a, b) { return a.row - b.row || a.ch - b.ch; }
    docLine(row) { return this.formatRow(this.rows[row] ?? []); }
    docLineLen(row) { return this.lineLens[row] ?? this.docLine(row).length; }
    orderedSel() { return this.cmp(this.selA, this.selH) <= 0 ? [this.selA, this.selH] : [this.selH, this.selA]; }
    selCollapsed() { return !this.selA || !this.selH || this.cmp(this.selA, this.selH) === 0; }
    absOff(p) { return (this.linePrefix[p.row] ?? 0) + p.ch; }

    docPosFromOffset(offset) {
        const before = this.textarea.value.slice(0, offset);
        const line = before.split('\n').length - 1;
        const ch = before.length - before.lastIndexOf('\n') - 1;
        return { row: this.windowStart + line, ch };
    }

    docPosFromMouse(e) {
        const r = this.viewport.getBoundingClientRect();
        const row = Math.max(0, Math.min(this.rows.length - 1,
            Math.floor((this.viewport.scrollTop + (e.clientY - r.top)) / this.lineHeight) - this.viewStart));
        const ch = Math.max(0, Math.min(this.docLineLen(row),
            Math.round((e.clientX - r.left + this.viewport.scrollLeft - this.padding) / this.charWidth())));
        return { row, ch };
    }

    offsetFromDocPos(pos) {
        const local = pos.row - this.windowStart;
        const lines = this.textarea.value.split('\n');
        if (local < 0) return 0;
        if (local >= lines.length) return this.textarea.value.length;
        let off = 0;
        for (let i = 0; i < local; i++) off += lines[i].length + 1;
        return off + Math.min(pos.ch, lines[local].length);
    }

    // Выделение в координатах документа (до/после правки).
    // Точки, упёршиеся в края окна, сохраняют свои doc-координаты,
    // если они были вне окна (нативно их там не представить).
    docSelection() {
        const s = this.textarea.selectionStart, e = this.textarea.selectionEnd;
        const len = this.textarea.value.length;
        const back = this.textarea.selectionDirection === 'backward';
        const decode = (off, stored) => {
            if (stored) {
                if (off === 0 && stored.row < this.windowStart) return { ...stored };
                if (off === len && stored.row >= this.windowStart + this.windowCount) return { ...stored };
            }
            return this.docPosFromOffset(off);
        };
        return { a: decode(back ? e : s, this.selA), h: decode(back ? s : e, this.selH) };
    }

    captureSelection() {
        if (this.restoringSel || this.loading || this.dragging || !this.isOpen()) return;
        if (document.activeElement !== this.textarea) return;

        const s = this.textarea.selectionStart, e = this.textarea.selectionEnd;
        const len = this.textarea.value.length;

        // Нативное выделение совпадает с нашей проекцией — пользователь ничего не менял.
        if (this.selA && this.selH) {
            const p = this.selectionProjection();
            if (s === p.s && e === p.e) {
                const dir = this.textarea.selectionDirection;
                if (p.s !== p.e && dir && dir !== p.dir) {
                    const t = this.selA; this.selA = this.selH; this.selH = t;
                }
                return;
            }
        }

        const back = this.textarea.selectionDirection === 'backward';
        const anchorOff = back ? e : s, headOff = back ? s : e;

        // Артефакт возврата фокуса/перерисовки: браузер схлопнул выделение
        // в край окна без участия пользователя — не сбрасываем doc-выделение.
        if (s === e && (s === 0 || s === len) && performance.now() - this.lastInputAt > 250) return;

        // Точка, упёршаяся в край окна, сохраняет свои doc-координаты,
        // если она была вне окна.
        const decode = (off, stored) => {
            if (stored) {
                if (off === 0 && stored.row < this.windowStart) return { ...stored };
                if (off === len && stored.row >= this.windowStart + this.windowCount) return { ...stored };
            }
            return this.docPosFromOffset(off);
        };
        this.selA = decode(anchorOff, this.selA);
        this.selH = decode(headOff, this.selH);
    }

    restoreSelection() {
        if (!this.selA || !this.selH) return;
        const { s, e, dir } = this.selectionProjection();
        this.restoringSel = true;
        this.textarea.setSelectionRange(s, e, dir);
        this.restoringSel = false;
    }

    selectAll() {
        if (!this.rows.length) return;
        const last = this.rows.length - 1;
        this.selA = { row: 0, ch: 0 };
        this.selH = { row: last, ch: this.docLineLen(last) };
        this.scrollToRow(last);
        this.renderWindow(this.chooseWindowStart(), true);
        this.ensureCaretVisible();
    }

    docRangeText(a, b) {
        if (a.row === b.row) return this.docLine(a.row).slice(a.ch, b.ch);
        let out = this.docLine(a.row).slice(a.ch);
        for (let r = a.row + 1; r < b.row; r++) out += '\n' + this.docLine(r);
        return out + '\n' + this.docLine(b.row).slice(0, b.ch);
    }

    // Текст текущего выделения для Ctrl+F → фильтр; '' если просто курсор.
    getSelectedText() {
        if (this.selCollapsed()) return '';
        const [a, b] = this.orderedSel();
        return this.docRangeText(a, b).trim();
    }

    handleCopyCut(e, isCut) {
        if (this.selCollapsed()) return;
        const [a, b] = this.orderedSel();
        e.clipboardData.setData('text/plain', this.docRangeText(a, b));
        e.preventDefault();
        if (isCut) this.deleteDocRange(a, b);
    }

    scrollToRow(row) {
        const top = (this.viewStart + row) * this.lineHeight;
        const vh = this.viewport.clientHeight;
        if (top < this.viewport.scrollTop) this.viewport.scrollTop = top;
        else if (top + this.lineHeight > this.viewport.scrollTop + vh)
            this.viewport.scrollTop = top + this.lineHeight - vh;
    }

    ensureCaretVisible() {
        const h = this.selH || this.selA; if (!h) return;
        const x = this.padding + h.ch * this.charWidth();
        const vw = this.viewport.clientWidth;
        if (x < this.viewport.scrollLeft) this.viewport.scrollLeft = Math.max(0, x - 40);
        else if (x > this.viewport.scrollLeft + vw - 60) this.viewport.scrollLeft = x - vw + 80;
    }

    dragExtend(e) {
        if (!this.dragging || !this.isOpen()) return;
        this.lastInputAt = performance.now();
        const r = this.viewport.getBoundingClientRect(), edge = 28;
        let dy = 0;
        if (e.clientY < r.top + edge) dy = e.clientY - (r.top + edge);
        else if (e.clientY > r.bottom - edge) dy = e.clientY - (r.bottom - edge);
        if (dy) {
            this.viewport.scrollTop = Math.max(0, Math.min(
                this.viewport.scrollTop + dy * 0.6,
                this.container.scrollHeight - this.viewport.clientHeight));
        }
        this.selH = this.docPosFromMouse(e);
        const next = this.chooseWindowStart();
        if (next !== this.windowStart) this.renderWindow(next, true);  // restoreSelection внутри
        else this.restoreSelection();
    }

    recordRowCells(rowIndex, newRow, caretBefore, caretAfter) {
        const old = this.rows[rowIndex], changes = [];
        const len = Math.max(old.length, newRow.length);
        for (let c = 0; c < len; c++) {
            const b = old[c] ?? '', a = newRow[c] ?? '';
            if (b !== a) changes.push({ idx: rowIndex, col: c, before: b, after: a });
        }
        if (!changes.length) return;
        this.rows[rowIndex] = newRow;
        this.history.push({ kind: 'cells', changes, committed: false, session: this.session,
            beforeScroll: this.viewport.scrollTop, afterScroll: this.viewport.scrollTop, inputType: 'deleteContentBackward',
            caretBefore, caretAfter });
        this.redoHistory.length = 0; this.dirty = true;
    }

    deleteDocRange(a, b) {
        if (this.cmp(a, b) > 0) [a, b] = [b, a];
        if (this.cmp(a, b) === 0) return;
        const caretBefore = this.selA && this.selH
            ? { a: { ...this.selA }, h: { ...this.selH } }
            : { a: { ...a }, h: { ...b } };
        const caretAfter = { a: { row: a.row, ch: a.ch }, h: { row: a.row, ch: a.ch } };
        if (a.row === b.row) {
            const line = this.docLine(a.row);
            const nr = this.expandParsedRow(this.splitPipeRow(line.slice(0, a.ch) + line.slice(b.ch)), this.rows[a.row]);
            this.recordRowCells(a.row, nr, caretBefore, caretAfter);
        } else {
            const nl = this.docLine(a.row).slice(0, a.ch) + this.docLine(b.row).slice(b.ch);
            const nr = this.expandParsedRow(this.splitPipeRow(nl), this.rows[a.row]);
            const removed = this.cloneRows(this.rows.slice(a.row, b.row + 1));
            this.rows.splice(a.row, b.row - a.row + 1, nr);
            this.history.push({ kind: 'splice', start: a.row, removed, added: [nr], committed: false, session: this.session,
                beforeScroll: this.viewport.scrollTop, afterScroll: this.viewport.scrollTop, inputType: 'deleteContentBackward',
                caretBefore, caretAfter });
            this.redoHistory.length = 0; this.dirty = true;
        }
        this.selA = this.selH = { row: a.row, ch: a.ch };
        this.rebuildLineIndex();
        this.scrollToRow(a.row);
        this.renderWindow(this.chooseWindowStart(), true);
        this.updateGeometry(); this.ensureCaretVisible(); this.textarea.focus();
    }

    insertAtCaret(text) {
        const before = this.textarea.value;
        this.beforeInputSel = this.docSelection();
        this.textarea.setRangeText(text, this.textarea.selectionStart, this.textarea.selectionEnd, 'end');
        this.captureEdit(before, this.textarea.value, 'insertText');
        this.beforeInputValue = this.textarea.value;
        this.captureSelection(); this.ensureCaretVisible();
    }

    // Вставка из буфера: выделенное всегда заменяется вставленным текстом.
    // Без собственного обработчика браузер может схлопнуть выделение
    // виртуального окна и добавить строки вниз вместо замены —
    // поэтому обрабатываем paste полностью сами.
    handlePaste(e) {
        if (this.loading || !this.isOpen()) return;
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (!text) return;
        e.preventDefault();
        this.lastInputAt = performance.now();

        // Нативное выделение внутри окна надёжнее doc-координат:
        // его создал сам пользователь (или Ctrl+A) прямо сейчас.
        let s = this.textarea.selectionStart, en = this.textarea.selectionEnd;
        if (s === en && !this.selCollapsed()) {
            const [a, b] = this.orderedSel();
            s = this.offsetFromDocPos(a);
            en = this.offsetFromDocPos(b);
        }
        if (s > en) [s, en] = [en, s];

        const caretBefore = this.docSelection();
        const before = this.textarea.value;
        const clean = text.replace(/\r\n?/g, '\n');
        this.beforeInputSel = caretBefore;
        this.textarea.setSelectionRange(s, en);
        this.textarea.setRangeText(clean, s, en, 'end');
        this.captureEdit(before, this.textarea.value, 'insertFromPaste');
        this.beforeInputValue = this.textarea.value;

        const end = this.docSelection();
        this.selA = end.a; this.selH = end.h;
        this.restoreSelection();
        this.ensureCaretVisible();
        this.textarea.focus();
    }
}