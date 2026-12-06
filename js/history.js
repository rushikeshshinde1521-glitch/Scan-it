/* ==========================================================================
 * GM Scan Pro — js/history.js
 * --------------------------------------------------------------------------
 * On-device scan history: records, localStorage persistence, CSV
 * export, history tab rendering, history/help modals.
 * Load order (plain <script> tags, NOT ES modules — this keeps the app working
 * from file:// and plain intranet hosting with no build step):
 *   config -> utils -> dpm -> parser -> scanner -> history -> settings -> ui
 * ========================================================================== */

/* ---------- storage backends (v17.15) ----------
   History lives in IndexedDB (hundreds of MB) with localStorage kept as
   the migration source and emergency fallback. The in-memory
   historyRecords array stays the working set for validation; storage is
   write-through: one put per scan, bulk rewrite for merge/repair/clear.
   If IndexedDB is unavailable or fails, the app runs on localStorage
   exactly as before (v17.14 behavior). */

const HISTORY_STORAGE_BUDGET = 5 * 1024 * 1024; // localStorage fallback budget
const IDB_NAME = 'gmscanpro_db';
const IDB_MIGRATED_KEY = 'gmscanpro_idb_migrated';
let storageSaveFailed = false;
let storageBackend = 'local';   // 'idb' once IndexedDB has loaded
let historyReady = false;       // validation waits for the initial load
let idb = null;
let backupSnapshotCache = null; // {clearedAt, records} | null
let idbApproxBytes = 0;         // running size estimate for the meter
let idbQuotaBytes = 0;          // from navigator.storage.estimate(), if available

function idbOpen(){
  return new Promise((resolve, reject) => {
    try {
      let req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        let db = req.result;
        if(!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: '_id', autoIncrement: true });
        if(!db.objectStoreNames.contains('backup')) db.createObjectStore('backup', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch(e){ reject(e); }
  });
}

function idbTx(storeName, mode, work){
  return new Promise((resolve, reject) => {
    let tx = idb.transaction(storeName, mode);
    let req = work(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function recordBytes(r){ try { return JSON.stringify(r).length; } catch(e){ return 0; } }
function recomputeIdbBytes(){ idbApproxBytes = historyRecords.reduce((s, r) => s + recordBytes(r), 0); }

/* Scan journal (v17.15 hardening): every scan is written to this small
   localStorage journal the instant its verdict shows, then removed once
   IndexedDB confirms the write. If the app is killed or a write fails
   in between, the next launch merges journal records back into history
   — a recorded PASS can never silently vanish, so its trace can never
   pass twice. */
const JOURNAL_KEY = 'gmscanpro_journal';

function journalAdd(rec){
  if(storageBackend !== 'idb') return true;
  try {
    let j = JSON.parse(localStorage.getItem(JOURNAL_KEY) || '[]');
    if(!Array.isArray(j)) j = [];
    j.push(rec);
    if(j.length > 500) j = j.slice(-500);
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(j));
    return true;
  } catch(e){ return false; }
}

function journalRemove(rec){
  if(storageBackend !== 'idb') return;
  try {
    let j = JSON.parse(localStorage.getItem(JOURNAL_KEY) || '[]');
    if(!Array.isArray(j)) return;
    let k = historyRecordKey(rec);
    j = j.filter(r => historyRecordKey(r) !== k);
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(j));
  } catch(e){}
}

function journalClear(){
  try { localStorage.removeItem(JOURNAL_KEY); } catch(e){}
}

/* Merge any journal records IndexedDB never confirmed (kill/failure
   between verdict and write) back into history. Runs at load. */
async function journalMerge(){
  let journal = [];
  try { journal = JSON.parse(localStorage.getItem(JOURNAL_KEY) || '[]'); } catch(e){}
  if(!Array.isArray(journal) || !journal.length) return;
  let seen = {};
  historyRecords.forEach(r => { seen[historyRecordKey(r)] = true; });
  let missing = journal.filter(r => r && r.timestamp && Array.isArray(r.assemblies) && r.assemblies.length && !seen[historyRecordKey(r)]);
  if(missing.length){
    missing.forEach(r => historyRecords.push(r));
    historyRecords.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    await idbTx('history', 'readwrite', s => { missing.forEach(r => s.add(Object.assign({}, r))); });
    recomputeIdbBytes();
  }
  journalClear();
}

/* Initial load: IndexedDB first; one-time verified migration from the
   localStorage copy (which is left untouched as a frozen fallback). */
async function loadHistory(){
  let localArr = [];
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if(raw){ const arr = JSON.parse(raw); if(Array.isArray(arr)) localArr = arr; }
  } catch(e){}
  try {
    idb = await idbOpen();
    let rows = await idbTx('history', 'readonly', s => s.getAll());
    if((!rows || !rows.length) && localArr.length){
      await idbTx('history', 'readwrite', s => { localArr.forEach(r => s.add(Object.assign({}, r))); });
      rows = await idbTx('history', 'readonly', s => s.getAll());
      if(!rows || rows.length !== localArr.length) throw new Error('migration count mismatch');
      try { localStorage.setItem(IDB_MIGRATED_KEY, '1'); } catch(e){}
    }
    historyRecords = (rows || []).map(r => { let c = Object.assign({}, r); delete c._id; return c; });
    storageBackend = 'idb';
    recomputeIdbBytes();
    let snap = await idbTx('backup', 'readonly', s => s.get('snapshot'));
    backupSnapshotCache = (snap && Array.isArray(snap.records)) ? { clearedAt: snap.clearedAt, records: snap.records } : null;
    await journalMerge();
    if(navigator.storage && navigator.storage.persist){ navigator.storage.persist().catch(() => {}); }
    if(navigator.storage && navigator.storage.estimate){
      navigator.storage.estimate().then(est => { if(est && est.quota) idbQuotaBytes = est.quota; renderStorageMeter(); }).catch(() => {});
    }
  } catch(e){
    historyRecords = localArr;
    storageBackend = 'local';
    backupSnapshotCache = readLocalBackup();
  }
  historyReady = true;
  updateHistoryCount();
  renderHistoryTab();
  refreshBackupButton();
  // If a scan was entered during the brief load, validate it now.
  let scanEl = document.getElementById('scan');
  if(scanEl && scanEl.value && scanEl.value.trim()) validateAndShow();
}

function readLocalBackup(){
  try {
    let b = JSON.parse(localStorage.getItem(HISTORY_BACKUP_KEY) || 'null');
    return (b && Array.isArray(b.records)) ? b : null;
  } catch(e){ return null; }
}

function saveBackupSnapshot(){
  backupSnapshotCache = { clearedAt: new Date().toISOString(), records: historyRecords.slice() };
  if(storageBackend === 'idb'){
    idbTx('backup', 'readwrite', s => s.put(Object.assign({ key: 'snapshot' }, backupSnapshotCache))).catch(() => {});
  } else {
    try { localStorage.setItem(HISTORY_BACKUP_KEY, JSON.stringify(backupSnapshotCache)); } catch(e){}
  }
}

function dropBackupSnapshot(){
  backupSnapshotCache = null;
  if(storageBackend === 'idb'){
    idbTx('backup', 'readwrite', s => s.delete('snapshot')).catch(() => {});
  } else {
    try { localStorage.removeItem(HISTORY_BACKUP_KEY); } catch(e){}
  }
  refreshBackupButton();
}

/* Bulk rewrite: merge / repair / clear / restore. */
function persistHistory(){
  if(storageBackend === 'idb'){
    recomputeIdbBytes();
    idbTx('history', 'readwrite', s => { s.clear(); historyRecords.forEach(r => s.add(Object.assign({}, r))); })
      .then(() => { journalClear(); if(storageSaveFailed){ storageSaveFailed = false; renderStorageMeter(); } })
      .catch(() => {
        storageSaveFailed = true;
        showToast('⚠ Storage error — scans may not be saved. Export a CSV soon.');
        renderStorageMeter();
        persistHistoryLocal();
      });
    return;
  }
  persistHistoryLocal();
}

/* Per-scan write: one IndexedDB put (no full-array rewrite). */
function persistNewRecord(rec){
  if(storageBackend === 'idb'){
    idbApproxBytes += recordBytes(rec);
    let attempt = () => idbTx('history', 'readwrite', s => s.add(Object.assign({}, rec)));
    attempt()
      .then(() => { journalRemove(rec); if(storageSaveFailed){ storageSaveFailed = false; renderStorageMeter(); } })
      .catch(() => {
        // One retry; the journal keeps the record safe either way and the
        // next launch merges it back if both attempts fail.
        setTimeout(() => {
          attempt()
            .then(() => { journalRemove(rec); if(storageSaveFailed){ storageSaveFailed = false; renderStorageMeter(); } })
            .catch(() => {
              storageSaveFailed = true;
              showToast('⚠ Storage error — this scan is held in the on-phone journal and will be restored on next launch. Export a CSV soon.');
              renderStorageMeter();
              persistHistoryLocal();
            });
        }, 1000);
      });
    return;
  }
  persistHistoryLocal();
}

/* localStorage path (fallback backend). v17.14 behavior plus: the backup
   snapshot is dropped proactively at high usage so it can never halve
   the effective capacity. */
function persistHistoryLocal(){
  let payload;
  try { payload = JSON.stringify(historyRecords); } catch(e){ return; }
  try {
    localStorage.setItem(HISTORY_KEY, payload);
    if(storageSaveFailed){ storageSaveFailed = false; renderStorageMeter(); }
    if(backupSnapshotCache && historyStorageBytes() >= HISTORY_STORAGE_BUDGET * 0.85){
      dropBackupSnapshot();
      showToast('Storage nearly full — old backup snapshot removed so scans keep saving. Export a CSV soon.');
      renderStorageMeter();
    }
    return;
  } catch(e){}
  // Storage full: the backup snapshot is expendable, current scans are not.
  try {
    dropBackupSnapshot();
    localStorage.setItem(HISTORY_KEY, payload);
    storageSaveFailed = false;
    showToast('Storage was full — backup snapshot removed so scans keep saving. Export a CSV soon.');
    renderStorageMeter();
    return;
  } catch(e){}
  storageSaveFailed = true;
  showToast('⚠ Storage full — this scan could NOT be saved. Export a CSV, then clear history (supervisor PIN).');
  renderStorageMeter();
}

function historyStorageBytes(){
  let n = 0;
  try { n += (localStorage.getItem(HISTORY_KEY) || '').length; } catch(e){}
  try { n += (localStorage.getItem(HISTORY_BACKUP_KEY) || '').length; } catch(e){}
  return n;
}

function renderStorageMeter(){
  let el = document.getElementById('storageMeter');
  if(!el) return;
  let note = '';
  if(storageSaveFailed) note = '<div style="color:var(--brand);font-weight:700;margin-top:4px;">⚠ Storage error — scans are NOT being saved. Export a CSV, then clear history (supervisor PIN).</div>';
  if(storageBackend === 'idb'){
    let mb = (idbApproxBytes / (1024 * 1024)).toFixed(2);
    let pct = idbQuotaBytes ? Math.min(100, Math.round(idbApproxBytes / idbQuotaBytes * 100)) : 0;
    let color = pct >= 85 ? 'var(--brand)' : (pct >= 60 ? '#d97706' : 'var(--green)');
    if(!note && pct >= 85) note = '<div style="color:var(--brand);font-weight:600;margin-top:4px;">Storage almost full — export a CSV and clear history soon.</div>';
    el.innerHTML =
      '<div style="font-size:.85rem;color:var(--muted);">History storage: <b style="color:var(--ink);">' + historyRecords.length + ' scans</b> · ~' + mb + ' MB (IndexedDB)</div>'
      + '<div style="height:8px;background:var(--line);border-radius:4px;margin-top:6px;overflow:hidden;"><div style="height:100%;width:' + Math.max(pct, 1) + '%;background:' + color + ';"></div></div>'
      + note;
    return;
  }
  let bytes = historyStorageBytes();
  let pct = Math.min(100, Math.round(bytes / HISTORY_STORAGE_BUDGET * 100));
  let mb = (bytes / (1024 * 1024)).toFixed(2);
  let color = pct >= 85 ? 'var(--brand)' : (pct >= 60 ? '#d97706' : 'var(--green)');
  if(!note && pct >= 85) note = '<div style="color:var(--brand);font-weight:600;margin-top:4px;">Storage almost full — export a CSV and clear history soon.</div>';
  else if(!note && pct >= 60) note = '<div style="color:#d97706;font-weight:600;margin-top:4px;">Storage over halfway — export a CSV soon.</div>';
  el.innerHTML =
    '<div style="font-size:.85rem;color:var(--muted);">History storage: <b style="color:var(--ink);">' + historyRecords.length + ' scans</b> · ~' + mb + ' MB of ~5 MB (' + pct + '%)</div>'
    + '<div style="height:8px;background:var(--line);border-radius:4px;margin-top:6px;overflow:hidden;"><div style="height:100%;width:' + pct + '%;background:' + color + ';"></div></div>'
    + note;
}

function updateHistoryCount(){
    // FIX: element is 'historyBadgeCount'; guard against missing element so validation can never be aborted.
    let badge = document.getElementById('historyBadgeCount') || document.getElementById('historyCount');
    if (badge) badge.textContent = historyRecords.length;
    let tb = document.getElementById('tabHistoryBadge');
    if (tb) { tb.textContent = historyRecords.length; tb.style.display = historyRecords.length ? 'flex' : 'none'; }
    renderStorageMeter();
}

function saveHistoryRecord(rec){
    historyRecords.push(rec);
    persistNewRecord(rec);
    updateHistoryCount();
    // Company-server reporting only when server mode is actually on.
    if(appSettings.serverMode !== 'off' && String(appSettings.serverUrl || '').trim()){
      try {
        let fa = rec.assemblies.find(a => a.type === 'Final') || {};
        let sa = rec.assemblies.find(a => a.type === 'Converter') || {};
        fetch(serverApiUrl('/api/scan'), {
            method: 'POST',
            headers: serverApiHeaders({'Content-Type': 'application/json'}),
            body: JSON.stringify({
                device: getDeviceId(),
                result: rec.result,
                raw_data: rec.rawScanData,
                error_reason: rec.errorReason,
                fa_vpps: fa.vpps || '',
                fa_part: fa.part || '',
                fa_trace: fa.trace || '',
                sa_vpps: sa.vpps || '',
                sa_part: sa.part || '',
                sa_trace: sa.trace || ''
            })
        }).catch(()=>{});
      } catch(e) {}
    }
}

/* ---------- debounced scan recording (v17.15) ----------
   Verdict + sound/vibration stay instant; the history record is written
   once the input settles (~800 ms) so typing a label by hand no longer
   records a FAIL per keystroke. Scans/pastes are single-burst, so floor
   behavior is unchanged. A new, non-growing input (next label, rescan)
   flushes the pending record first, so duplicate checks always see it. */

let pendingRecord = null;
let pendingRecordTimer = null;

function scheduleRecordSave(result, raw, errorReason, assemblies){
    playScanFeedback(result);
    let rec = { timestamp: new Date().toISOString(), result: result, errorReason: errorReason, assemblies: assemblies, rawScanData: raw };
    // A still-pending record here is a typing partial being superseded
    // (flushPendingBeforeValidation already flushed any completed scan):
    // discard its journal entry so partials never reach history.
    if(pendingRecord) journalRemove(pendingRecord);
    // Journal first (synchronous): the record now survives an app kill.
    // If even the journal write fails, record immediately instead of
    // waiting out the debounce.
    if(!journalAdd(rec)){
        pendingRecord = null;
        try { saveHistoryRecord(rec); } catch(e){}
        return;
    }
    pendingRecord = rec;
    clearTimeout(pendingRecordTimer);
    pendingRecordTimer = setTimeout(flushPendingRecord, 800);
}

function flushPendingRecord(){
    if(!pendingRecord) return;
    let rec = pendingRecord;
    pendingRecord = null;
    clearTimeout(pendingRecordTimer);
    try { saveHistoryRecord(rec); } catch(e){}
}

/* Called at the top of every validation. Flushes the pending record
   unless the operator is still typing (input growing by appends) — a
   partial label can never pass field validation, so the duplicate
   check never needs it flushed early. */
function flushPendingBeforeValidation(){
    if(!pendingRecord) return;
    let scanEl = document.getElementById('scan');
    let raw = scanEl ? scanEl.value : '';
    let stillTyping = raw.length > pendingRecord.rawScanData.length && raw.startsWith(pendingRecord.rawScanData);
    if(!stillTyping) flushPendingRecord();
}

window.addEventListener('pagehide', flushPendingRecord);
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'hidden') flushPendingRecord(); });

/* ---------- PIN-gated history clear (v17.7) ---------- */

let pinAttempts = 0;
let pinSuccessAction = null;

function clearHistory(){
    if(!historyRecords.length){ showToast('History is already empty.'); return; }
    openPinModal(doClearHistory, 'Supervisor PIN', 'Enter the PIN to clear scan history.<br>Operators: ask your supervisor.');
}

function openPinModal(onSuccess, title, message){
    pinAttempts = 0;
    pinSuccessAction = (typeof onSuccess === 'function') ? onSuccess : null;
    let m = document.getElementById('pinModal');
    let input = document.getElementById('pinInput');
    let err = document.getElementById('pinError');
    let titleEl = document.getElementById('pinTitle');
    let msgEl = document.getElementById('pinMessage');
    if(!m) return;
    if(titleEl) titleEl.innerHTML = '<span style="font-size:1.2rem;">🔒</span> ' + escapeHtml(title || 'Supervisor PIN');
    if(msgEl) msgEl.innerHTML = message || 'Enter the supervisor PIN.';
    if(input) input.value = '';
    if(err) err.textContent = '';
    m.classList.add('open');
    setTimeout(()=>{ if(input) input.focus(); }, 80);
}

function closePinModal(){
    pinSuccessAction = null;
    let m = document.getElementById('pinModal');
    if(m) m.classList.remove('open');
}

function handlePinModalClick(event){
    if(event.target && event.target.id === 'pinModal') closePinModal();
}

function submitPin(){
    let input = document.getElementById('pinInput');
    let err = document.getElementById('pinError');
    let entered = input ? String(input.value || '').trim() : '';
    if(entered === CLEAR_HISTORY_PIN){
        let action = pinSuccessAction;
        closePinModal();
        if(action) action();
        return;
    }
    pinAttempts++;
    if(input) input.value = '';
    if(pinAttempts >= 5){
        closePinModal();
        showToast('Too many incorrect PIN attempts.');
        return;
    }
    if(err) err.textContent = 'Incorrect PIN. (' + pinAttempts + ' of 5 attempts)';
    if(input) input.focus();
}

function doClearHistory(){
    if(confirm('Clear all ' + historyRecords.length + ' stored scans?\n\nA backup snapshot will be saved on this phone first — you can restore it anytime from the History tab.')){
        // v17.6 safeguard: never destroy history without a restorable snapshot.
        saveBackupSnapshot();
        historyRecords = [];
        persistHistory();
        updateHistoryCount();
        renderHistoryTab();
        showToast('History cleared. Backup snapshot saved.');
    }
}

function readHistoryBackup(){ return backupSnapshotCache; }

function refreshBackupButton(){
    let btn = document.getElementById('restoreBackupBtn');
    if(!btn) return;
    let b = readHistoryBackup();
    if(b && b.records.length){
        btn.style.display = '';
        btn.textContent = 'Restore Backup (' + b.records.length + ')';
    } else {
        btn.style.display = 'none';
    }
}

// Identity of a scan for de-duplication: timestamp to the SECOND + first
// trace code + result + error reason. Second precision matters: live records
// carry milliseconds, CSV exports carry whole seconds — comparing full
// timestamps would treat the same scan as two different records (the v17.6
// doubling bug). Result + error reason are included so a PASS and a FAIL
// from a same-second double-scan can never be mistaken for copies.
function historyRecordKey(r){
    let t = '';
    try { t = (r.assemblies.find(a=>a.type==='Final') || r.assemblies[0] || {}).trace || ''; } catch(e){}
    return String(r.timestamp || '').slice(0, 19) + '|' + t + '|' + (r.result || '') + '|' + (r.errorReason || '');
}

// Merge restored records into history without duplicating scans already present.
function mergeHistoryRecords(incoming){
    let seen = {};
    historyRecords.forEach(r => { seen[historyRecordKey(r)] = true; });
    let added = 0, skipped = 0;
    incoming.forEach(r => {
        if(!r || !r.timestamp || !Array.isArray(r.assemblies) || !r.assemblies.length){ skipped++; return; }
        let k = historyRecordKey(r);
        if(seen[k]){ skipped++; return; }
        seen[k] = true;
        historyRecords.push(r);
        added++;
    });
    historyRecords.sort((a,b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    persistHistory();
    updateHistoryCount();
    renderHistoryTab();
    return {added:added, skipped:skipped};
}

/* ---------- duplicate-record repair ---------- */

// Find scans stored more than once (e.g. a CSV import that landed on top of
// existing live records). A genuine duplicate FINDING — a later scan that
// FAILed because its trace was seen before — has its own timestamp, result
// and error text, so it never groups with the original scan and is never
// removed. Within a group, live records (carrying raw scan text) are always
// kept; only imported copies are removable.
function findDuplicateRecordGroups(){
    let groups = {};
    historyRecords.forEach(r => {
        let k = historyRecordKey(r);
        (groups[k] = groups[k] || []).push(r);
    });
    return Object.values(groups).filter(g => removableCopies(g).length > 0);
}

// Which records in a same-scan group may be removed: imported copies when a
// live original exists; extra copies when only imported copies exist. Live
// records are never removable.
function removableCopies(group){
    let live = group.filter(r => r.rawScanData);
    if(live.length >= 1) return group.filter(r => !r.rawScanData);
    return group.slice(1);
}

function removeDuplicateRecords(){
    let dupGroups = findDuplicateRecordGroups();
    if(!dupGroups.length){ showToast('No duplicate records found.'); return; }    let removeCount = dupGroups.reduce((s,g) => s + removableCopies(g).length, 0);
    openPinModal(function(){
        if(!confirm('Remove ' + removeCount + ' duplicate records?\n\nOnly exact copies of the same scan are removed — every genuine scan stays, including scans that found duplicates. A backup snapshot will be saved first.')) return;
        saveBackupSnapshot();
        let toRemove = new Set();
        dupGroups.forEach(g => removableCopies(g).forEach(r => toRemove.add(r)));
        historyRecords = historyRecords.filter(r => !toRemove.has(r));
        persistHistory();
        updateHistoryCount();
        renderHistoryTab();
        showToast('Removed ' + removeCount + ' duplicates. ' + historyRecords.length + ' scans remain.');
    }, 'Supervisor PIN', 'Enter the PIN to remove ' + removeCount + ' duplicate records.');
}

/* ---------- duplicate diagnostic (support tool) ---------- */

// Shows exactly how this phone's records group under several matching rules,
// so a mismatch can be pinpointed from a screenshot.
function diagnoseDuplicates(){
    let el = document.getElementById('dupDiagnosis');
    if(!el) return;
    let traceOf = r => { try { return (r.assemblies.find(a=>a.type==='Final') || r.assemblies[0] || {}).trace || ''; } catch(e){ return ''; } };
    let groupBy = keyFn => {
        let g = {};
        historyRecords.forEach(r => { let k = keyFn(r); (g[k] = g[k] || []).push(r); });
        return Object.values(g).filter(x => x.length > 1);
    };
    let bySecondTrace = groupBy(r => String(r.timestamp||'').slice(0,19) + '|' + traceOf(r));
    let byFullKey = groupBy(r => historyRecordKey(r));
    let removable = findDuplicateRecordGroups().reduce((s,g) => s + removableCopies(g).length, 0);
    let lines = [];
    lines.push('Records on this phone: ' + historyRecords.length);
    lines.push('Groups by second+trace: ' + bySecondTrace.length);
    lines.push('Groups by full key (second+trace+result+error): ' + byFullKey.length);
    lines.push('Removable copies under repair rule: ' + removable);
    let sample = bySecondTrace[0];
    if(sample){
        lines.push('--- Sample pair (second+trace group) ---');
        sample.slice(0,3).forEach((r,i) => {
            lines.push('Copy ' + (i+1) + ': ts=' + r.timestamp + ' result=' + r.result + ' raw=' + (r.rawScanData ? r.rawScanData.length + ' chars' : 'NONE') + ' restored=' + !!r.restored);
            lines.push('  err=' + JSON.stringify(String(r.errorReason||'').slice(0,80)));
            lines.push('  key=' + historyRecordKey(r));
        });
        if(sample.length > 1){
            let a = sample[0], b = sample[1];
            lines.push('Keys equal: ' + (historyRecordKey(a) === historyRecordKey(b)));
            lines.push('Second equal: ' + (String(a.timestamp).slice(0,19) === String(b.timestamp).slice(0,19)) + ' | Trace equal: ' + (traceOf(a) === traceOf(b)) + ' | Result equal: ' + (a.result === b.result) + ' | Error equal: ' + ((a.errorReason||'') === (b.errorReason||'')));
        }
    } else {
        lines.push('No second+trace groups at all.');
        let r0 = historyRecords[0];
        if(r0) lines.push('First record: ts=' + r0.timestamp + ' trace=' + traceOf(r0) + ' result=' + r0.result + ' raw=' + (r0.rawScanData ? r0.rawScanData.length + ' chars' : 'NONE'));
    }
    el.style.display = '';
    el.textContent = lines.join('\n');
}

function restoreHistoryBackup(){
    let b = readHistoryBackup();
    if(!b || !b.records.length){ showToast('No backup snapshot on this phone.'); refreshBackupButton(); return; }
    let res = mergeHistoryRecords(b.records);
    showToast('Restored ' + res.added + ' scans from backup' + (res.skipped ? ' (' + res.skipped + ' already present)' : '') + '.');
    refreshBackupButton();
}

/* ---------- CSV import (history recovery) ---------- */

// Small CSV parser: handles quoted fields, embedded commas/quotes/newlines.
function parseCsvText(text){
    let rows = [], row = [], field = '', inQuotes = false;
    text = String(text || '').replace(/^\uFEFF/, '');
    for(let i=0;i<text.length;i++){
        let ch = text[i];
        if(inQuotes){
            if(ch === '"'){
                if(text[i+1] === '"'){ field += '"'; i++; }
                else inQuotes = false;
            } else field += ch;
        } else if(ch === '"'){ inQuotes = true; }
        else if(ch === ','){ row.push(field); field = ''; }
        else if(ch === '\n' || ch === '\r'){
            if(ch === '\r' && text[i+1] === '\n') i++;
            row.push(field); field = '';
            if(row.length > 1 || row[0] !== '') rows.push(row);
            row = [];
        } else field += ch;
    }
    if(field !== '' || row.length){ row.push(field); if(row.length > 1 || row[0] !== '') rows.push(row); }
    return rows;
}

// Rebuild history records from a GM Scan Pro CSV export (current Date/Time
// columns or the older single Timestamp column). Raw scan text is not in the
// CSV, so restored records carry assemblies + result only — enough for the
// history list, exports, and duplicate checks.
function recordsFromCsv(text){
    let rows = parseCsvText(text);
    if(rows.length < 2) return [];
    let head = rows[0].map(h => String(h).trim());
    let col = name => head.indexOf(name);
    let iDate = col('Date'), iTime = col('Time'), iTs = col('Timestamp');
    let iRes = col('Result'), iErr = col('ErrorReason');
    if(iRes < 0 || (iTs < 0 && (iDate < 0 || iTime < 0))) return [];
    let finals = [], converters = [];
    head.forEach((h,idx) => {
        let mf = /^Final(\d+)_(VPPS|Part|Trace)$/.exec(h);
        let mc = /^Converter(\d+)_(VPPS|Part|Trace)$/.exec(h);
        if(mf){ (finals[+mf[1]] = finals[+mf[1]] || {})[mf[2].toLowerCase()] = idx; }
        if(mc){ (converters[+mc[1]] = converters[+mc[1]] || {})[mc[2].toLowerCase()] = idx; }
    });
    let duns = '';
    try { duns = expectedDuns(); } catch(e){}
    let out = [];
    for(let r=1;r<rows.length;r++){
        let cells = rows[r];
        let ts = '';
        if(iTs >= 0){
            let d = new Date(cells[iTs]);
            if(!isNaN(d.getTime())) ts = d.toISOString();
        } else {
            let dm = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(cells[iDate]||'').trim());
            let tm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(cells[iTime]||'').trim());
            if(dm && tm){
                let d = new Date(+dm[3], +dm[1]-1, +dm[2], +tm[1], +tm[2], +(tm[3]||0));
                if(!isNaN(d.getTime())) ts = d.toISOString();
            }
        }
        if(!ts) continue;
        let assemblies = [];
        let addGroup = (group, type) => {
            group.forEach(g => {
                if(!g) return;
                let part = g.part != null ? String(cells[g.part]||'') : '';
                let trace = g.trace != null ? String(cells[g.trace]||'') : '';
                let vpps = g.vpps != null ? String(cells[g.vpps]||'') : '';
                if(part || trace) assemblies.push({type:type, vpps:vpps, part:part, trace:trace, duns:duns});
            });
        };
        addGroup(finals, 'Final');
        addGroup(converters, 'Converter');
        if(!assemblies.length) continue;
        let res = String(cells[iRes]||'').trim().toUpperCase();
        if(res !== 'PASS' && res !== 'FAIL') continue; // never invent a PASS from a blank/garbled cell
        out.push({
            timestamp: ts,
            result: res,
            errorReason: iErr >= 0 ? String(cells[iErr]||'') : '',
            assemblies: assemblies,
            rawScanData: '',
            restored: true
        });
    }
    return out;
}

function importHistoryCsv(input){
    let file = input && input.files && input.files[0];
    if(!file) return;
    let reader = new FileReader();
    reader.onload = function(){
        try {
            let recs = recordsFromCsv(String(reader.result || ''));
            if(!recs.length){ showToast('No scan records found in that CSV.'); return; }
            let res = mergeHistoryRecords(recs);
            showToast('Imported ' + res.added + ' scans' + (res.skipped ? ' (' + res.skipped + ' already present)' : '') + '. Duplicate checks now cover them.');
        } catch(e){
            showToast('Could not read that CSV file.');
        }
        input.value = '';
    };
    reader.onerror = function(){ showToast('Could not read that CSV file.'); input.value = ''; };
    reader.readAsText(file);
}

function exportHistoryCsv(){
    if(historyRecords.length === 0){showToast('No history available yet.');return;}
    let maxFinal = 0; let maxConverter = 0;
    historyRecords.forEach(h=>{
        let f = h.assemblies.filter(a=>a.type==='Final').length;
        let c = h.assemblies.filter(a=>a.type==='Converter').length;
        if(f > maxFinal) maxFinal = f;
        if(c > maxConverter) maxConverter = c;
    });
    let headers = ['Date','Time','Result','ErrorReason'];
    for(let i=1;i<=maxFinal;i++){headers.push(`Final${i}_VPPS`);headers.push(`Final${i}_Part`);headers.push(`Final${i}_Trace`);}
    for(let i=1;i<=maxConverter;i++){headers.push(`Converter${i}_VPPS`);headers.push(`Converter${i}_Part`);headers.push(`Converter${i}_Trace`);}
    let csv = headers.join(',') + '\n';
    historyRecords.forEach(h=>{
        let ft = formatLocalDateTime(h.timestamp);
        let row = [ft.date, ft.time, h.result, h.errorReason || ''];
        let finals = h.assemblies.filter(a=>a.type==='Final');
        let converters = h.assemblies.filter(a=>a.type==='Converter');
        for(let i=0;i<maxFinal;i++){
            let f = finals[i];
            row.push(f ? f.vpps : '');row.push(f ? f.part : '');row.push(f ? f.trace : '');
        }
        for(let i=0;i<maxConverter;i++){
            let c = converters[i];
            row.push(c ? c.vpps : '');row.push(c ? c.part : '');row.push(c ? c.trace : '');
        }
        csv += row.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',') + '\n';
    });
    const blob = new Blob([csv], {type:'text/csv'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = 'GM_Validation_History.csv'; link.style.display = 'none';
    document.body.appendChild(link);
    let downloadWorked = true;
    try{link.click();}catch(e){downloadWorked = false;}
    document.body.removeChild(link);
    let downloadSupported = typeof HTMLAnchorElement !== 'undefined' && 'download' in HTMLAnchorElement.prototype;
    if(!downloadWorked || !downloadSupported){
        window.open(url, '_blank');
        alert('If the file did not download automatically, use your browser Share/Save option on the page that just opened to save the CSV.');
    }
    setTimeout(()=>URL.revokeObjectURL(url), 10000);
}

function openHistoryModal(){
    let body = document.getElementById('historyModalBody');
    let modal = document.getElementById('historyModal');
    if(!body || !modal) return;
    let last20 = historyRecords.slice(-20).reverse();
    if(last20.length === 0){
        body.innerHTML = '<div style="text-align:center;padding:32px;color:var(--muted);font-size:0.95rem;">No recent scans stored in this session yet.</div>';
    } else {
        let h = '';
        last20.forEach((rec, idx) => {
            let isPass = rec.result === 'PASS';
            let badgeClass = isPass ? 'badge-pass' : 'badge-fail';
            let timeStr = formatHistoryTime(rec.timestamp);
            h += `<div class="history-item">
                <div class="history-item-header">
                    <span><b>#${historyRecords.length - idx}</b> &bull; ${timeStr}</span>
                    <span class="${badgeClass}">${rec.result}</span>
                </div>
                ${rec.errorReason ? `<div class="history-reason">${rec.errorReason}</div>` : `<div style="font-size:0.85rem;color:var(--green);font-weight:600;margin-top:4px;">GMW 15862 Compliant &bull; All checks passed</div>`}
                <div class="history-raw">${escapeHtml(rec.rawScanData || (rec.restored ? '(restored from CSV — raw scan text was not in the export)' : ''))}</div>
            </div>`;
        });
        body.innerHTML = h;
    }
    modal.classList.add('open');
    document.body.style.overflow = 'hidden';
}

function closeHistoryModal(){
    let modal = document.getElementById('historyModal');
    if(modal) modal.classList.remove('open');
    document.body.style.overflow = '';
}

function handleModalClick(event){
    let modal = document.getElementById('historyModal');
    if(event.target === modal){
        closeHistoryModal();
    }
}

function openHelpModal() {
    let m = document.getElementById('helpModal');
    if (m) m.classList.add('open');
    document.body.style.overflow = 'hidden';
}

function closeHelpModal() {
    let m = document.getElementById('helpModal');
    if (m) m.classList.remove('open');
    document.body.style.overflow = '';
}

function handleHelpModalClick(event) {
    let m = document.getElementById('helpModal');
    if (event.target === m) closeHelpModal();
}

function historyListHtml(){
  let last20=historyRecords.slice(-20).reverse();
  if(!last20.length) return '<div style="text-align:center;padding:32px;color:var(--muted);font-size:.95rem;">No scans yet — validated labels will appear here.</div>';
  let h='';
  last20.forEach((rec,idx)=>{
    let isPass=rec.result==='PASS';
    h+='<div class="history-item"><div class="history-item-header"><span><b>#'+(historyRecords.length-idx)+'</b> &bull; '+escapeHtml(formatHistoryTime(rec.timestamp))+'</span><span class="'+(isPass?'badge-pass':'badge-fail')+'">'+rec.result+'</span></div>'
      +(rec.errorReason?'<div class="history-reason">'+escapeHtml(rec.errorReason)+'</div>':'<div style="font-size:.85rem;color:var(--green);font-weight:600;margin-top:4px;">GMW 15862 Compliant &bull; All checks passed</div>')
      +'<div class="history-raw">'+escapeHtml(rec.rawScanData||(rec.restored?'(restored from CSV — raw scan text was not in the export)':''))+'</div></div>';
  });
  return h;
}

function renderHistoryTab(){ let b=document.getElementById('historyTabBody'); if(b) b.innerHTML=historyListHtml(); refreshBackupButton(); }

/* ---------- settings UI ---------- */

