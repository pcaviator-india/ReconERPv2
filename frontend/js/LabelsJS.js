let canvas;
let currentTemplateId = null;
let persistentPrintQueue = []; 
let printQueueItems = [];
let currentPreviewIndex = 0;
let isLiveDataView = false; 
let currentUnit = 'px';
let canvasMargin = 0; 
let canvasZoom = 1;
const DPI = 96;
let isMouseOverCanvas = false; // Track if mouse is over canvas viewport

// ─────────────────────────────────────────────────────────────
// LocalStorage Print Cache (Labels module)
// Allows per-item temporary text overrides for printing without modifying DB items.
// ─────────────────────────────────────────────────────────────
const LABELS_PRINT_CACHE_KEY = 'recon_labels_print_cache';
const CANVAS_SERIALIZE_PROPS = [
    'uid', 'isBarcode', 'db_col', 'elementName', 'barcodeFormat', 'showText',
    'fontFamily', 'fontSize', 'fillColor', 'rawTemplateText', 'isLiveBarcodeImage', 'textAlign'
];
let labelsPrintCache = { v: 1, entries: {} };
let queueEntryIdMap = {};   // printQueueItems index -> cache entry id
let staticQueueItems = [];  // static (non-DB) queue items

function loadLabelsPrintCache() {
    try {
        const raw = localStorage.getItem(LABELS_PRINT_CACHE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.v === 1 && parsed.entries) {
                labelsPrintCache = parsed;
            }
        }
    } catch (e) {
        console.warn('[Labels] Failed to load print cache from localStorage:', e);
        labelsPrintCache = { v: 1, entries: {} };
    }
    pruneOrphanedCacheEntries();
    updatePrintCacheCount();
}

function saveLabelsPrintCache() {
    try {
        labelsPrintCache.updatedAt = Date.now();
        localStorage.setItem(LABELS_PRINT_CACHE_KEY, JSON.stringify(labelsPrintCache));
        updatePrintCacheCount();
    } catch (e) {
        console.warn('[Labels] Failed to save print cache to localStorage:', e);
    }
}

function pruneOrphanedCacheEntries() {
    const activeIds = new Set();
    persistentPrintQueue.forEach(q => { if (q && q.entryId) activeIds.add(q.entryId); });
    staticQueueItems.forEach(q => { if (q && q.entryId) activeIds.add(q.entryId); });
    const entries = labelsPrintCache.entries || {};
    let changed = false;
    Object.keys(entries).forEach(entryId => {
        if (!activeIds.has(entryId)) {
            delete entries[entryId];
            changed = true;
        }
    });
    if (changed) saveLabelsPrintCache();
}

function clearLabelsPrintCache() {
    const activeIds = new Set();
    persistentPrintQueue.forEach(q => { if (q && q.entryId) activeIds.add(q.entryId); });
    staticQueueItems.forEach(q => { if (q && q.entryId) activeIds.add(q.entryId); });

    // Remove orphaned entries and clear temporary per-item text overrides while
    // keeping queued items intact so they revert cleanly to template/DB data.
    const nextEntries = {};
    Object.keys(labelsPrintCache.entries || {}).forEach(entryId => {
        if (activeIds.has(entryId)) {
            const existing = labelsPrintCache.entries[entryId];
            nextEntries[entryId] = {
                id: existing.id,
                labelName: existing.labelName,
                isStatic: !!existing.isStatic,
                textOverrides: {},
                updatedAt: Date.now()
            };
        }
    });
    labelsPrintCache = { v: 1, entries: nextEntries };
    saveLabelsPrintCache();

    if (canvas) {
        canvas.getObjects().forEach(obj => {
            if (!obj.isMarginOverlay) obj.printTextOverride = null;
        });
    }
    renderPersistentQueuePanel();
    rebuildPrintQueueArray();
}

function makeCacheEntryId() {
    return 'lbl_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
}

function ensureObjectUid(obj) {
    if (obj && !obj.isMarginOverlay && !obj.uid) {
        obj.uid = 'el_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    }
    return obj ? obj.uid : '';
}

function ensureCanvasObjectUids(targetCanvas) {
    const c = targetCanvas || canvas;
    if (!c) return;
    c.getObjects().forEach(obj => ensureObjectUid(obj));
}

function getNonMarginObjects(targetCanvas) {
    const c = targetCanvas || canvas;
    if (!c) return [];
    return c.getObjects().filter(o => !o.isMarginOverlay);
}

function getEntryTextOverride(entryId, obj, nonMarginIdx) {
    const entry = entryId && labelsPrintCache.entries ? labelsPrintCache.entries[entryId] : null;
    if (!entry || !entry.textOverrides) return undefined;
    const objKey = getCanvasObjectKey(obj, nonMarginIdx);
    if (Object.prototype.hasOwnProperty.call(entry.textOverrides, objKey)) {
        return entry.textOverrides[objKey];
    }
    const legacyKey = (obj.elementName || obj.type || 'obj') + '|' + nonMarginIdx;
    if (Object.prototype.hasOwnProperty.call(entry.textOverrides, legacyKey)) {
        return entry.textOverrides[legacyKey];
    }
    return undefined;
}

function setEntryTextOverride(entryId, obj, nonMarginIdx, value) {
    if (!entryId || !labelsPrintCache.entries || !labelsPrintCache.entries[entryId]) return;
    const objKey = getCanvasObjectKey(obj, nonMarginIdx);
    labelsPrintCache.entries[entryId].textOverrides = labelsPrintCache.entries[entryId].textOverrides || {};
    labelsPrintCache.entries[entryId].textOverrides[objKey] = value;
    labelsPrintCache.entries[entryId].updatedAt = Date.now();
    saveLabelsPrintCache();
}

function updatePrintCacheCount() {
    const el = document.getElementById('print-cache-count');
    if (el) {
        const overrideCount = Object.values(labelsPrintCache.entries || {}).filter(
            e => e && e.textOverrides && Object.keys(e.textOverrides).length > 0
        ).length;
        el.textContent = 'Print Cache: ' + overrideCount + ' edited';
    }
}

window.initLabelsModule = function() {
    if (typeof fabric === 'undefined') {
        setTimeout(window.initLabelsModule, 100);
        return;
    }

    const canvasEl = document.getElementById('labelCanvas');
    if (!canvasEl) return;

    // Re-entering Labels after switching modules replaces #labelCanvas in DOM;
    // dispose any orphaned Fabric instance so events & rendering bind to the new DOM.
    if (canvas && canvas.lowerCanvasEl !== canvasEl) {
        try { canvas.dispose(); } catch (e) {}
        canvas = null;
        isLiveDataView = false;
        currentPreviewIndex = 0;
    }

    if (!canvas) {
        canvas = new fabric.Canvas('labelCanvas', {
            backgroundColor: '#ffffff',
            preserveObjectStacking: true
        });

        // Make canvas globally accessible for debugging
        window.canvas = canvas;

        canvas.on('selection:created', handleObjectSelected);
        canvas.on('selection:updated', handleObjectSelected);
        canvas.on('selection:cleared', handleObjectCleared);
        canvas.on('object:modified', (e) => {
            if (!isLiveDataView) updateLayerTree();
            clearAlignmentLines();
            // Handle rotation snapping to 5° increments
            handleRotationSnap(e);
        });
        canvas.on('object:added', (e) => {
            if (e && e.target) ensureObjectUid(e.target);
            if (!isLiveDataView) updateLayerTree();
        });
        canvas.on('object:removed', () => { if (!isLiveDataView) updateLayerTree(); });
        canvas.on('object:moving', handleObjectMoving);
        canvas.on('object:rotating', handleRotationSnap);
        canvas.on('text:editing:entered', (e) => {
            const obj = e && e.target;
            if (obj && obj.type === 'textbox' && !obj.isMarginOverlay) {
                obj._textBeforeEdit = obj.text || '';
            }
        });
        canvas.on('text:editing:exited', (e) => {
            const obj = e && e.target;
            if (!obj || obj.type !== 'textbox' || obj.isMarginOverlay) return;
            const newText = obj.text || '';
            const changed = obj._textBeforeEdit !== undefined && newText !== obj._textBeforeEdit;
            delete obj._textBeforeEdit;
            if (!changed) return;

            if (isLiveDataView && printQueueItems.length > 0) {
                const entryId = queueEntryIdMap[currentPreviewIndex];
                const nonMarginIdx = getNonMarginObjects().indexOf(obj);
                if (entryId) {
                    setEntryTextOverride(entryId, obj, nonMarginIdx, newText);
                    renderPersistentQueuePanel();
                }
            } else {
                obj.rawTemplateText = newText;
            }
        });
        canvas.on('mouse:up', handleMouseUp);
        canvas.on('mouse:down', () => { clearAlignmentLines(); });

        // Ensure rotation/scaling always happens around object center
        // Rotation handle at center (aligned with corner points)
        fabric.Object.prototype.centeredRotation = true;
        fabric.Object.prototype.centeredScaling = true;

        canvas.calcOffset();
    }

    // Fix: Properly initialize and show the default Bootstrap tab on load (Templates tab)
    switchLabelsTab('templates');

    // Populate database columns list immediately with canonical columns
    populateDbColumnsDropdowns();
    ensureInventoryColumnsLoaded();
    startInventoryWatch();
    loadLabelsPrintCache();
    renderPersistentQueuePanel();
    rebuildPrintQueueArray();
    updateLayerTree();
    syncCanvasSizeInputs();
    console.log("BarTender-style Unified Labels module initialized with zoom, alignments, and barcode text properties.");
};

window.switchLabelsTab = function(tabName) {
    // Remove active from all buttons
    document.querySelectorAll('#labelTabs .nav-link').forEach(btn => btn.classList.remove('active'));
    // Remove show/active from all panes
    document.querySelectorAll('#labelTabContent .tab-pane').forEach(pane => {
        pane.classList.remove('show', 'active');
    });
    // Activate selected button and pane
    const btn = document.getElementById(tabName + '-tab');
    const pane = document.getElementById(tabName + '-pane');
    if (btn) btn.classList.add('active');
    if (pane) pane.classList.add('show', 'active');
    // If switching to templates, load the list
    if (tabName === 'templates' && typeof loadTemplatesList === 'function') {
        loadTemplatesList();
    }
};

const CANONICAL_PRODUCT_COLUMNS = [
    { key: 'geo', label: 'GEO Code' },
    { key: 'pn', label: 'Part Number (P/N)' },
    { key: 'name', label: 'Product Name' },
    { key: 'en', label: 'Description (EN)' },
    { key: 'es', label: 'Description (ES)' },
    { key: 'marca', label: 'Brand' },
    { key: 'category', label: 'Category' },
    { key: 'sub_category', label: 'Subcategory' },
    { key: 'supplier', label: 'Supplier' },
    { key: 'unit', label: 'Unit' },
    { key: 'cost', label: 'Cost' },
    { key: 'stock', label: 'Stock Level' },
    { key: 'min_qty', label: 'Min Qty' },
    { key: 'max_qty', label: 'Max Qty' },
    { key: 'eta', label: 'Lead Time' }
];

function ensureInventoryColumnsLoaded(retries = 100) {
    if (window.fullInventory && Array.isArray(window.fullInventory) && window.fullInventory.length > 0) {
        populateDbColumnsDropdowns(window.fullInventory[0]);
    } else if (retries > 0) {
        setTimeout(() => ensureInventoryColumnsLoaded(retries - 1), 100);
    } else {
        populateDbColumnsDropdowns({ geo: '', pn: '', en: '', es: '', marca: '', category: '' });
        populateDbColumnsDropdowns();
    }
}

// Watch for fullInventory to load (async sync from Products module)
// and populate DB columns when it becomes available
let inventoryWatchInterval = null;
function startInventoryWatch() {
    if (inventoryWatchInterval) return;
    // Check immediately in case inventory is already loaded
    if (window.fullInventory && Array.isArray(window.fullInventory) && window.fullInventory.length > 0) {
        populateDbColumnsDropdowns(window.fullInventory[0]);
        return;
    }
    inventoryWatchInterval = setInterval(() => {
        if (window.fullInventory && Array.isArray(window.fullInventory) && window.fullInventory.length > 0) {
            populateDbColumnsDropdowns(window.fullInventory[0]);
            clearInterval(inventoryWatchInterval);
            inventoryWatchInterval = null;
        }
    }, 500);
    // Auto-stop after 60 seconds
    setTimeout(() => {
        if (inventoryWatchInterval) {
            clearInterval(inventoryWatchInterval);
            inventoryWatchInterval = null;
        }
    }, 60000);
}

function populateDbColumnsDropdowns(sampleItem) {
    const dbColumnsListEl = document.getElementById('db-columns-list');
    const propDbColEl = document.getElementById('prop-db-col');
    if (!dbColumnsListEl || !propDbColEl) return;

    const currentSelectedVal = propDbColEl.value;
    dbColumnsListEl.innerHTML = '';
    propDbColEl.innerHTML = '<option value="">-- None (Static) --</option>';

    // 1. Populate canonical columns immediately
    CANONICAL_PRODUCT_COLUMNS.forEach(col => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'list-group-item list-group-item-action list-group-item-light py-1 px-2 small d-flex justify-content-between align-items-center';
        item.innerHTML = `<span><i class="bi bi-database me-1 text-primary"></i> ${col.label}</span><code class="text-muted" style="font-size: 10px;">{{${col.key}}}</code>`;
        item.title = `Click to bind {{${col.key}}}`;
        item.onclick = () => addDynamicField(col.key);
        dbColumnsListEl.appendChild(item);

        const opt = document.createElement('option');
        opt.value = col.key;
        opt.textContent = `${col.label} (${col.key})`;
        propDbColEl.appendChild(opt);
    });

    // 2. Discover extra custom columns from sampleItem
    if (sampleItem && typeof sampleItem === 'object') {
        const canonicalKeys = new Set(CANONICAL_PRODUCT_COLUMNS.map(c => c.key.toLowerCase()));
        Object.keys(sampleItem).forEach(col => {
            if (!canonicalKeys.has(col.toLowerCase()) && !col.startsWith('_')) {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'list-group-item list-group-item-action list-group-item-light py-1 px-2 small d-flex justify-content-between align-items-center';
                item.innerHTML = `<span><i class="bi bi-tag me-1 text-secondary"></i> ${col}</span><code class="text-muted" style="font-size: 10px;">{{${col}}}</code>`;
                item.title = `Click to bind {{${col}}}`;
                item.onclick = () => addDynamicField(col);
                dbColumnsListEl.appendChild(item);

                const opt = document.createElement('option');
                opt.value = col;
                opt.textContent = col;
                propDbColEl.appendChild(opt);
            }
        });
    }

    if (currentSelectedVal) {
        propDbColEl.value = currentSelectedVal;
    }
}

function syncCanvasSizeInputs() {
    if (!canvas) return;
    let wPx = canvas.width;
    let hPx = canvas.height;
    let valW = wPx, valH = hPx;
    let valMargin = canvasMargin;

    if (currentUnit === 'in') {
        valW = +(wPx / DPI).toFixed(2);
        valH = +(hPx / DPI).toFixed(2);
        valMargin = +(canvasMargin / DPI).toFixed(2);
    } else if (currentUnit === 'cm') {
        valW = +((wPx / DPI) * 2.54).toFixed(2);
        valH = +((hPx / DPI) * 2.54).toFixed(2);
        valMargin = +((canvasMargin / DPI) * 2.54).toFixed(2);
    } else if (currentUnit === 'mm') {
        valW = +((wPx / DPI) * 25.4).toFixed(1);
        valH = +((hPx / DPI) * 25.4).toFixed(1);
        valMargin = +((canvasMargin / DPI) * 25.4).toFixed(1);
    }

    const wInput = document.getElementById('prop-canvas-w');
    const hInput = document.getElementById('prop-canvas-h');
    const marginInput = document.getElementById('prop-canvas-margin');
    if (wInput) wInput.value = valW;
    if (hInput) hInput.value = valH;
    if (marginInput) marginInput.value = valMargin;
}

function changeCanvasUnit(newUnit) {
    currentUnit = newUnit;
    syncCanvasSizeInputs();
}

function updateCanvasFromProperties() {
    let valW = parseFloat(document.getElementById('prop-canvas-w').value) || 100;
    let valH = parseFloat(document.getElementById('prop-canvas-h').value) || 100;
    let valMargin = parseFloat(document.getElementById('prop-canvas-margin')?.value) || 0;
    let wPx = valW, hPx = valH, mPx = valMargin;

    if (currentUnit === 'in') {
        wPx = Math.round(valW * DPI);
        hPx = Math.round(valH * DPI);
        mPx = Math.round(valMargin * DPI);
    } else if (currentUnit === 'cm') {
        wPx = Math.round((valW / 2.54) * DPI);
        hPx = Math.round((valH / 2.54) * DPI);
        mPx = Math.round((valMargin / 2.54) * DPI);
    } else if (currentUnit === 'mm') {
        wPx = Math.round((valW / 25.4) * DPI);
        hPx = Math.round((valH / 25.4) * DPI);
        mPx = Math.round((valMargin / 25.4) * DPI);
    }

    // 1. Set dimensions using Fabric.js built-in API
    canvas.setDimensions({
        width: wPx,
        height: hPx
    });

    // 2. Forcefully override height and width on Fabric's wrapper element container
    if (canvas.wrapperEl) {
        canvas.wrapperEl.style.width = wPx + 'px';
        canvas.wrapperEl.style.height = hPx + 'px';
    }

    // 3. Forcefully override height and width on the lower and upper HTML canvas elements
    if (canvas.lowerCanvasEl) {
        canvas.lowerCanvasEl.style.width = wPx + 'px';
        canvas.lowerCanvasEl.style.height = hPx + 'px';
    }
    if (canvas.upperCanvasEl) {
        canvas.upperCanvasEl.style.width = wPx + 'px';
        canvas.upperCanvasEl.style.height = hPx + 'px';
    }

    canvasMargin = mPx;
    redrawMarginOverlay();
    canvas.renderAll();
}

function zoomCanvas(factor) {
    if (factor < 1) {
        canvasZoom = Math.max(0.3, canvasZoom * 0.9);
    } else {
        canvasZoom = Math.min(3.0, canvasZoom * 1.1);
    }
    applyCanvasZoom();
}

function resetCanvasZoom() {
    canvasZoom = 1.0;
    applyCanvasZoom();
}

function applyCanvasZoom() {
    const scaler = document.getElementById('canvas-scaler');
    if (scaler) {
        scaler.style.transform = `scale(${canvasZoom})`;
    }
    
    const indicator = document.getElementById('zoom-indicator');
    if (indicator) {
        indicator.textContent = `${Math.round(canvasZoom * 100)}%`;
    }
}

// Enable Mouse Wheel Zooming over the Canvas Viewport (Blocks browser zoom and scales canvas instead)
document.addEventListener('DOMContentLoaded', () => {
    const viewport = document.getElementById('canvas-viewport');
    if (viewport) {
        // Track mouse position over canvas
        viewport.addEventListener('mouseenter', () => { isMouseOverCanvas = true; });
        viewport.addEventListener('mouseleave', () => { isMouseOverCanvas = false; });
        
        viewport.addEventListener('wheel', function(e) {
            // Only block browser zoom when mouse is over canvas viewport
            if (isMouseOverCanvas && e.ctrlKey) { 
                e.preventDefault(); // Stop browser from zooming the web page
                e.stopPropagation(); // Prevent event from bubbling up
                if (e.deltaY < 0) {
                    zoomCanvas(1.1); // Zoom in
                } else {
                    zoomCanvas(0.9); // Zoom out
                }
            }
        }, { passive: false });
    }
});

function redrawMarginOverlay() {
    const existing = canvas.getObjects().find(o => o.isMarginOverlay);
    if (existing) canvas.remove(existing);

    // Always draw a boundary representation so the canvas wrapper and visual bounds match perfectly
    const marginRect = new fabric.Rect({
        left: canvasMargin || 0,
        top: canvasMargin || 0,
        width: canvas.width - ((canvasMargin || 0) * 2),
        height: canvas.height - ((canvasMargin || 0) * 2),
        fill: 'transparent',
        stroke: canvasMargin > 0 ? '#ff9800' : 'transparent', // Orange dashed if margin exists, invisible border if 0
        strokeWidth: 1,
        strokeDashArray: canvasMargin > 0 ? [4, 4] : null,
        selectable: false,
        evented: false,
        isMarginOverlay: true
    });
    
    canvas.add(marginRect);
    marginRect.sendToBack();
}

// Smart Alignment & Snapping Engine
let alignmentLines = [];

function clearAlignmentLines() {
    alignmentLines.forEach(line => canvas.remove(line));
    alignmentLines = [];
    canvas.renderAll();
}

// Check if snapping is enabled via checkbox
function isSnappingEnabled() {
    const checkbox = document.getElementById('snapping-toggle');
    return checkbox ? checkbox.checked : true;
}

function handleObjectMoving(e) {
    const obj = e.target;
    clearAlignmentLines();

    // If snapping is disabled, don't do anything during move
    if (!isSnappingEnabled()) return;

    const canvasWidth = canvas.width;
    const canvasHeight = canvas.height;
    const objectCenter = obj.getCenterPoint();
    const objectWidth = obj.getScaledWidth();
    const objectHeight = obj.getScaledHeight();

    // Increased threshold from 5 to 10 for softer snapping
    const threshold = 10; 
    let snapX = null;
    let snapY = null;

    const canvasCenterX = canvasWidth / 2;
    const canvasCenterY = canvasHeight / 2;

    if (Math.abs(objectCenter.x - canvasCenterX) < threshold) {
        snapX = canvasCenterX - (objectWidth / 2);
        drawVerticalGuide(canvasCenterX);
    }
    if (Math.abs(objectCenter.y - canvasCenterY) < threshold) {
        snapY = canvasCenterY - (objectHeight / 2);
        drawHorizontalGuide(canvasCenterY);
    }

    canvas.getObjects().forEach(target => {
        if (target === obj || target.isMarginOverlay) return;

        const targetCenter = target.getCenterPoint();
        const targetWidth = target.getScaledWidth();
        const targetHeight = target.getScaledHeight();

        if (Math.abs(objectCenter.x - targetCenter.x) < threshold) {
            snapX = targetCenter.x - (objectWidth / 2);
            drawVerticalGuide(targetCenter.x);
        }
        if (Math.abs(objectCenter.y - targetCenter.y) < threshold) {
            snapY = targetCenter.y - (objectHeight / 2);
            drawHorizontalGuide(targetCenter.y);
        }

        if (Math.abs(obj.left - target.left) < threshold) {
            snapX = target.left;
            drawVerticalGuide(target.left);
        }
        const objRight = obj.left + objectWidth;
        const targetRight = target.left + targetWidth;
        if (Math.abs(objRight - targetRight) < threshold) {
            snapX = targetRight - objectWidth;
            drawVerticalGuide(targetRight);
        }
    });

    if (snapX !== null) obj.set('left', snapX);
    if (snapY !== null) obj.set('top', snapY);
    
    // Update coordinates to fix control positions (markers)
    if (snapX !== null || snapY !== null) {
        obj.setCoords();
    }
}

// Snap on mouse up for more precise positioning
function handleMouseUp(e) {
    clearAlignmentLines();
    
    const obj = e.target;
    if (!obj || !isSnappingEnabled()) return;
    
    const canvasWidth = canvas.width;
    const canvasHeight = canvas.height;
    const objectCenter = obj.getCenterPoint();
    const objectWidth = obj.getScaledWidth();
    const objectHeight = obj.getScaledHeight();

    const threshold = 10;
    let snapX = null;
    let snapY = null;

    const canvasCenterX = canvasWidth / 2;
    const canvasCenterY = canvasHeight / 2;

    // Canvas center snapping
    if (Math.abs(objectCenter.x - canvasCenterX) < threshold) {
        snapX = canvasCenterX - (objectWidth / 2);
        drawVerticalGuide(canvasCenterX);
    }
    if (Math.abs(objectCenter.y - canvasCenterY) < threshold) {
        snapY = canvasCenterY - (objectHeight / 2);
        drawHorizontalGuide(canvasCenterY);
    }

    // Object-to-object snapping
    canvas.getObjects().forEach(target => {
        if (target === obj || target.isMarginOverlay) return;

        const targetCenter = target.getCenterPoint();
        const targetWidth = target.getScaledWidth();
        const targetHeight = target.getScaledHeight();

        if (Math.abs(objectCenter.x - targetCenter.x) < threshold) {
            snapX = targetCenter.x - (objectWidth / 2);
            drawVerticalGuide(targetCenter.x);
        }
        if (Math.abs(objectCenter.y - targetCenter.y) < threshold) {
            snapY = targetCenter.y - (objectHeight / 2);
            drawHorizontalGuide(targetCenter.y);
        }

        if (Math.abs(obj.left - target.left) < threshold) {
            snapX = target.left;
            drawVerticalGuide(target.left);
        }
        const objRight = obj.left + objectWidth;
        const targetRight = target.left + targetWidth;
        if (Math.abs(objRight - targetRight) < threshold) {
            snapX = targetRight - objectWidth;
            drawVerticalGuide(targetRight);
        }
    });

    if (snapX !== null) obj.set('left', snapX);
    if (snapY !== null) obj.set('top', snapY);
    
    if (snapX !== null || snapY !== null) {
        obj.setCoords();
        canvas.renderAll();
    }
}

// Handle rotation snapping to 5-degree increments
function handleRotationSnap(e) {
    const obj = e.target;
    if (!obj) return;
    
    // Check if rotation snapping is enabled via checkbox or Shift key
    const checkbox = document.getElementById('rotation-snap-toggle');
    const rotationSnapEnabled = checkbox ? checkbox.checked : false;
    const useShift = e.shiftKey;
    
    if (!rotationSnapEnabled && !useShift) return;
    
    const increment = 5;
    const currentAngle = obj.angle || 0;
    const snappedAngle = Math.round(currentAngle / increment) * increment;
    
    if (Math.abs(currentAngle - snappedAngle) > 0.1) {
        obj.set('angle', snappedAngle);
        obj.setCoords();
        canvas.renderAll();
    }
}

function drawVerticalGuide(xCoord) {
    const line = new fabric.Line([xCoord, 0, xCoord, canvas.height], {
        stroke: 'red',
        strokeWidth: 1,
        strokeDashArray: [3, 3],
        selectable: false,
        evented: false
    });
    canvas.add(line);
    alignmentLines.push(line);
}

function drawHorizontalGuide(yCoord) {
    const line = new fabric.Line([0, yCoord, canvas.width, yCoord], {
        stroke: 'red',
        strokeWidth: 1,
        strokeDashArray: [3, 3],
        selectable: false,
        evented: false
    });
    canvas.add(line);
    alignmentLines.push(line);
}

function addDynamicField(columnName) {
    if (isLiveDataView) refreshCanvasPlaceholderData();

    const textObj = new fabric.Textbox(`{{${columnName}}}`, {
        left: Math.max(30, canvasMargin + 10), top: Math.max(30, canvasMargin + 10), width: 180, fontSize: 16, fontFamily: 'Arial', fill: '#000000', textAlign: 'left', editable: true,
        centeredRotation: true, centeredScaling: true, rotatingPointOffset: 0
    });
    textObj.db_col = columnName;
    textObj.rawTemplateText = `{{${columnName}}}`;
    textObj.elementName = columnName + " Field";

    canvas.add(textObj);
    textObj.setCoords();
    canvas.setActiveObject(textObj);
    if (canvasMargin > 0) redrawMarginOverlay();
    canvas.renderAll();

    if (isLiveDataView) refreshCanvasLiveData();
    updateLayerTree();
}

function addTextbox() {
    if (isLiveDataView) refreshCanvasPlaceholderData();

    const textObj = new fabric.Textbox('Static Text', {
        left: Math.max(30, canvasMargin + 10), top: Math.max(30, canvasMargin + 10), width: 150, fontSize: 16, fontFamily: 'Arial', fill: '#000000', textAlign: 'left', editable: true,
        centeredRotation: true, centeredScaling: true, rotatingPointOffset: 0
    });
    textObj.rawTemplateText = 'Static Text';
    textObj.elementName = "Text Block";

    canvas.add(textObj);
    textObj.setCoords();
    canvas.setActiveObject(textObj);
    if (canvasMargin > 0) redrawMarginOverlay();
    canvas.renderAll();

    if (isLiveDataView) refreshCanvasLiveData();
    updateLayerTree();
}

function addBarcode() {
    if (isLiveDataView) refreshCanvasPlaceholderData();

    const barcodeObj = new fabric.Rect({
        left: Math.max(30, canvasMargin + 10), top: Math.max(80, canvasMargin + 10), width: 180, height: 70, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, rx: 2, ry: 2,
        centeredRotation: true, centeredScaling: true, rotatingPointOffset: 0
    });
    
    barcodeObj.isBarcode = true;
    barcodeObj.db_col = 'geo'; 
    barcodeObj.elementName = "Barcode (CODE128)";
    barcodeObj.barcodeFormat = "CODE128";
    barcodeObj.showText = true;
    barcodeObj.fontFamily = "monospace";
    barcodeObj.fontSize = 12;
    barcodeObj.textAlign = "center"; // Barcode text alignment option
    barcodeObj.fillColor = "#000000";
    barcodeObj.rawTemplateText = "{{geo}}";
    
    canvas.add(barcodeObj);
    barcodeObj.setCoords();
    canvas.setActiveObject(barcodeObj);
    if (canvasMargin > 0) redrawMarginOverlay();
    canvas.renderAll();

    if (isLiveDataView) refreshCanvasLiveData();
    updateLayerTree();
}

function updateLayerTree() {
    const layerListEl = document.getElementById('layer-list');
    if (!layerListEl || !canvas) return;
    layerListEl.innerHTML = '';

    const objects = canvas.getObjects().filter(o => !o.isMarginOverlay);
    if (objects.length === 0) {
        layerListEl.innerHTML = '<li class="list-group-item text-muted small fst-italic">No layers on canvas</li>';
        return;
    }

    objects.forEach((obj, idx) => {
        const li = document.createElement('li');
        li.className = 'list-group-item list-group-item-action d-flex justify-content-between align-items-center py-1 px-2 small';
        li.innerHTML = `<span>${idx + 1}. ${obj.elementName || obj.type}</span>`;
        li.style.cursor = 'pointer';
        li.onclick = () => { canvas.setActiveObject(obj); canvas.renderAll(); };
        layerListEl.appendChild(li);
    });
}

function getCanvasObjectKey(obj, idx) {
    if (!obj) return 'obj_' + (idx !== undefined ? idx : '');
    if (obj.uid) return 'uid_' + obj.uid;
    if (obj.db_col) return 'col_' + obj.db_col;
    if (obj.elementName) return 'name_' + obj.elementName;
    return (obj.type || 'obj') + '_' + (idx !== undefined ? idx : '');
}

function handleObjectSelected(e) {
    const obj = e.selected[0];
    if (!obj || obj.isMarginOverlay) return;

    document.getElementById('canvas-properties').style.display = 'none';
    document.getElementById('object-properties').style.display = 'block';

    document.getElementById('prop-name').value = obj.elementName || '';
    document.getElementById('prop-text').value = isLiveDataView ? (obj.text || '') : (obj.rawTemplateText || obj.text || '');
    document.getElementById('prop-db-col').value = obj.db_col || '';
    document.getElementById('prop-font').value = obj.fontFamily || 'Arial';
    document.getElementById('prop-fontsize').value = obj.fontSize || 16;
    
    // Toggle barcode vs textbox specific property blocks
    const barcodeFields = document.getElementById('barcode-specific-properties');
    const standardTextAlignContainer = document.getElementById('standard-text-align-container');

    if (barcodeFields) {
        barcodeFields.style.display = obj.isBarcode ? 'block' : 'none';
    }
    if (standardTextAlignContainer) {
        standardTextAlignContainer.style.display = obj.isBarcode ? 'none' : 'block';
    }

    if (obj.isBarcode) {
        const showTextChk = document.getElementById('prop-barcode-showtext');
        if (showTextChk) showTextChk.checked = obj.showText !== false;
        
        const alignSel = document.getElementById('prop-barcode-align');
        if (alignSel) alignSel.value = obj.textAlign || 'center';
    } else {
        const textAlignSel = document.getElementById('prop-text-align');
        if (textAlignSel) textAlignSel.value = obj.textAlign || 'left';
    }
}

function handleObjectCleared() {
    document.getElementById('canvas-properties').style.display = 'block';
    document.getElementById('object-properties').style.display = 'none';
    syncCanvasSizeInputs();
}

// Helper to always fetch the *currently selected* live data row/item
function getCurrentLiveItem() {
    // 1. Check if there's an explicit active/current live item variable
    if (typeof currentLiveItem !== 'undefined' && currentLiveItem) return currentLiveItem;
    if (typeof currentLiveDataSample !== 'undefined' && currentLiveDataSample) return currentLiveDataSample;
    if (typeof activeLiveDataItem !== 'undefined' && activeLiveDataItem) return activeLiveDataItem;
    
    // 2. Check if liveData exists and look up by current index (e.g., pagination/row selector)
    if (typeof liveData !== 'undefined' && Array.isArray(liveData) && liveData.length > 0) {
        let idx = (typeof currentLiveIndex !== 'undefined') ? currentLiveIndex : 
                  (typeof selectedRowIndex !== 'undefined') ? selectedRowIndex : 0;
        return liveData[idx] || liveData[0] || {};
    }
    return {};
}

function updateProperty(property, value) {
    const activeObj = canvas.getActiveObject();
    if (!activeObj || activeObj.isMarginOverlay) return;

    const sampleItem = getCurrentLiveItem();

    if (property === 'name') {
        activeObj.elementName = value;
        updateLayerTree();
    } else if (property === 'db_col') {
        activeObj.db_col = value;
        if (value && activeObj.type === 'textbox') {
            activeObj.rawTemplateText = `{{${value}}}`;
        }
        if (isLiveDataView) {
            refreshCanvasLiveData();
        } else {
            refreshCanvasPlaceholderData();
        }
    } else if (property === 'text') {
        ensureObjectUid(activeObj);
        if (isLiveDataView && printQueueItems && printQueueItems.length > 0) {
            // Live Data View: save a temporary override for ONLY the currently
            // previewed queue item's entryId. Never mutate rawTemplateText or
            // pollute canvas objects or other queued/new items.
            const entryId = queueEntryIdMap[currentPreviewIndex];
            const nonMarginIdx = getNonMarginObjects().indexOf(activeObj);
            if (entryId) {
                setEntryTextOverride(entryId, activeObj, nonMarginIdx, value);
                renderPersistentQueuePanel();
            }
            if (activeObj.isBarcode) {
                refreshCanvasLiveData();
            } else {
                activeObj.set('text', value);
                canvas.renderAll();
            }
        } else {
            // Template Design Mode: edits only the template element definition,
            // never overwriting per-item temporary print overrides.
            activeObj.rawTemplateText = value;
            activeObj.set('text', value);
            canvas.renderAll();
        }
    } else if (property === 'showText' || property === 'barcodeFormat') {
        activeObj[property] = value;
        if (isLiveDataView && activeObj.isBarcode) {
            updateBarcodeObjectLive(activeObj, sampleItem);
        }
    } else if (property === 'textAlign') {
        activeObj.textAlign = value;
        if (activeObj.type === 'textbox') {
            activeObj.set('textAlign', value);
            activeObj.dirty = true;
            if (typeof activeObj.initDimensions === 'function') {
                activeObj.initDimensions();
            }
            activeObj.setCoords();
        }
        if (isLiveDataView && activeObj.isBarcode) {
            activeObj.textAlign = value;
            updateBarcodeObjectLive(activeObj, sampleItem);
        }
        canvas.renderAll();
    } else if (property === 'fontFamily' || property === 'fontSize') {
        activeObj.set(property, value);
        if (activeObj.type === 'textbox') {
            activeObj.set(property, value);
            activeObj.dirty = true;
            if (typeof activeObj.initDimensions === 'function') {
                activeObj.initDimensions();
            }
            activeObj.setCoords();
        }
        if (isLiveDataView && activeObj.isBarcode) {
            activeObj[property] = value;
            updateBarcodeObjectLive(activeObj, sampleItem);
        }
        canvas.renderAll();
    } else {
        activeObj.set(property, value);
        canvas.renderAll();
    }
}

function deleteSelectedObject() {
    const activeObj = canvas.getActiveObject();
    if (activeObj && !activeObj.isMarginOverlay) {
        canvas.remove(activeObj);
        canvas.discardActiveObject();
        canvas.renderAll();
        handleObjectCleared();
        updateLayerTree();
    }
}

function createNewLabel() {
    if (confirm("Clear canvas and start a new label? Unsaved changes will be lost.")) {
        if (isLiveDataView) toggleLiveDataView();
        canvas.clear();
        canvas.setBackgroundColor('#ffffff', () => { canvas.renderAll(); });
        currentTemplateId = null;
        canvasMargin = 0;
        resetCanvasZoom();
        const nameInput = document.getElementById('template-name-input');
        if (nameInput) nameInput.value = "New Label Template";
        updateLayerTree();
        handleObjectCleared();
    }
}

function saveTemplateJSON() {
    const active = canvas.getActiveObject();
    if (active && active.isEditing && typeof active.exitEditing === 'function') {
        active.exitEditing();
    }
    let wasInLive = isLiveDataView;
    if (wasInLive) refreshCanvasPlaceholderData();
    ensureCanvasObjectUids();

    const marginOverlay = canvas.getObjects().find(o => o.isMarginOverlay);
    if (marginOverlay) canvas.remove(marginOverlay);

    const canvasJson = canvas.toJSON(CANVAS_SERIALIZE_PROPS);

    if (marginOverlay) {
        canvas.add(marginOverlay);
        marginOverlay.sendToBack();
    }
    if (wasInLive) refreshCanvasLiveData();

    const templateData = {
        templateId: currentTemplateId || "template_" + Date.now(),
        templateName: document.getElementById('template-name-input')?.value || "Default Label",
        elementsJson: JSON.stringify(canvasJson),

        // ===== ADD THESE =====
        canvasWidth:  canvas.width,
        canvasHeight: canvas.height
        // =====================
    };

    (async function () {
      try {
        const res = await RECON_API.saveLabelTemplate(templateData);
        alert(res.message || "Template saved successfully!");
        currentTemplateId = templateData.templateId;
        loadTemplatesList();
      } catch (err) {
        console.error("Failed to save template:", err);
        alert("Error saving template.");
      }
    })();;
}

function loadTemplatesList() {
    (async function () {
      try {
        const templates = await RECON_API.getLabelTemplates();
        const tbody = document.querySelector('#templates-table tbody');
        if (!tbody) return;
        tbody.innerHTML = '';

        if (!templates || !Array.isArray(templates) || templates.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted">No saved templates found.</td></tr>';
            return;
        }

        templates.forEach((t) => {
            tbody.innerHTML += `
                <tr>
                    <td><code>${t.templateId}</code></td>
                    <td class="fw-bold">${t.templateName}</td>
                    <td class="small text-muted">${new Date(t.updatedAt).toLocaleString()}</td>
                    <td>
                        <button class="btn btn-outline-primary btn-sm me-1 p-1 px-2" title="Edit Template" onclick="loadTemplateIntoCanvas('${t.templateId}')">✏️ Edit</button>
                        <button class="btn btn-outline-danger btn-sm p-1 px-2" title="Delete Template" onclick="deleteTemplateFromDb('${t.templateId}')">🗑️</button>
                    </td>
                </tr>
            `;
        });
      } catch (err) {
        console.error("Failed to load templates:", err);
      }
    })();
}

function loadTemplateIntoCanvas(templateId) {
    if (isLiveDataView) toggleLiveDataView();

    (async function () {
      try {
        const template = await RECON_API.getLabelTemplates(templateId);
        if (template && template.elementsJson) {
            currentTemplateId = template.templateId;

            const nameInput = document.getElementById('template-name-input');
            if (nameInput) nameInput.value = template.templateName;

            // ===== RESTORE SIZE =====
            if (template.canvasWidth && template.canvasHeight) {
                canvas.setWidth(template.canvasWidth);
                canvas.setHeight(template.canvasHeight);

                const el = canvas.getElement();
                if (el) {
                    el.width  = template.canvasWidth;
                    el.height = template.canvasHeight;
                }
            }
            // ========================

            let cleanJson = template.elementsJson.replace(/"alphabetical"/g, '"alphabetic"');

            canvas.loadFromJSON(cleanJson, () => {
                canvas.getObjects().forEach(o => {
                    ensureObjectUid(o);
                    if (!o.rawTemplateText && o.text) o.rawTemplateText = o.text;
                    o.printTextOverride = null;
                    if (o.isLiveBarcodeImage) restoreBarcodePlaceholder(o);
                });

                if (canvasMargin > 0) redrawMarginOverlay();
                canvas.renderAll();
                updateLayerTree();
                syncCanvasSizeInputs();

                const designerTabBtn = document.getElementById('designer-tab');
                if (designerTabBtn) {
                    bootstrap.Tab.getOrCreateInstance(designerTabBtn).show();
                }
            });
        }
      } catch (err) {
        console.error("Failed to load template:", err);
      }
    })();
}

function deleteTemplateFromDb(templateId) {
    if (confirm("Delete this template?")) {
        (async function () {
      try {
        await RECON_API.deleteLabelTemplate(templateId);
        currentTemplateId = null;
        document.getElementById('template-name-input').value = '';
        canvas.clear();
        loadTemplatesList();
      } catch (err) {
        console.error("Failed to delete template:", err);
        alert("Error deleting template.");
      }
    })();
    }
}

// Queue & Product Search Logic
function filterPrintProducts(query) {
    const container = document.getElementById('print-product-selection-list');
    if (!container) return;

    if (!query || query.trim().length < 2) {
        container.innerHTML = '<div class="text-center text-muted small py-2">Type at least 2 characters to search products...</div>';
        return;
    }

    if (!window.fullInventory || !Array.isArray(window.fullInventory)) {
        container.innerHTML = '<div class="text-center text-danger small py-2">Inventory not loaded yet.</div>';
        return;
    }

    // Same multi-term logic that works in ProductsJS
    var terms = query.toLowerCase().split(/\s+/).filter(function(t) { return t.length > 0; });

    var matches = window.fullInventory.filter(function(item) {
        var combinedSearch = (
            String(item.geo || '') +
            String(item.pn || '') +
            String(item.en || '') +
            String(item.es || '') +
            String(item.marca || '')
        ).toLowerCase();

        return terms.every(function(term) {
            return combinedSearch.includes(term);
        });
    }).slice(0, 25);

    if (matches.length === 0) {
        container.innerHTML = '<div class="text-center text-muted small py-2">No matching products found.</div>';
        return;
    }

    container.innerHTML = '';
        matches.forEach(function(item) {
        var idx = window.fullInventory.indexOf(item);

        var displayName = item.es || item.en || item.geo || 'Unnamed Item';
        var secondLine = '';

        if (item.es && item.en && item.es !== item.en) {
            secondLine = '<div class="text-muted" style="font-size: 10px;">EN: <strong>' + item.en + '</strong></div>';
        }

        container.innerHTML += `
            <div class="list-group-item d-flex justify-content-between align-items-center py-1 px-2">
                <div>
                    <span class="small fw-bold">${displayName}</span>
                    ${secondLine}
                    <div class="text-muted" style="font-size: 10px;">GEO: <strong>${item.geo || 'N/A'}</strong></div>
                </div>
                <button class="btn btn-outline-success btn-sm py-0 px-2" onclick="addProductToPersistentQueue(${idx})">+ Add</button>
            </div>`;
    });
}

function addProductToPersistentQueue(inventoryIdx) {
    const item = window.fullInventory[inventoryIdx];
    if (!item) return;

    const existing = persistentPrintQueue.find(qItem => qItem.inventoryIdx === inventoryIdx);
    if (existing) {
        existing.qty += 1;
    } else {
        const entryId = makeCacheEntryId();
        labelsPrintCache.entries[entryId] = {
            id: entryId,
            labelName: item.en || item.es || item.geo || 'Unnamed',
            isStatic: false,
            textOverrides: {},
            updatedAt: Date.now()
        };
        saveLabelsPrintCache();
        persistentPrintQueue.push({ inventoryIdx: inventoryIdx, item: item, qty: 1, entryId: entryId });
    }
    renderPersistentQueuePanel();
    rebuildPrintQueueArray();
}

function addStaticQueueItem(fields) {
    if (!fields) fields = {};
    const labelName = (fields.labelName || 'Static Label').trim() || 'Static Label';
    const staticFields = {
        geo: (fields.geo || '').trim(),
        pn: (fields.pn || '').trim(),
        en: (fields.en || '').trim(),
        es: (fields.es || '').trim(),
        marca: (fields.marca || '').trim()
    };
    const qty = parseInt(fields.qty) || 1;
    const entryId = makeCacheEntryId();
    labelsPrintCache.entries[entryId] = {
        id: entryId,
        labelName: labelName,
        isStatic: true,
        staticFields: staticFields,
        textOverrides: {},
        updatedAt: Date.now()
    };
    saveLabelsPrintCache();
    staticQueueItems.push({ entryId: entryId, labelName: labelName, staticFields: staticFields, qty: qty });
    renderPersistentQueuePanel();
    rebuildPrintQueueArray();
}

window.addStaticLabelFromForm = function() {
    const nameEl = document.getElementById('static-label-name');
    const geoEl = document.getElementById('static-label-geo');
    const pnEl = document.getElementById('static-label-pn');
    const enEl = document.getElementById('static-label-en');
    const esEl = document.getElementById('static-label-es');
    const qtyEl = document.getElementById('static-label-qty');
    if (!nameEl || !geoEl || !pnEl || !enEl || !esEl || !qtyEl) return;

    addStaticQueueItem({
        labelName: nameEl.value,
        geo: geoEl.value,
        pn: pnEl.value,
        en: enEl.value,
        es: esEl.value,
        qty: qtyEl.value
    });

    // Clear form
    nameEl.value = '';
    geoEl.value = '';
    pnEl.value = '';
    enEl.value = '';
    esEl.value = '';
    qtyEl.value = '1';
};

function updateQueueItemQty(index, newQty) {
    const qty = parseInt(newQty);
    if (qty > 0) persistentPrintQueue[index].qty = qty;
    rebuildPrintQueueArray();
}

function updateStaticQueueItemQty(index, newQty) {
    const qty = parseInt(newQty);
    if (qty > 0) staticQueueItems[index].qty = qty;
    rebuildPrintQueueArray();
}

function removeQueueItem(index) {
    const qObj = persistentPrintQueue[index];
    if (qObj && qObj.entryId) {
        delete labelsPrintCache.entries[qObj.entryId];
        saveLabelsPrintCache();
    }
    persistentPrintQueue.splice(index, 1);
    renderPersistentQueuePanel();
    rebuildPrintQueueArray();
    if (persistentPrintQueue.length === 0 && staticQueueItems.length === 0 && isLiveDataView) {
        toggleLiveDataView();
    }
}

function removeStaticQueueItem(index) {
    const qObj = staticQueueItems[index];
    if (qObj && qObj.entryId) {
        delete labelsPrintCache.entries[qObj.entryId];
        saveLabelsPrintCache();
    }
    staticQueueItems.splice(index, 1);
    renderPersistentQueuePanel();
    rebuildPrintQueueArray();
    if (persistentPrintQueue.length === 0 && staticQueueItems.length === 0 && isLiveDataView) {
        toggleLiveDataView();
    }
}

function renderPersistentQueuePanel() {
    const panel = document.getElementById('print-queue-panel');
    const countEl = document.getElementById('queue-count');
    if (!panel || !countEl) return;

    const total = persistentPrintQueue.length + staticQueueItems.length;
    countEl.textContent = total;

    if (total === 0) {
        panel.innerHTML = '<div class="text-center text-muted small py-1 fst-italic">No products added yet. Click [+] from search results or add a static label below.</div>';
        return;
    }

    panel.innerHTML = '';
    persistentPrintQueue.forEach((qObj, idx) => {
        const displayName = qObj.item.en || qObj.item.es || qObj.item.geo || 'Unnamed';
        const entry = labelsPrintCache.entries[qObj.entryId];
        const hasOverride = entry && entry.textOverrides && Object.keys(entry.textOverrides).length > 0 ? ' <span class="badge bg-warning text-dark" style="font-size:9px;">edited</span>' : '';
        panel.innerHTML += `
            <div class="list-group-item d-flex justify-content-between align-items-center py-1 px-2 bg-white mb-1 border rounded">
                <div class="text-truncate me-2" style="max-width: 150px;">
                    <div class="small fw-bold text-truncate">${displayName}${hasOverride}</div>
                    <div class="text-muted" style="font-size: 10px;">GEO: ${qObj.item.geo || 'N/A'} <span class="badge bg-info text-dark" style="font-size:8px;">DB</span></div>
                </div>
                <div class="d-flex align-items-center gap-1">
                    <input type="number" class="form-control form-control-sm text-center p-0" value="${qObj.qty}" min="1" style="width: 45px; height: 24px; font-size: 11px;" onchange="updateQueueItemQty(${idx}, this.value)">
                    <button class="btn btn-outline-danger btn-sm py-0 px-1" style="font-size: 10px;" onclick="removeQueueItem(${idx})">✕</button>
                </div>
            </div>`;
    });
    staticQueueItems.forEach((qObj, idx) => {
        const entry = labelsPrintCache.entries[qObj.entryId];
        const hasOverride = entry && entry.textOverrides && Object.keys(entry.textOverrides).length > 0 ? ' <span class="badge bg-warning text-dark" style="font-size:9px;">edited</span>' : '';
        panel.innerHTML += `
            <div class="list-group-item d-flex justify-content-between align-items-center py-1 px-2 bg-light mb-1 border rounded">
                <div class="text-truncate me-2" style="max-width: 150px;">
                    <div class="small fw-bold text-truncate">${qObj.labelName}${hasOverride}</div>
                    <div class="text-muted" style="font-size: 10px;">GEO: ${qObj.staticFields.geo || 'N/A'} | PN: ${qObj.staticFields.pn || 'N/A'} <span class="badge bg-secondary text-white" style="font-size:8px;">STATIC</span></div>
                </div>
                <div class="d-flex align-items-center gap-1">
                    <input type="number" class="form-control form-control-sm text-center p-0" value="${qObj.qty}" min="1" style="width: 45px; height: 24px; font-size: 11px;" onchange="updateStaticQueueItemQty(${idx}, this.value)">
                    <button class="btn btn-outline-danger btn-sm py-0 px-1" style="font-size: 10px;" onclick="removeStaticQueueItem(${idx})">✕</button>
                </div>
            </div>`;
    });
}

function rebuildPrintQueueArray() {
    printQueueItems = [];
    queueEntryIdMap = {};
    let printIdx = 0;
    persistentPrintQueue.forEach(qObj => {
        for (let i = 0; i < qObj.qty; i++) {
            printQueueItems.push(Object.assign({}, qObj.item));
            queueEntryIdMap[printIdx] = qObj.entryId;
            printIdx++;
        }
    });
    staticQueueItems.forEach(qObj => {
        const staticItem = {
            geo: qObj.staticFields.geo || '',
            pn: qObj.staticFields.pn || '',
            en: qObj.staticFields.en || '',
            es: qObj.staticFields.es || '',
            marca: qObj.staticFields.marca || ''
        };
        for (let i = 0; i < qObj.qty; i++) {
            printQueueItems.push(Object.assign({}, staticItem));
            queueEntryIdMap[printIdx] = qObj.entryId;
            printIdx++;
        }
    });
    if (isLiveDataView) {
        if (currentPreviewIndex >= printQueueItems.length) currentPreviewIndex = Math.max(0, printQueueItems.length - 1);
        refreshCanvasLiveData();
    }
}

function toggleLiveDataView() {
    const active = canvas ? canvas.getActiveObject() : null;
    if (active && active.isEditing && typeof active.exitEditing === 'function') {
        active.exitEditing();
    }
    if (!isLiveDataView) {
        if (printQueueItems.length === 0) {
            alert("Please add items to your print queue first so there is data to preview.");
            return;
        }
        isLiveDataView = true;
        currentPreviewIndex = 0;
        document.getElementById('canvas-mode-title').textContent = "Canvas Workspace (Live Data View Active)";
        document.getElementById('preview-pagination-indicator').style.display = 'inline-block';
        document.getElementById('canvas-preview-controls').style.display = 'flex';
        document.getElementById('live-data-toggle-btn').className = "btn btn-warning btn-sm text-dark fw-bold ms-2";
        document.getElementById('live-data-toggle-btn').innerHTML = "✏️ Show Placeholders";
        refreshCanvasLiveData();
    } else {
        isLiveDataView = false;
        document.getElementById('canvas-mode-title').textContent = "Canvas Workspace (Template Design Mode)";
        document.getElementById('preview-pagination-indicator').style.display = 'none';
        document.getElementById('canvas-preview-controls').style.display = 'none';
        document.getElementById('live-data-toggle-btn').className = "btn btn-outline-warning btn-sm fw-bold ms-2";
        document.getElementById('live-data-toggle-btn').innerHTML = "👁️ Show Live Data";
        refreshCanvasPlaceholderData();
    }
}

function nextPreviewItem() {
    if (printQueueItems.length === 0) return;
    const active = canvas ? canvas.getActiveObject() : null;
    if (active && active.isEditing && typeof active.exitEditing === 'function') active.exitEditing();
    currentPreviewIndex = (currentPreviewIndex + 1) % printQueueItems.length;
    refreshCanvasLiveData();
}

function prevPreviewItem() {
    if (printQueueItems.length === 0) return;
    const active = canvas ? canvas.getActiveObject() : null;
    if (active && active.isEditing && typeof active.exitEditing === 'function') active.exitEditing();
    currentPreviewIndex = (currentPreviewIndex - 1 + printQueueItems.length) % printQueueItems.length;
    refreshCanvasLiveData();
}

function resolveTemplateText(templateText, item, emptyOnMissing) {
    if (templateText === undefined || templateText === null) return '';
    const str = String(templateText);
    if (!item) return str;
    return str.replace(/\{\{([^}]+)\}\}/g, function(match, propName) {
        const trimmedProp = propName.trim();
        const lowerProp = trimmedProp.toLowerCase();
        let value = item[trimmedProp];
        if (value === undefined || value === null) {
            value = item[lowerProp];
        }
        // Aliases for common product keys
        if ((value === undefined || value === null) && lowerProp === 'pn') {
            value = item['PN'] || item['part_number'] || item['partNumber'] || item['product_number'];
        }
        if ((value === undefined || value === null) && (lowerProp === 'en' || lowerProp === 'description')) {
            value = item['description'] || item['en'] || item['desc_en'] || item['desc'];
        }
        if ((value === undefined || value === null) && (lowerProp === 'es' || lowerProp === 'description_es')) {
            value = item['description_es'] || item['es'] || item['desc_es'] || item['descripcion'];
        }
        if ((value === undefined || value === null) && (lowerProp === 'brand' || lowerProp === 'marca')) {
            value = item['brand_name'] || item['brand'] || item['marca'];
        }
        if ((value === undefined || value === null) && (lowerProp === 'category' || lowerProp === 'categoria')) {
            value = item['category_name'] || item['category'] || item['categoria'];
        }
        if (value !== undefined && value !== null) return String(value);
        return emptyOnMissing ? '' : match;
    });
}

function getLiveText(templateText) {
    if (!printQueueItems.length) return templateText;
    const item = printQueueItems[currentPreviewIndex];
    if (!item) return templateText;
    return resolveTemplateText(templateText, item, true);
}

function refreshCanvasLiveData() {
    if (!isLiveDataView || !printQueueItems || printQueueItems.length === 0) return;

    const paginationEl = document.getElementById('preview-pagination-indicator');
    if (paginationEl) {
        paginationEl.textContent = `Record ${currentPreviewIndex + 1} of ${printQueueItems.length}`;
    }
    const item = printQueueItems[currentPreviewIndex] || {};
    const entryId = queueEntryIdMap[currentPreviewIndex];

    const active = canvas.getActiveObject();
    const isEditingTextbox = active && active.type === 'textbox' && active.isEditing;

    let nonMarginIdx = 0;
    canvas.getObjects().forEach((obj) => {
        if (obj.isMarginOverlay) return;
        const idx = nonMarginIdx++;
        ensureObjectUid(obj);

        if (!obj.rawTemplateText) {
            obj.rawTemplateText = obj.text || `{{${obj.db_col || 'geo'}}}`;
        }

        const entryOverride = getEntryTextOverride(entryId, obj, idx);
        if (obj.type === 'textbox') {
            if (isEditingTextbox && obj === active) return;
            const resolvedText = entryOverride !== undefined
                ? entryOverride
                : getLiveText(obj.rawTemplateText);
            obj.set({ text: resolvedText });
        } else if (obj.isBarcode) {
            updateBarcodeObjectLive(obj, item, entryOverride);
        }
    });

    // Keep inspector in sync with currently active object in live view
    if (active && active.type === 'textbox' && !isEditingTextbox) {
        const propTextEl = document.getElementById('prop-text');
        if (propTextEl) {
            propTextEl.value = active.text || '';
        }
    }

    canvas.renderAll();
}

function refreshCanvasPlaceholderData() {
    canvas.getObjects().forEach(obj => {
        if (obj.isMarginOverlay) return;
        obj.printTextOverride = null;
        if (obj.type === 'textbox') {
            if (obj.rawTemplateText !== undefined && obj.rawTemplateText !== null) {
                obj.set({ text: obj.rawTemplateText });
            }
        } else if (obj.isLiveBarcodeImage) {
            restoreBarcodePlaceholder(obj);
        }
    });
    const active = canvas.getActiveObject();
    if (active && active.type === 'textbox') {
        const propTextEl = document.getElementById('prop-text');
        if (propTextEl) {
            propTextEl.value = active.rawTemplateText || active.text || '';
        }
    }
    canvas.renderAll();
}

function updateBarcodeObjectLive(obj, item, overrideVal) {
    let val = overrideVal !== undefined && overrideVal !== null ? String(overrideVal) : '';

    // 1. Check if db_col is specified and resolves in item data
    if (!val && obj.db_col && item) {
        val = resolveTemplateText(`{{${obj.db_col}}}`, item, true);
    }
    // 2. Check if rawTemplateText exists (e.g. "{{geo}}") and replace tags
    if (!val && obj.rawTemplateText && item) {
        val = resolveTemplateText(obj.rawTemplateText, item, false);
    }

    // Fallback if it still resolves to an unreplaced template tag or empty string
    if (!val || val.startsWith("{{")) {
        val = obj.lastBarcodeVal || "123456";
    }

    var svgNode = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    try {
        JsBarcode(svgNode, val, {
            format: "CODE128",
            displayValue: obj.showText !== false,
            font: obj.fontFamily || "monospace",
            fontSize: obj.fontSize || 12,
            textMargin: 2,
            textAlign: obj.textAlign || "center",
            height: Math.max(20, (obj.height * (obj.scaleY || 1) || 70) - 25),
            width: 2,
            lineColor: "#000000",
            background: "#ffffff"
        });

        const svgData = new XMLSerializer().serializeToString(svgNode);
        const svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
        const blobURL = (window.URL || window.webkitURL || window).createObjectURL(svgBlob);

        // Capture whether this barcode was the active object BEFORE we replace it
        const wasActive = canvas.getActiveObject() === obj;

        fabric.Image.fromURL(blobURL, function(img) {
            try { (window.URL || window.webkitURL || window).revokeObjectURL(blobURL); } catch (e) {}
            let targetW = (obj.width || 180) * (obj.scaleX || 1);
            let targetH = (obj.height || 70) * (obj.scaleY || 1);

            img.set({
                uid: obj.uid,
                left: obj.left,
                top: obj.top,
                scaleX: targetW / img.width,
                scaleY: targetH / img.height,
                angle: obj.angle || 0,
                selectable: true,
                isBarcode: true,
                db_col: obj.db_col,
                elementName: obj.elementName,
                barcodeFormat: obj.barcodeFormat,
                showText: obj.showText,
                fontFamily: obj.fontFamily,
                fontSize: obj.fontSize,
                textAlign: obj.textAlign,
                rawTemplateText: obj.rawTemplateText,
                isLiveBarcodeImage: true,
                lastBarcodeVal: val
            });

            canvas.remove(obj);
            canvas.add(img);

            // Only restore selection if this barcode was already selected
            if (wasActive) {
                canvas.setActiveObject(img);
            }

            canvas.renderAll();
        });
    } catch (err) {
        console.error("Barcode render error:", err);
    }
}

function restoreBarcodePlaceholder(obj) {
    if (obj.isLiveBarcodeImage) {
        const rect = new fabric.Rect({
            uid: obj.uid,
            left: obj.left,
            top: obj.top,
            width: (obj.width || 180) * (obj.scaleX || 1),
            height: (obj.height || 70) * (obj.scaleY || 1),
            angle: obj.angle || 0,
            fill: '#ffffff',
            stroke: '#000000',
            strokeWidth: 1,
            rx: 2,
            ry: 2,
            isBarcode: true,
            db_col: obj.db_col,
            elementName: obj.elementName,
            barcodeFormat: obj.barcodeFormat,
            showText: obj.showText,
            fontFamily: obj.fontFamily,
            fontSize: obj.fontSize,
            textAlign: obj.textAlign,
            rawTemplateText: obj.rawTemplateText
        });
        canvas.remove(obj);
        canvas.add(rect);
    }
}

// Batch Printing Logic via C# Local Tray App
async function executeBatchPrint() {
    const totalQueue = persistentPrintQueue.length + staticQueueItems.length;
    if (totalQueue === 0) {
        alert("Please add items to print queue first (DB products or static labels).");
        return;
    }

    const active = canvas.getActiveObject();
    if (active && active.isEditing && typeof active.exitEditing === 'function') {
        active.exitEditing();
    }

    let wasInLive = typeof isLiveDataView !== 'undefined' && isLiveDataView;
    if (wasInLive) refreshCanvasPlaceholderData();
    ensureCanvasObjectUids();

    const marginOverlay = canvas.getObjects().find(o => o.isMarginOverlay);
    if (marginOverlay) canvas.remove(marginOverlay);

    // Ensure serialized template canvas always contains clean rawTemplateText placeholders
    // (never stale per-item overrides or previously resolved live text).
    canvas.getObjects().forEach(obj => {
        if (!obj.isMarginOverlay) {
            obj.printTextOverride = null;
            if (obj.type === 'textbox' && obj.rawTemplateText !== undefined && obj.rawTemplateText !== null) {
                obj.set({ text: obj.rawTemplateText });
            }
        }
    });

    const canvasJson = canvas.toJSON(CANVAS_SERIALIZE_PROPS);

    if (marginOverlay) {
        canvas.add(marginOverlay);
        marginOverlay.sendToBack();
    }
    if (wasInLive) refreshCanvasLiveData();

    let index = 0;

    async function processNextBatchItem() {
        if (index >= printQueueItems.length) {
            console.log("Batch printing complete!");
            alert("Batch print job sent successfully to Brother QL-800!");
            return;
        }

        const printItem = printQueueItems[index];
        const entryId = queueEntryIdMap[index];
        const cacheEntry = entryId && labelsPrintCache.entries[entryId] ? labelsPrintCache.entries[entryId] : null;
        const item = cacheEntry && cacheEntry.isStatic && cacheEntry.staticFields ? { ...cacheEntry.staticFields } : printItem;
        const tempCanvasEl = document.createElement('canvas');
        tempCanvasEl.width = canvas.width;
        tempCanvasEl.height = canvas.height;

        const batchCanvas = new fabric.StaticCanvas(tempCanvasEl, { backgroundColor: '#ffffff' });

        batchCanvas.loadFromJSON(canvasJson, async function() {
            const objects = batchCanvas.getObjects();
            const barcodesToProcess = [];
            let nonMarginIdx = 0;
            objects.forEach(obj => {
                if (obj.isMarginOverlay) return;
                const idx = nonMarginIdx++;
                if (obj.isBarcode) barcodesToProcess.push({ obj: obj, idx: idx });
            });

            if (barcodesToProcess.length === 0) {
                await processBatchTextAndFinalize(batchCanvas, item, entryId, cacheEntry);
                return;
            }

            let completedBarcodes = 0;
            barcodesToProcess.forEach(function(entryObj) {
                const obj = entryObj.obj;
                const bcOverride = getEntryTextOverride(entryId, obj, entryObj.idx);
                let val = bcOverride !== undefined && bcOverride !== null ? String(bcOverride) : '';
                if (!val && obj.db_col) {
                    val = resolveTemplateText(`{{${obj.db_col}}}`, item, true);
                }
                if (!val && obj.rawTemplateText) {
                    val = resolveTemplateText(obj.rawTemplateText, item, false);
                }
                if (!val || val.startsWith('{{')) val = '123456';

                var svgNode = document.createElementNS('http://www.w3.org/2000/svg', "svg");
                try {
                    JsBarcode(svgNode, val, {
                        format: "CODE128",
                        displayValue: obj.showText !== false,
                        font: obj.fontFamily || "monospace",
                        fontSize: obj.fontSize || 12,
                        textMargin: 2,
                        textAlign: obj.textAlign || "center",
                        height: Math.max(20, (obj.height || 70) - 25),
                        width: 2,
                        lineColor: "#000000",
                        background: "#ffffff"
                    });

                    const svgData = new XMLSerializer().serializeToString(svgNode);
                    const svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
                    const blobURL = (window.URL || window.webkitURL || window).createObjectURL(svgBlob);

                    fabric.Image.fromURL(blobURL, async function(img) {
                        try { (window.URL || window.webkitURL || window).revokeObjectURL(blobURL); } catch (e) {}
                        let targetW = obj.width || 180;
                        let targetH = obj.height || 70;

                        img.set({
                            uid: obj.uid,
                            left: obj.left,
                            top: obj.top,
                            scaleX: targetW / img.width,
                            scaleY: targetH / img.height,
                            angle: obj.angle || 0
                        });
                        batchCanvas.remove(obj);
                        batchCanvas.add(img);

                        completedBarcodes++;
                        if (completedBarcodes === barcodesToProcess.length) {
                            await processBatchTextAndFinalize(batchCanvas, item, entryId, cacheEntry);
                        }
                    });
                } catch (err) {
                    completedBarcodes++;
                    if (completedBarcodes === barcodesToProcess.length) {
                        processBatchTextAndFinalize(batchCanvas, item, entryId, cacheEntry);
                    }
                }
            });
        });
    }

async function processBatchTextAndFinalize(batchCanvas, item, entryId, cacheEntry) {
    let nonMarginIdx = 0;
    batchCanvas.getObjects().forEach(function(obj) {
        if (obj.isMarginOverlay) return;
        const idx = nonMarginIdx++;
        if (obj.type === 'textbox' || obj.type === 'text') {
            // Apply ONLY this specific item's temporary override if present;
            // otherwise always resolve clean rawTemplateText against this item.
            const itemOverride = getEntryTextOverride(entryId, obj, idx);
            if (itemOverride !== undefined && itemOverride !== null) {
                obj.set({ text: String(itemOverride) });
            } else {
                const baseText = (obj.rawTemplateText !== undefined && obj.rawTemplateText !== null)
                    ? obj.rawTemplateText
                    : (obj.text || '');
                obj.set({ text: resolveTemplateText(baseText, item, true) });
            }
        }
    });

    batchCanvas.renderAll();

    const widthInches  = canvas.width  / DPI;
    const heightInches = canvas.height / DPI;

    console.log(`Canvas: ${canvas.width} × ${canvas.height} px → ${widthInches.toFixed(2)}" × ${heightInches.toFixed(2)}"`);

    const dataUrl = batchCanvas.toDataURL({
        format: 'png',
        multiplier: 3
    });

    try {
        const response = await fetch('http://127.0.0.1:8888/print-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                image: dataUrl,
                labelName: (cacheEntry && cacheEntry.labelName) || item.en || item.es || item.geo || 'Label',
                widthInches: widthInches,
                heightInches: heightInches
            })
        });

        const result = await response.json();
        if (result.status !== 'success') {
            console.error("Print server warning:", result.message);
        }
    } catch (err) {
        console.error("Failed to communicate with local C# print service:", err);
    }

    batchCanvas.dispose();

    index++;
    setTimeout(processNextBatchItem, 200);
}

    processNextBatchItem();
}
