const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Anti-Caching Middleware for Mobile PDAs / WebViews
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

app.use(express.static('.'));

const PO_FILE = path.join(__dirname, 'pos.json');

const cleanSku = (str) => (str || '').toUpperCase().trim().replace(/^(DW|SC|GS|BS|SMS|SJ|CDSH|FLW|CBOX)[\s-]+/i, '');

function findPOKey(pos, poNumber) {
  if (!poNumber || !pos) return null;
  if (pos[poNumber]) return poNumber;
  const lower = poNumber.toLowerCase().trim();
  const exactCaseInsensitive = Object.keys(pos).find(k => k.toLowerCase().trim() === lower);
  if (exactCaseInsensitive) return exactCaseInsensitive;
  const upper = poNumber.toUpperCase().trim();
  const withPO = upper.startsWith('PO') ? upper : 'PO' + upper;
  if (pos[withPO]) return withPO;
  const stripped = upper.replace(/^PO/i, '');
  if (pos[stripped]) return stripped;
  return null;
}


// Keep every serial tag's SKU in sync with the line it belongs to (by lineId).
// Safety net: even if a client forgets to rewrite tags after a SKU change, the server fixes them.
function syncLineTagSkus(batch) {
  if (!batch || !batch.tags || !Array.isArray(batch.items)) return;
  const byId = {};
  batch.items.forEach(i => { if (i && i.id) byId[i.id] = i; });
  Object.values(batch.tags).forEach(t => {
    if (t && typeof t === 'object' && t.lineId && byId[t.lineId]) {
      const it = byId[t.lineId];
      t.sku = `${it.color || 'DW'}-${it.sku}`;
    }
  });
}

// The server is the source of truth for serial tags (they are written by bind/unbind/clear endpoints).
// A client save may UPDATE tags that already exist (e.g. SKU renamed) but can never ADD or DELETE them,
// so a stale client snapshot can no longer wipe a serial that was scanned a moment ago.
function mergeBatchKeepingTags(existing, incoming) {
  if (!existing) return incoming;
  const merged = { ...existing, ...incoming };
  const tags = { ...(existing.tags || {}) };
  const inTags = (incoming && incoming.tags) || {};
  Object.keys(tags).forEach(k => { if (inTags[k] !== undefined && inTags[k] !== null) tags[k] = inTags[k]; });
  merged.tags = tags;
  return merged;
}

function mergeIncomingBatches(db, incoming) {
  Object.entries(incoming).forEach(([id, b]) => {
    if (b && typeof b === 'object') db.labelBatches[id] = mergeBatchKeepingTags(db.labelBatches[id], b);
  });
}

function loadData() {
  if (!fs.existsSync(PO_FILE)) {
    fs.writeFileSync(PO_FILE, JSON.stringify({ pos: {}, labelBatches: {} }, null, 2));
  }
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(PO_FILE, 'utf8'));
  } catch (e) {
    data = { pos: {}, labelBatches: {} };
  }

  if (!data.pos) data.pos = {};
  if (!data.labelBatches) data.labelBatches = {};

  if (data.addLabel && Object.keys(data.addLabel).length > 0 && !data.labelBatches['L1']) {
    data.labelBatches['L1'] = {
      id: 'L1',
      title: 'L1',
      date: 'Aug.16.2026 2:03 p.m.',
      items: data.addLabel.items || [],
      tags: data.addLabel.tags || {}
    };
  }

  return data;
}

// Non-blocking asynchronous save engine
let writeLock = false;
let queuedDataToPersist = null;

function saveData(data) {
  queuedDataToPersist = data;
  if (writeLock) return;

  writeLock = true;
  setImmediate(async () => {
    while (queuedDataToPersist) {
      const currentSnapshot = queuedDataToPersist;
      queuedDataToPersist = null;

      try {
        const tempPath = `${PO_FILE}.tmp`;
        const serialized = JSON.stringify(currentSnapshot, null, 2);
        await fs.promises.writeFile(tempPath, serialized, 'utf8');
        await fs.promises.rename(tempPath, PO_FILE);
      } catch (err) {
        console.error('Non-blocking disk write error:', err);
      }
    }
    writeLock = false;
  });
}

function updateItemCounts(po) {
  if (!po || !Array.isArray(po.items)) return;
  const factoryTags = po.tags || {};
  const warehouseTags = po.receivedTags || {};

  po.items.forEach(item => {
    const itemClean = cleanSku(item.sku);

    item.factoryQty = Object.values(factoryTags).filter(s => {
      if (!s) return false;
      const tagSku = typeof s === 'object' ? s.sku : s;
      return cleanSku(tagSku) === itemClean;
    }).length;

    item.warehouseQty = Object.values(warehouseTags).filter(s => {
      if (!s) return false;
      const tagSku = typeof s === 'object' ? s.sku : s;
      return cleanSku(tagSku) === itemClean;
    }).length;
  });
}

// 1. GET /api/pos
app.get('/api/pos', (req, res) => {
  const db = loadData();
  Object.values(db.pos).forEach(updateItemCounts);
  saveData(db);
  res.json({
    success: true,
    pos: db.pos,
    labelBatches: db.labelBatches,
    addLabel: db.labelBatches['L1'] || { items: [], tags: {} }
  });
});

// 2. POST /api/pos/save
app.post('/api/pos/save', (req, res) => {
  const poData = req.body;
  const db = loadData();

  if (poData.labelBatches && typeof poData.labelBatches === 'object') {
    db.labelBatches = { ...db.labelBatches, ...poData.labelBatches };
  }

  if (poData && poData.poNumber) {
    const poKey = findPOKey(db.pos, poData.poNumber) || poData.poNumber;
    db.pos[poKey] = {
      ...db.pos[poKey],
      ...poData,
      tags: poData.tags || db.pos[poKey]?.tags || {},
      receivedTags: poData.receivedTags || db.pos[poKey]?.receivedTags || {}
    };
    updateItemCounts(db.pos[poKey]);
  }

  saveData(db);
  res.json({ success: true, pos: db.pos, labelBatches: db.labelBatches });
});

// 3. DELETE /api/pos/:id
app.delete('/api/pos/:id', (req, res) => {
  const db = loadData();
  const poKey = findPOKey(db.pos, req.params.id);
  if (poKey) delete db.pos[poKey];
  saveData(db);
  res.json({ success: true });
});

// 4. GET /api/add-label
app.get('/api/add-label', (req, res) => {
  const db = loadData();
  res.json({
    success: true,
    labelBatches: db.labelBatches,
    addLabel: db.labelBatches['L1'] || { items: [], tags: {} }
  });
});

// 5. UNIFIED SAVE BATCH HANDLER (Supports both save-batch and save-items)
const handleSaveBatch = (req, res) => {
  const { batchId, activeBatchId, batch, items, labelBatches: incomingBatches, batches } = req.body;
  const db = loadData();
  const targetBatchId = batchId || activeBatchId || (batch && batch.id) || 'L1';

  if (incomingBatches && typeof incomingBatches === 'object') mergeIncomingBatches(db, incomingBatches);
  if (batches && typeof batches === 'object') mergeIncomingBatches(db, batches);

  if (targetBatchId) {
    if (!db.labelBatches[targetBatchId]) {
      db.labelBatches[targetBatchId] = { id: targetBatchId, title: targetBatchId, items: [], tags: {} };
    }
    if (batch && typeof batch === 'object') {
      db.labelBatches[targetBatchId] = { ...mergeBatchKeepingTags(db.labelBatches[targetBatchId], batch), id: targetBatchId };
    }
    if (items && Array.isArray(items)) {
      db.labelBatches[targetBatchId].items = items;
    }
  }

  Object.values(db.labelBatches).forEach(syncLineTagSkus);
  saveData(db);
  res.json({ success: true, labelBatches: db.labelBatches });
};

app.post('/api/add-label/save-batch', handleSaveBatch);
app.post('/api/add-label/save-items', handleSaveBatch);

// 6. DELETE /api/add-label/batch/:id
app.delete('/api/add-label/batch/:id', (req, res) => {
  const db = loadData();
  const bId = req.params.id;
  if (db.labelBatches && db.labelBatches[bId]) {
    delete db.labelBatches[bId];
    saveData(db);
  }
  res.json({ success: true, labelBatches: db.labelBatches });
});

// 6B. POST /api/add-label/add-line (Atomic line creation)
app.post('/api/add-label/add-line', (req, res) => {
  const { batchId, line } = req.body;
  if (!line || !line.sku) return res.status(400).json({ success: false, message: 'Invalid line data' });

  const db = loadData();
  const targetBatchId = batchId || 'L1';

  if (!db.labelBatches[targetBatchId]) {
    db.labelBatches[targetBatchId] = { id: targetBatchId, title: targetBatchId, items: [], tags: {} };
  }
  const batch = db.labelBatches[targetBatchId];
  if (!Array.isArray(batch.items)) batch.items = [];

  // Check if line ID already exists; update it, otherwise append
  const idx = batch.items.findIndex(i => i.id === line.id);
  if (idx !== -1) {
    batch.items[idx] = { ...batch.items[idx], ...line };
  } else {
    batch.items.push(line);
  }

  syncLineTagSkus(batch);
  saveData(db);
  res.json({ success: true, labelBatches: db.labelBatches });
});

// 6C. POST /api/add-label/delete-line (Atomic line deletion & tag cleanup)
app.post('/api/add-label/delete-line', (req, res) => {
  const { batchId, lineId } = req.body;
  const db = loadData();
  const targetBatchId = batchId || 'L1';
  const batch = db.labelBatches[targetBatchId];

  if (batch) {
    if (Array.isArray(batch.items)) {
      batch.items = batch.items.filter(i => i.id !== lineId);
    }
    // Clean up any serial tags attached to this line
    if (batch.tags) {
      Object.keys(batch.tags).forEach(tag => {
        const val = batch.tags[tag];
        if (val && typeof val === 'object' && val.lineId === lineId) {
          delete batch.tags[tag];
        }
      });
    }
    saveData(db);
  }

  res.json({ success: true, labelBatches: db.labelBatches });
});

// 7. POST /api/add-label/bind-tag (Supports lineId)
app.post('/api/add-label/bind-tag', (req, res) => {
  const { sku, tag, batchId, lineId } = req.body;
  const db = loadData();
  const targetBatchKey = batchId || Object.keys(db.labelBatches)[0] || 'L1';
  const cleanTagStr = (tag || '').trim().toUpperCase();

  if (!db.labelBatches[targetBatchKey]) {
    db.labelBatches[targetBatchKey] = { id: targetBatchKey, title: targetBatchKey, items: [], tags: {} };
  }

  let existingPO = null;
  Object.entries(db.pos).forEach(([pNum, pData]) => {
    if (pData.tags && pData.tags[cleanTagStr]) existingPO = pNum;
  });

  if (existingPO) {
    return res.json({
      success: false,
      ignored: true,
      reason: 'ALREADY_BOUND',
      message: `Label ${tag} is already assigned in ${existingPO}.`
    });
  }

  if (!db.labelBatches[targetBatchKey].tags) db.labelBatches[targetBatchKey].tags = {};
  db.labelBatches[targetBatchKey].tags[cleanTagStr] = {
    sku: sku,
    ...(lineId ? { lineId: lineId } : {})
  };

  saveData(db);
  res.json({ success: true, labelBatches: db.labelBatches });
});

// 8. POST /api/add-label/unbind-tag
app.post('/api/add-label/unbind-tag', (req, res) => {
  const { tag, batchId } = req.body;
  const db = loadData();
  const cleanTagStr = (tag || '').trim().toUpperCase();

  if (batchId && db.labelBatches[batchId] && db.labelBatches[batchId].tags) {
    delete db.labelBatches[batchId].tags[cleanTagStr];
  } else {
    Object.values(db.labelBatches).forEach(b => {
      if (b.tags && b.tags[cleanTagStr]) delete b.tags[cleanTagStr];
    });
  }

  saveData(db);
  res.json({ success: true, labelBatches: db.labelBatches });
});

// 9. POST /api/add-label/clear-tags
app.post('/api/add-label/clear-tags', (req, res) => {
  const { sku, batchId, lineId } = req.body;
  const db = loadData();
  const targetClean = cleanSku(sku);

  const clearInBatch = (bObj) => {
    if (!bObj || !bObj.tags) return;
    Object.keys(bObj.tags).forEach(t => {
      const val = bObj.tags[t];
      if (!val) return;
      if (lineId && typeof val === 'object' && val.lineId) {
        if (val.lineId === lineId) delete bObj.tags[t];
      } else {
        const tagSku = typeof val === 'object' ? val.sku : val;
        if (cleanSku(tagSku) === targetClean) {
          delete bObj.tags[t];
        }
      }
    });
  };

  if (batchId && db.labelBatches[batchId]) {
    clearInBatch(db.labelBatches[batchId]);
  } else {
    Object.values(db.labelBatches).forEach(clearInBatch);
  }

  saveData(db);
  res.json({ success: true, labelBatches: db.labelBatches });
});

// 10. POST /api/warehouse/receive-tags-batch
const handleWarehouseReceive = (req, res) => {
  const { poNumber, sku } = req.body;
  const rawTags = Array.isArray(req.body.tags)
    ? req.body.tags
    : (req.body.tag ? [req.body.tag] : []);

  if (rawTags.length === 0) {
    return res.status(400).json({ success: false, message: 'No tags provided' });
  }

  const db = loadData();
  const poKey = findPOKey(db.pos, poNumber);
  if (!poKey) return res.status(404).json({ error: 'PO not found' });
  if (!db.pos[poKey].receivedTags) db.pos[poKey].receivedTags = {};

  const po = db.pos[poKey];
  let newAdded = 0;
  let mismatches = 0;

  rawTags.forEach(rawTag => {
    const cleanTagStr = (rawTag || '').trim().toUpperCase();
    if (!cleanTagStr || po.receivedTags[cleanTagStr]) return;

    let boundFactorySku = null;
    Object.values(db.labelBatches).forEach(b => {
      if (b.tags && b.tags[cleanTagStr]) {
        const tData = b.tags[cleanTagStr];
        boundFactorySku = typeof tData === 'object' ? tData.sku : tData;
      }
    });

    if (!boundFactorySku && po.tags && po.tags[cleanTagStr]) {
      const tData = po.tags[cleanTagStr];
      boundFactorySku = typeof tData === 'object' ? tData.sku : tData;
    }

    let isMismatch = false;
    let assignedSku = sku;

    if (!sku) {
      if (boundFactorySku) {
        assignedSku = boundFactorySku;
        const existsInPO = (po.items || []).some(i => cleanSku(i.sku) === cleanSku(boundFactorySku));
        isMismatch = !existsInPO;
      } else {
        const matchingItem = (po.items || []).find(i => {
          const itemClean = cleanSku(i.sku);
          const tagClean = cleanSku(cleanTagStr);
          return tagClean === itemClean || tagClean.includes(itemClean) || itemClean.includes(tagClean);
        });

        if (matchingItem) {
          const color = matchingItem.color || '';
          assignedSku = (color && !matchingItem.sku.toUpperCase().startsWith(color.toUpperCase() + '-'))
            ? `${color}-${matchingItem.sku}`
            : matchingItem.sku;
        } else {
          assignedSku = 'UNBOUND';
          isMismatch = true;
        }
      }
    } else {
      if (boundFactorySku) {
        if (cleanSku(boundFactorySku) !== cleanSku(sku)) isMismatch = true;
      } else {
        if (cleanSku(cleanTagStr) !== cleanSku(sku) && !cleanSku(cleanTagStr).includes(cleanSku(sku))) {
          isMismatch = true;
        }
      }
    }

    po.receivedTags[cleanTagStr] = {
      sku: assignedSku,
      isMismatch: isMismatch,
      boundSku: boundFactorySku || 'UNBOUND'
    };

    newAdded++;
    if (isMismatch) mismatches++;
  });

  updateItemCounts(po);
  saveData(db);

  res.json({
    success: true,
    addedCount: newAdded,
    mismatchCount: mismatches,
    receivedTags: po.receivedTags,
    po: po
  });
};

app.post('/api/warehouse/receive-tags-batch', handleWarehouseReceive);
app.post('/api/warehouse/receive-tag', handleWarehouseReceive);

// 11. POST /api/warehouse/delete-tag  (used by the Receiving screen's x button)
app.post('/api/warehouse/delete-tag', (req, res) => {
  const { poNumber, tag } = req.body;
  const db = loadData();
  const poKey = findPOKey(db.pos, poNumber);
  if (!poKey) return res.status(404).json({ success: false, error: 'PO not found' });
  const t = (tag || '').trim().toUpperCase();
  if (db.pos[poKey].receivedTags) delete db.pos[poKey].receivedTags[t];
  updateItemCounts(db.pos[poKey]);
  saveData(db);
  res.json({ success: true, po: db.pos[poKey] });
});

// 12. POST /api/warehouse/clear-sku-tags  (used by the Receiving screen's "Clear" button)
app.post('/api/warehouse/clear-sku-tags', (req, res) => {
  const { poNumber, sku } = req.body;
  const db = loadData();
  const poKey = findPOKey(db.pos, poNumber);
  if (!poKey) return res.status(404).json({ success: false, error: 'PO not found' });
  const rt = db.pos[poKey].receivedTags || {};
  const target = cleanSku(sku);
  Object.keys(rt).forEach(t => {
    const v = rt[t];
    const tagSku = v && typeof v === 'object' ? v.sku : v;
    const hit = (sku === 'UNBOUND')
      ? (tagSku === 'UNBOUND' || (v && v.isMismatch))
      : cleanSku(tagSku) === target;
    if (hit) delete rt[t];
  });
  updateItemCounts(db.pos[poKey]);
  saveData(db);
  res.json({ success: true, po: db.pos[poKey] });
});

app.listen(3000, '0.0.0.0', () => console.log('PO Tracker Server running on port 3000'));