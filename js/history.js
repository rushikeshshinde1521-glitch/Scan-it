/* ==========================================================================
 * GM Scan Pro — js/history.js
 * --------------------------------------------------------------------------
 * On-device scan history: records, localStorage persistence, CSV
 * export, history tab rendering, history/help modals.
 * Load order (plain <script> tags, NOT ES modules — this keeps the app working
 * from file:// and plain intranet hosting with no build step):
 *   config -> utils -> dpm -> parser -> scanner -> history -> settings -> ui
 * ========================================================================== */

function persistHistory(){
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(historyRecords)); } catch(e){}
}

function updateHistoryCount(){
    // FIX: element is 'historyBadgeCount'; guard against missing element so validation can never be aborted.
    let badge = document.getElementById('historyBadgeCount') || document.getElementById('historyCount');
    if (badge) badge.textContent = historyRecords.length;
    let tb = document.getElementById('tabHistoryBadge');
    if (tb) { tb.textContent = historyRecords.length; tb.style.display = historyRecords.length ? 'flex' : 'none'; }
}

function saveHistory(result,raw,errorReason,assemblies){
    historyRecords.push({timestamp:new Date().toISOString(),result:result,errorReason:errorReason,assemblies:assemblies,rawScanData:raw});
    persistHistory();
    updateHistoryCount();
    playScanFeedback(result);
    try {
        let fa = assemblies.find(a => a.type === 'Final') || {};
        let sa = assemblies.find(a => a.type === 'Converter') || {};
        fetch(serverApiUrl('/api/scan'), {
            method: 'POST',
            headers: serverApiHeaders({'Content-Type': 'application/json'}),
            body: JSON.stringify({
                device: getDeviceId(),
                result: result,
                raw_data: raw,
                error_reason: errorReason,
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

/* ---------- PIN-gated history clear (v17.7) ---------- */

let pinAttempts = 0;

function clearHistory(){
    if(!historyRecords.length){ showToast('History is already empty.'); return; }
    openPinModal();
}

function openPinModal(){
    pinAttempts = 0;
    let m = document.getElementById('pinModal');
    let input = document.getElementById('pinInput');
    let err = document.getElementById('pinError');
    if(!m) return;
    if(input) input.value = '';
    if(err) err.textContent = '';
    m.classList.add('open');
    setTimeout(()=>{ if(input) input.focus(); }, 80);
}

function closePinModal(){
    let m = document.getElementById('pinModal');
    if(m) m.classList.remove('open');
}

function handlePinModalClick(event){
    if(event.target && event.target.id === 'pinModal') closePinModal();
}

function submitClearPin(){
    let input = document.getElementById('pinInput');
    let err = document.getElementById('pinError');
    let entered = input ? String(input.value || '').trim() : '';
    if(entered === CLEAR_HISTORY_PIN){
        closePinModal();
        doClearHistory();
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
        try { localStorage.setItem(HISTORY_BACKUP_KEY, JSON.stringify({clearedAt:new Date().toISOString(), records:historyRecords})); } catch(e){}
        historyRecords = [];
        persistHistory();
        updateHistoryCount();
        renderHistoryTab();
        showToast('History cleared. Backup snapshot saved.');
    }
}

function readHistoryBackup(){
    try {
        let b = JSON.parse(localStorage.getItem(HISTORY_BACKUP_KEY) || 'null');
        return (b && Array.isArray(b.records)) ? b : null;
    } catch(e){ return null; }
}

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

// Merge restored records into history without duplicating scans already present.
// Identity of a scan = its timestamp + first trace code.
function mergeHistoryRecords(incoming){
    let keyOf = r => {
        let t = '';
        try { t = (r.assemblies.find(a=>a.type==='Final') || r.assemblies[0] || {}).trace || ''; } catch(e){}
        return (r.timestamp || '') + '|' + t;
    };
    let seen = {};
    historyRecords.forEach(r => { seen[keyOf(r)] = true; });
    let added = 0, skipped = 0;
    incoming.forEach(r => {
        if(!r || !r.timestamp || !Array.isArray(r.assemblies) || !r.assemblies.length){ skipped++; return; }
        let k = keyOf(r);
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
        out.push({
            timestamp: ts,
            result: String(cells[iRes]||'').trim().toUpperCase() === 'FAIL' ? 'FAIL' : 'PASS',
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

