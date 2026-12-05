/* ==========================================================================
 * GM Scan Pro — js/parser.js
 * --------------------------------------------------------------------------
 * GMW 15862 label parsing + validation. Pure functions over scan text,
 * plus runLabelValidation() which renders the PASS/FAIL result.
 * Parser choice is unchanged: DPM shape -> parseDPM, separators ->
 * parseGSRS, otherwise count-driven/continuous.
 * Load order (plain <script> tags, NOT ES modules — this keeps the app working
 * from file:// and plain intranet hosting with no build step):
 *   config -> utils -> dpm -> parser -> scanner -> history -> settings -> ui
 * ========================================================================== */

function validateAndShow(){
    if(typeof historyReady !== 'undefined' && !historyReady) return; // history still loading (v17.15)
    if(typeof flushPendingBeforeValidation === 'function') flushPendingBeforeValidation();
    runLabelValidation();
    refreshServerDupStatus();
    // v16: verdict shows as a fullscreen takeover. Move #out into the modal
    // (moved, not copied — the async server-duplicate chip still lands in it).
    let outEl=document.getElementById('out');
    let body=document.getElementById('verdictBody');
    let modal=document.getElementById('verdictModal');
    if(outEl && body && modal && outEl.innerHTML.trim()){
        body.appendChild(outEl);
        let nextBtn=document.getElementById('verdictNextBtn');
        if(nextBtn) nextBtn.textContent=(typeof getScanMode==='function'&&getScanMode()==='multi')?'SCAN NEXT LABEL':'DONE';
        modal.classList.add('open');
    } else if(outEl){
        outEl.scrollIntoView({behavior:'smooth',block:'start'});
    }
}

// Tabular duplicity report for the FAIL screen: Date | Time | FA | SA
// (trace codes only). Top row is the current scan; below it, every earlier
// scan containing a duplicated trace, newest first — scroll down for older
// scans. Fits the phone width with no sideways scrolling. Highlighted
// traces are the duplicates that were found.
/* v17.12: visible warning on PASS verdicts rendered while the Duplicate
   Check toggle is OFF, so a pass that skipped duplicate checking is never
   mistaken for a fully checked pass. Display only; verdicts unchanged. */
function dupOffNoteHtml(){
    const cd = document.getElementById('checkDup');
    return (cd && !cd.checked)
        ? '<div class="dup-off-note">⚠ Duplicate check was OFF for this scan — duplicates were not checked</div>'
        : '';
}

/* v17.14: visible warning on PASS verdicts rendered while Manual Rules is
   ON but every expected-value field is blank, so a pass that skipped the
   manual check is never mistaken for a manually verified pass. Display
   only; verdicts unchanged. */
function manualEmptyNoteHtml(){
    const sh = document.getElementById('showExpected');
    if(!sh || !sh.checked) return '';
    const f = +faCountInput.value, c = +saCountInput.value;
    let any = false;
    for(let i=1;i<=f && !any;i++){ const p=document.getElementById('fp'+i), v=document.getElementById('fv'+i); if((p && p.value) || (v && v.value)) any = true; }
    for(let i=1;i<=c && !any;i++){ const p=document.getElementById('cp'+i), v=document.getElementById('cv'+i); if((p && p.value) || (v && v.value)) any = true; }
    return any ? '' : '<div class="dup-off-note">⚠ Manual Rules is ON but no expected values are set — manual rules were not checked</div>';
}

function buildDuplicateTableHtml(report){
    if(!report || !report.rows || !report.rows.length) return '';
    let cellStyle = 'padding:6px 4px;border-bottom:1px solid #f3e2e2;vertical-align:top;word-break:break-all;';
    let matched = report.matchedTraces || [];
    let traceCell = traces => traces.length ? traces.map(t => matched.includes(t)
        ? '<span style="background:#ffebee;color:#b71c1c;font-weight:800;border-radius:4px;padding:0 2px;">' + escapeHtml(t) + '</span>'
        : escapeHtml(t)).join('<br>') : '—';
    let rows = report.rows.map(f=>{
        let tag = f.kind === 'current'
            ? '<div style="font-size:.62rem;font-weight:900;color:#b71c1c;">CURRENT</div>'
            : '<div style="font-size:.62rem;font-weight:800;color:' + (f.result === 'PASS' ? '#2e7d32' : '#b71c1c') + ';">' + escapeHtml(f.result || '') + '</div>';
        let rowStyle = f.kind === 'current' ? 'background:#fff8e1;font-weight:700;' : '';
        return '<tr style="' + rowStyle + '"><td style="' + cellStyle + '">' + escapeHtml(f.date) + '</td><td style="' + cellStyle + '">' + escapeHtml(f.time) + tag + '</td><td style="' + cellStyle + '">' + traceCell(f.faTraces) + '</td><td style="' + cellStyle + '">' + traceCell(f.saTraces) + '</td></tr>';
    }).join('');
    let headStyle = 'padding:6px 4px;background:#ffebee;color:#900;font-weight:800;text-align:left;border-bottom:1px solid #ffcdd2;';
    return '<div style="text-align:left;margin-bottom:10px;">'
        + '<div style="font-size:.8rem;font-weight:800;color:#900;margin-bottom:6px;">Duplicate traces — all scans</div>'
        + '<div style="max-height:38vh;overflow-y:auto;overflow-x:hidden;border:1px solid #ffcdd2;border-radius:10px;background:#fff;">'
        + '<table style="width:100%;table-layout:fixed;border-collapse:collapse;font-size:.7rem;font-family:ui-monospace,Menlo,Consolas,monospace;color:#222;">'
        + '<colgroup><col style="width:23%"><col style="width:19%"><col style="width:29%"><col style="width:29%"></colgroup>'
        + '<thead><tr><th style="' + headStyle + '">Date</th><th style="' + headStyle + '">Time</th><th style="' + headStyle + '">FA</th><th style="' + headStyle + '">SA</th></tr></thead>'
        + '<tbody>' + rows + '</tbody></table></div>'
        + '<div style="font-size:.72rem;color:#777;margin-top:5px;">Top row = this scan. Below: every earlier scan with the highlighted trace, newest first.'
        + (report.hasWithinLabel ? ' The highlighted trace is also repeated within this label.' : '')
        + '</div></div>';
}

function validateHeader(t){
    let s=normalizeSeparators(t).trim();
    let isDotMatrix = false;
    let surfEl = document.querySelector('input[name="surfaceType"]:checked');
    if (surfEl && surfEl.value === 'dotmatrix') isDotMatrix = true;
    
    if (isDotMatrix) return '';

    if (s.startsWith('[)>') || s.startsWith('[)<')) {
        // Must contain 06 OR have valid GM assembly structure starting immediately with Y (Android omission case)
        if (s.includes('06') || /\[\)>Y\d{13}|\[\)>YP/i.test(s) || /Y\d{13}P\d{8}/i.test(s)) {
            return '';
        }
        return 'Header Validation: Missing 06 format indicator in ISO envelope';
    }
    
    if (/^(?:Y\d{13}|P\d{8}|12V)/i.test(s)) {
        return '';
    }
    
    return 'Header Validation: Invalid Data Header (must start with [)>06 or valid GM structure)';
}

function parseGSRS(s){s=normalizeSeparators(s);let o=[];s.split(/<RS>/i).forEach(r=>{let a={VPPS:'',Part:'',DUNS:'',Trace:''};r.split(/<GS>/i).forEach(f=>{f=f.trim();if(f.startsWith('Y'))a.VPPS=f;else if(f.startsWith('P'))a.Part=f;else if(f.startsWith('12V'))a.DUNS=f;else if(f.startsWith('T'))a.Trace=f;});if(a.VPPS||a.Trace)o.push(a)});return o;}

// FIX #2: Correct substring boundaries so single-assembly counts don't capture trailing secondary assemblies
// Additionally locate Trace Codes after DUNS so malformed/shorter Trace Codes are reported with their true length

function parseScanditCountDriven(s,count){
    s=normalizeSeparators(s).replace(/^\[\)>06/,'').replace(/^\[\)<RS>06/,'');
    let resultBox=[],pos=0;
    while(resultBox.length<count && pos<s.length){
        let y=s.indexOf('Y',pos); if(y<0) break;
        let p=s.indexOf('P',y); 
        let d=s.indexOf('12V',p); 
        let t=s.indexOf('T',d);
        if(p<0||d<0||t<0) break;
        
        // GM Trace code is 16 characters after T (total 17 chars including T).
        // A new assembly VPPS 'Y' should only be recognized AFTER the 16-character trace code is completed (t + 17).
        let n=s.indexOf('Y',t+17); 
        if(n<0) n=s.length;
        
        let vppsVal=s.substring(y,p);
        let partVal=s.substring(p,d);
        let dunsVal=s.substring(d,t);
        let traceVal=s.substring(t,n);
        
        resultBox.push({VPPS:vppsVal,Part:partVal,DUNS:dunsVal,Trace:traceVal});
        pos=n;
    }
    let extra=''; 
    if(pos<s.length && s.substring(pos).trim().length>0){
        extra='Unexpected extra assembly data detected: ' + s.substring(pos).trim();
    }
    return {arr:resultBox,extra:extra};
}

function validateVpps(v) {
    if (!v || v === 'Y') return 'VPPS Missing';
    if (!/^Y\d{13}[A-Z]$/i.test(v)) {
        if (v.length !== 15) return 'VPPS length 14 required (Found ' + (v.length - 1) + ')';
        return 'VPPS format invalid - expected Y + 13 digits + 1 uppercase letter';
    }
    return '';
}

function validatePart(v){if(!v||v==='P')return'Part Number Missing - Expected field beginning with P';if(!/^P\d{8}$/.test(v))return'P + 8 digits required';return'';}

function validateDuns(v){let D=expectedDuns();if(!v||v==='12V')return'DUNS Missing';if(String(v).toUpperCase()!==D)return'Expected DUNS '+D;return'';}

function validateTrace(v,t){if(!v||v==='T'||v==='TY')return'Trace Code Missing - Expected field beginning with T';let x=v.substring(1);if(t==='Final'&&x.length!==16)return'Final Trace length 16 required';if(t==='Converter'&&x.length!==16)return'Converter Trace length 16 required';return'';}

function fieldLengthWithoutDi(n,v){if(!v)return 0;if(n==='DUNS')return v.length-3;return v.length-1;}

function getScanMode(){let m=document.querySelector('input[name="scanMode"]:checked');return m?m.value:'single';}

/* ============ PWA PERSISTENCE ============ */

let lastScanAssemblies=[];

function hasSeparators(s){s=normalizeSeparators(s);return s.includes('<GS>')||s.includes('<RS>');}

function parseContinuous(s,count){
    s=normalizeSeparators(s).replace(/^\[\)>06/,'').replace(/^\[\)<RS>06/,'').replace(/<GS>|<RS>/gi,'');
    let resultBox=[],pos=0;
    while(resultBox.length<count){
        let y=s.indexOf('Y',pos); if(y<0) break;
        let p=s.indexOf('P',y); let d=s.indexOf('12V',p); let t=s.indexOf('T',d);
        if(p<0||d<0||t<0) break;
        let n=s.indexOf('Y',t+1); if(n<0) n=s.length;
        resultBox.push({VPPS:s.substring(y,p),Part:s.substring(p,d),DUNS:s.substring(d,t),Trace:s.substring(t,n)});
        pos=n;
    }
    return resultBox;
}
// Dot-peen direct-part marks: one concatenated assembly, no separators, with
// characters between the fields that the continuous parser glues to the wrong
// field (e.g. Y9310100000000J1P1272638312V606038362T82262581869F0RL0).
// Only fires on the DPM shape; every other label keeps its existing parser.

function parseDPM(s){
    s=normalizeSeparators(s);
    if(hasSeparators(s)) return null;
    const cnt=(re)=>(s.match(re)||[]).length;
    if(cnt(/Y\d{13}[A-Z]/gi)!==1) return null;
    if(cnt(/P\d{8}/g)!==1) return null;
    if(cnt(/12V\d{9}/gi)!==1) return null;
    if(cnt(/T[A-Z0-9]{16}/gi)!==1) return null;
    const full=s.match(/^Y\d{13}[A-Z](.*?)P\d{8}(.*?)12V\d{9}(.*?)T[A-Z0-9]{16}$/i);
    if(!full) return null;
    if(!full[1]&&!full[2]&&!full[3]) return null; // contiguous: not DPM, old parser handles it
    const vpps=(s.match(/^Y\d{13}[A-Z]/i)||[])[0];
    const part=(s.match(/P\d{8}/)||[])[0];
    const duns=(s.match(/12V\d{9}/i)||[])[0];
    const trace=(s.match(/T[A-Z0-9]{16}$/i)||[])[0];
    if(!vpps||!part||!duns||!trace) return null;
    const pi=s.indexOf(part),di=s.indexOf(duns),ti=s.indexOf(trace);
    if(!(pi>0&&di>pi&&ti>di)) return null;
    return {VPPS:vpps.toUpperCase(),Part:part,DUNS:duns.toUpperCase(),Trace:trace.toUpperCase()};
}

function runLabelValidation(){
    if(+faCountInput.value > 1000 || +saCountInput.value > 1000){resultBox.innerHTML ='<div class="fail"><b>FAIL</b><br>Out of Range - Final and Converter values must be between 0 and 1000.</div>';return;}
    let errs=[],rows='',raw=scanInput.value;let exp=+faCountInput.value + +saCountInput.value;
    let h=validateHeader(raw);if(h)errs.push('Header Validation: '+h);
    let arr=[];
    let dpmA=parseDPM(raw);
    if(dpmA){
        // A dot-peen mark carries exactly one assembly: validate what is there.
        arr=[dpmA];exp=1;
    }else if(hasSeparators(raw)){
        arr=parseGSRS(raw);
    }else{
        let p=parseScanditCountDriven(raw,exp);
        arr=p.arr;
        if(arr.length===0){arr=parseContinuous(raw,exp);}
        if(p.extra) errs.push(p.extra);
    } 
    if(arr.length!==exp)errs.push('Expected Assemblies '+exp+' Found '+arr.length);
    arr.forEach((a,i)=>{
        let typ=i<+faCountInput.value?'Final':'Converter';
        let idx=i<+faCountInput.value?i+1:i-(+faCountInput.value)+1;
        let ep=document.getElementById((typ==='Final'?'fp':'cp')+idx);
        let ev=document.getElementById((typ==='Final'?'fv':'cv')+idx);
        if(document.getElementById('showExpected').checked && ep && ep.value && a.Part.replace(/^P/,'')!==ep.value)
            errs.push(`${typ} Part #${idx}: Expected ${ep.value} Found ${a.Part.replace(/^P/,'')}`);
        if(document.getElementById('showExpected').checked && ev && ev.value && !a.VPPS.substring(1).startsWith(ev.value.replace(/^Y/i, '')))
            errs.push(`${typ} VPPS #${idx}: Expected ${ev.value}`);
        
        [['VPPS',validateVpps(a.VPPS),a.VPPS],
         ['Part',validatePart(a.Part),a.Part],
         ['DUNS',validateDuns(a.DUNS),a.DUNS],
         ['Trace',validateTrace(a.Trace,typ),a.Trace]].forEach(r=>{
            if(r[1])errs.push(typ+' '+r[0]+': '+r[1]);
            let typLabel = typ === 'Final' ? 'FA' : 'SA';
            rows+=`<tr><td>${typLabel} ${r[0]}</td><td>${r[2]}</td><td>${fieldLengthWithoutDi(r[0],r[2])}</td><td>${r[1]?'FAIL':'PASS'}</td><td>${r[1]}</td></tr>`;
        });
    }); 
    let assemblies = [];
    arr.forEach((a,i)=>{
        let record = {
            type: i < +faCountInput.value ? 'Final' : 'Converter',
            vpps: a.VPPS,
            part: a.Part.replace(/^P/,''),
            trace: a.Trace,
            duns: a.DUNS
        };
        assemblies.push(record);
    });
    lastScanAssemblies=assemblies;

    // Structured duplicate findings for the tabular report on the FAIL
    // screen: the current scan on top, then every earlier scan containing
    // a duplicated trace, newest first. Detection is unchanged — PASS-only
    // history matching (plus within-label repeats) decides the FAIL; the
    // report only displays the full occurrence history for those traces.
    let duplicateReport = {matchedTraces: [], rows: [], hasWithinLabel: false};
    if(errs.length === 0 && document.getElementById('checkDup').checked){
        // v17.3: collect EVERY duplicate (Final + each Converter) so the FAIL
        // banner lists them all — never overwrite one duplicate with another.
        let duplicateReasons = [];
        let seenInScan = {};
        let inLabelOccurrences = {};
        let matchedTraces = [];
        assemblies.forEach((a,i)=>{
            if(!a.trace) return;
            let lbl = a.type==='Final' ? 'Final Assembly' : ('Converter '+(i-(+faCountInput.value)+1));
            (inLabelOccurrences[a.trace] = inLabelOccurrences[a.trace] || []).push(a.type);
            // (1) same trace twice inside this one label
            if(seenInScan[a.trace]){
                duplicateReasons.push('Duplicate ' + lbl + ' Trace | ' + a.trace + ' | Same trace appears twice in this label (' + seenInScan[a.trace] + ' and ' + lbl + ')');
                if(!matchedTraces.includes(a.trace)) matchedTraces.push(a.trace);
            } else {
                seenInScan[a.trace] = lbl;
            }
            // (2) trace already PASSED in this device's history (first match is
            // enough). Only PASS records count: a trace is "used" once a label
            // with it has passed. FAIL records are rejected labels — they must
            // not block the corrected label when it is rescanned. A trace can
            // still pass at most once; any rescan of a passed trace flags here.
            let foundInHistory = false;
            historyRecords.forEach(h=>{
                if(foundInHistory || !h.assemblies || h.result !== 'PASS') return;
                h.assemblies.forEach(old=>{
                    if(!foundInHistory && old.trace === a.trace){
                        let ft = formatLocalDateTime(h.timestamp);
                        duplicateReasons.push('Duplicate ' + lbl + ' Trace | ' + a.trace + ' | Previous Scan: ' + ft.date + ' ' + ft.time);
                        if(!matchedTraces.includes(a.trace)) matchedTraces.push(a.trace);
                        foundInHistory = true;
                    }
                });
            });
        });
        duplicateReport.hasWithinLabel = Object.keys(inLabelOccurrences).some(trace => inLabelOccurrences[trace].length > 1);
        if(matchedTraces.length){
            duplicateReport.matchedTraces = matchedTraces;
            let nowFt = formatLocalDateTime(new Date().toISOString());
            duplicateReport.rows.push({
                kind: 'current',
                date: nowFt.date,
                time: nowFt.time,
                faTraces: assemblies.filter(x=>x.type==='Final').map(x=>x.trace),
                saTraces: assemblies.filter(x=>x.type==='Converter').map(x=>x.trace)
            });
            // Every earlier scan containing a duplicated trace (PASS and FAIL
            // alike — display only), newest first.
            historyRecords
                .filter(h => h.assemblies && h.assemblies.some(old => matchedTraces.includes(old.trace)))
                .sort((x,y) => String(y.timestamp).localeCompare(String(x.timestamp)))
                .forEach(h=>{
                    let ft = formatLocalDateTime(h.timestamp);
                    duplicateReport.rows.push({
                        kind: 'history',
                        result: h.result,
                        date: ft.date,
                        time: ft.time,
                        faTraces: h.assemblies.filter(x=>x.type==='Final').map(x=>x.trace),
                        saTraces: h.assemblies.filter(x=>x.type==='Converter').map(x=>x.trace)
                    });
                });
        }
        duplicateReasons.forEach(r=>errs.push(r));
    }
    let result = errs.length ? 'FAIL' : 'PASS';
    let errorReason = errs.length ? errs.join(' | ') : '';
    if(raw.trim() !== ''){
        // FIX: never let history-save abort validation before the result is shown.
        try { scheduleRecordSave(result, raw, errorReason, assemblies); } catch(e){}
    }
    let manualMatchHtml = '';
    if (document.getElementById('showExpected').checked) {
        let matchItems = [];
        arr.forEach((a, i) => {
            let typ = i < +faCountInput.value ? 'Final' : 'Converter';
            let idx = i < +faCountInput.value ? i + 1 : i - (+faCountInput.value) + 1;
            let ep = document.getElementById((typ === 'Final' ? 'fp' : 'cp') + idx);
            let ev = document.getElementById((typ === 'Final' ? 'fv' : 'cv') + idx);
            let typLabel = typ === 'Final' ? 'FA' : 'SA';
            if (ep && ep.value) {
                let isMatch = a.Part.replace(/^P/, '') === ep.value;
                matchItems.push(`<div style="display:flex;justify-content:space-between;padding:6px 10px;background:${isMatch?'#e8f5e9':'#ffebee'};border-radius:8px;margin-top:6px;font-size:0.88rem;"><b>${typLabel} #${idx} Part #: Scanned ${a.Part.replace(/^P/,'')} == Expected ${ep.value}</b><span style="color:${isMatch?'#2e7d32':'#c62828'};font-weight:700;">${isMatch?'MATCH ✓':'MISMATCH ✕'}</span></div>`);
            }
            if (ev && ev.value) {
                let cleanExp = ev.value.replace(/^Y/i, '');
                let isMatch = a.VPPS.substring(1).startsWith(cleanExp);
                matchItems.push(`<div style="display:flex;justify-content:space-between;padding:6px 10px;background:${isMatch?'#e8f5e9':'#ffebee'};border-radius:8px;margin-top:6px;font-size:0.88rem;"><b>${typLabel} #${idx} VPPS Prefix: Scanned ${a.VPPS.substring(0,12)}... == Expected ${ev.value}</b><span style="color:${isMatch?'#2e7d32':'#c62828'};font-weight:700;">${isMatch?'MATCH ✓':'MISMATCH ✕'}</span></div>`);
            }
        });
        if (matchItems.length > 0) {
            manualMatchHtml = `<div style="background:#e3f2fd;border:1px solid #90caf9;border-radius:12px;padding:12px;margin-bottom:14px;text-align:left;"><div style="color:#0d47a1;font-weight:700;font-size:0.92rem;margin-bottom:4px;">🎯 MANUAL EXPECTED RULES VERIFICATION:</div>${matchItems.join('')}</div>`;
        }
    }
    if (getScanMode() === 'multi') {
        let fa = assemblies.find(a => a.type === 'Final') || {};
        if (errs.length === 0) {
            // v16.8: full scan data — every assembly with all fields, scrollable
            let fullHtml = assemblies.map((a,i)=>{
                let lbl = a.type==='Final' ? 'Final Assembly' : ('Converter '+(i-(+faCountInput.value)+1));
                return `<div style="background:#fff;border:1px solid rgba(0,0,0,.08);border-radius:12px;padding:10px 12px;margin-top:8px;text-align:left;">`+
                `<div style="font-size:.72rem;font-weight:800;color:#6b7280;letter-spacing:.06em;margin-bottom:6px;">${lbl.toUpperCase()}</div>`+
                `<div style="font-size:.82rem;line-height:1.7;font-family:ui-monospace,Menlo,Consolas,monospace;word-break:break-all;">`+
                `<div>Part&nbsp;&nbsp;${a.part||'—'}</div>`+
                `<div>Trace&nbsp;${a.trace||'—'}</div>`+
                `<div>VPPS&nbsp;&nbsp;${a.vpps||'—'}</div>`+
                `<div>DUNS&nbsp;&nbsp;${a.duns||'—'}</div>`+
                `</div></div>`;
            }).join('');
            resultBox.innerHTML = `<div class="pass" style="padding:28px 16px 20px;border-radius:20px;text-align:center;box-shadow:0 4px 12px rgba(30,126,52,0.25);margin-bottom:10px;">
                <div style="font-size:2rem;font-weight:900;margin-bottom:12px;">✓ PASS</div>
                ${dupOffNoteHtml()}${manualEmptyNoteHtml()}
                <div style="font-size:1.6rem;font-weight:800;font-family:ui-monospace,Menlo,Consolas,monospace;word-break:break-all;line-height:1.5;letter-spacing:.02em;margin-bottom:6px;">${fa.trace || 'N/A'}</div>
                <div style="max-height:32vh;overflow-y:auto;margin-top:8px;">${fullHtml}</div>
            </div>` + manualMatchHtml;
        } else {
            resultBox.innerHTML = `<div class="fail" style="padding:22px 16px;border-radius:20px;text-align:center;box-shadow:0 4px 12px rgba(203,36,49,0.25);margin-bottom:10px;">
                <div style="font-size:1.7rem;font-weight:900;margin-bottom:6px;">✕ FAIL</div>
                <div style="font-size:1.05rem;font-weight:700;margin-bottom:8px;">NON-COMPLIANT LABEL</div>
                ${duplicateReport.rows.length ? buildDuplicateTableHtml(duplicateReport) : `<div style="font-size:0.92rem;font-weight:700;color:#900;background:#ffebee;padding:10px;border-radius:12px;margin-bottom:10px;">${errs.join('<br>')}</div>`}
                <div style="display:inline-block;background:#fff;color:#cb2431;padding:5px 14px;border-radius:20px;font-size:0.82rem;font-weight:800;">Scan Recorded (🕒 #${historyRecords.length})</div>
            </div>` + manualMatchHtml;
        }
    } else {
        resultBox.innerHTML = (errs.length ? '<div class="fail"><b>✕ FAIL — NON-COMPLIANT</b><br>' + (duplicateReport.rows.length ? 'Duplicate trace(s) found — see report below' : errs.join('<br>')) + '</div>' : '<div class="pass"><b>✓ PASS — 100% GMW 15862 COMPLIANT</b><br>All Assembly Rules &amp; Traces Verified' + dupOffNoteHtml() + manualEmptyNoteHtml() + '</div>') + buildDuplicateTableHtml(duplicateReport) + manualMatchHtml + '<table><tr><th>Field</th><th>Value</th><th>Length</th><th>Status</th><th>Reason</th></tr>' + rows + '</table>';
    }
}

function formatScanDisplay(s) {
    s = String(s || '').trim();
    // If it already contains explicit separators or control characters, normalize them
    if (s.includes('<RS>') || s.includes('\x1E') || s.includes('<GS>') || s.includes('\x1D')) {
        let formatted = s
            .replace(/[\x1E\u241E]/g, '<RS>')
            .replace(/[\x1D\u241D]/g, '<GS>')
            .replace(/[\x04\u2404]/g, '<EOT>')
            .replace(/[\x1F\u241F]/g, '<US>')
            .replace(/[\x1C\u241C]/g, '<FS>')
            .replace(/<0x1E>|␞/gi, '<RS>')
            .replace(/<0x1D>|␝/gi, '<GS>')
            .replace(/<0x4>|␄/gi, '<EOT>');
        if ((formatted.startsWith('[)>') || formatted.includes('<RS>06')) && !formatted.endsWith('<EOT>')) {
            formatted += '<EOT>';
        }
        return formatted;
    }
    
    // For Android or continuous scans lacking explicit ASCII control separators,
    // format them professionally into Barcode Data Decoder style ([)<RS>06<GS>...<RS><EOT>)
    let clean = s.replace(/^\[\)\>0?6?/, '');
    let resultBox = [];
    let pos = 0;
    while(pos < clean.length){
        let y = clean.indexOf('Y', pos); if(y < 0) break;
        let p = clean.indexOf('P', y); 
        let d = clean.indexOf('12V', p); 
        let t = clean.indexOf('T', d);
        if(p < 0 || d < 0 || t < 0) break;
        let n = clean.indexOf('Y', t+17); 
        if(n < 0) n = clean.length;
        
        let vpps = clean.substring(y, p);
        let part = clean.substring(p, d);
        let duns = clean.substring(d, t);
        let trace = clean.substring(t, n);
        
        resultBox.push(`<GS>${vpps}<GS>${part}<GS>${duns}<GS>${trace}`);
        pos = n;
    }
    
    if (resultBox.length > 0) {
        return '[)<RS>06' + resultBox.join('<RS>') + '<RS><EOT>';
    }
    return s;
}
