/* ==========================================================================
 * GM Scan Pro — js/ui.js
 * --------------------------------------------------------------------------
 * App shell UI: tab switching, scan form (counts, expected rules),
 * PWA install/standalone behavior, service-worker registration,
 * and the single startup sequence at the bottom of this file.
 * Load order (plain <script> tags, NOT ES modules — this keeps the app working
 * from file:// and plain intranet hosting with no build step):
 *   config -> utils -> dpm -> parser -> scanner -> history -> settings -> ui
 * ========================================================================== */

function stepVal(id,delta){
  let el=document.getElementById(id);
  if(!el) return;
  let v=(parseInt(el.value,10)||0)+delta;
  v=Math.max(0,Math.min(1000,v));
  el.value=v;
  buildExpectedRules();
  persistSettings();
}

function toggleExpected(){
    let box = document.getElementById('expectedBox');
    if(document.getElementById('showExpected').checked){
        box.style.display = 'block';
    } else {
        box.style.display = 'none';
    }
    persistSettings();
}

/* v17.12: Scan-screen status banner for the Duplicate Check toggle.
   Always visible so the checking state is auditable at a glance:
   green when ON, red warning when OFF. Display only. */
function updateDupStatusBanner(){
    const b = document.getElementById('dupStatusBanner');
    const cd = document.getElementById('checkDup');
    if(!b || !cd) return;
    if(cd.checked){
        b.className = 'dup-banner on';
        b.innerHTML = '✓ <b>Duplicate check: ON</b> — traces that already passed will be flagged.';
    } else {
        b.className = 'dup-banner off';
        b.innerHTML = '⚠ <b>DUPLICATE CHECK IS OFF</b> — duplicate labels will NOT be caught. Go to <b>Settings</b> and turn ON “Flag traces that already passed”.';
    }
}

/* Manual Rules expected values (Part # / VPPS per FA/SA) persist with the
   form settings. collectManualRules merges the values on screen over the
   stored ones, so rebuilding the inputs (startup, count changes) never
   loses a typed value. v17.13 fix: before this, the values were never
   saved at all — the toggle stayed ON but every field reopened blank and
   the parser silently skipped the manual checks. */
function collectManualRules(){
  let out={};
  try{ const st=JSON.parse(localStorage.getItem(SETTINGS_KEY)||'{}'); if(st&&st.manualRules&&typeof st.manualRules==='object') out=Object.assign({},st.manualRules); }catch(e){}
  if(expectedRulesBox) expectedRulesBox.querySelectorAll('input').forEach(inp=>{ if(inp.id) out[inp.id]=inp.value; });
  return out;
}
function ruleInputValue(rules,id){
  const v=(rules&&typeof rules[id]==='string')?rules[id]:'';
  return v.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
}
function buildExpectedRules(){const rules=collectManualRules();let h='';let f=+faCountInput.value,c=+saCountInput.value;for(let i=1;i<=f;i++)h+=`<div class="assembly-block"><div class="assembly-title">FA SCAN #${i} (FINAL ASSEMBLY)</div><label class="field"><span>Part #${i}</span><input id=fp${i} placeholder="e.g. 12345678" value="${ruleInputValue(rules,'fp'+i)}" oninput="persistSettings()"></label><label class="field"><span>VPPS #${i}</span><input id=fv${i} placeholder="e.g. 6060383620001" value="${ruleInputValue(rules,'fv'+i)}" oninput="persistSettings()"></label></div>`;for(let i=1;i<=c;i++)h+=`<div class="assembly-block"><div class="assembly-title">SA SCAN #${i} (SUB-ASSEMBLY / CONVERTER)</div><label class="field"><span>Part #${i}</span><input id=cp${i} placeholder="e.g. 12345678" value="${ruleInputValue(rules,'cp'+i)}" oninput="persistSettings()"></label><label class="field"><span>VPPS #${i}</span><input id=cv${i} placeholder="e.g. 6060383620001" value="${ruleInputValue(rules,'cv'+i)}" oninput="persistSettings()"></label></div>`;expectedRulesBox.innerHTML=h;}

function clearScan(){scanInput.value='';} function resetAll(){faCountInput.value=1;saCountInput.value=1;scanInput.value='';resultBox.innerHTML='';buildExpectedRules();}

/* Shared element handles. Defined once here; read by parser.js,
   scanner.js and settings.js at runtime (every script is loaded
   before any of them runs). The id="..." values in index.html
   are unchanged. */

const faCountInput=document.getElementById('f'),saCountInput=document.getElementById('c'),expectedRulesBox=document.getElementById('rules'),scanInput=document.getElementById('scan'),resultBox=document.getElementById('out');

/* Restore persisted history + form settings (survives app close/reload).
   Called once at startup from ui.js. */
function restorePersistedState(){
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) historyRecords = arr; }
  } catch(e){}
  try {
    const st = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    // 2026-10-01: duplicate check now defaults to OFF. One-time reset of any
    // previously saved ON state so existing installs pick up the new default.
    if(!st.dupOffMigrated){ st.checkDup=false; st.dupOffMigrated=true; }
    if (typeof st.f === 'number') faCountInput.value = st.f;
    if (typeof st.c === 'number') saCountInput.value = st.c;
    const sh = document.getElementById('showExpected');
    const cd = document.getElementById('checkDup');
    if (sh) sh.checked = !!st.showExpected;
    if (cd) cd.checked = !!st.checkDup;
    const box = document.getElementById('expectedBox');
    if (box) box.style.display = (sh && sh.checked) ? 'block' : 'none';
    try{ localStorage.setItem(SETTINGS_KEY, JSON.stringify(st)); }catch(e){}
    updateDupStatusBanner();
  } catch(e){}
}

function persistSettings(){
  try {
    let prev={}; try{ prev=JSON.parse(localStorage.getItem(SETTINGS_KEY)||'{}'); }catch(e){}
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      f: +faCountInput.value, c: +saCountInput.value,
      showExpected: !!document.getElementById('showExpected').checked,
      checkDup: !!document.getElementById('checkDup').checked,
      manualRules: collectManualRules(),
      dupOffMigrated: !!prev.dupOffMigrated
    }));
  } catch(e){}
}
// Keep other open instances in sync (same app, not a fresh copy).

window.addEventListener('storage', (e) => {
  if (e.key === HISTORY_KEY) {
    try { const arr = JSON.parse(e.newValue||'[]'); if (Array.isArray(arr)) historyRecords = arr; updateHistoryCount(); } catch(err){}
  } else if (e.key === SETTINGS_KEY) {
    try {
      const st = JSON.parse(e.newValue||'{}');
      if (typeof st.f === 'number') faCountInput.value = st.f;
      if (typeof st.c === 'number') saCountInput.value = st.c;
      const sh = document.getElementById('showExpected'); if (sh) sh.checked = !!st.showExpected;
      const cd = document.getElementById('checkDup'); if (cd) cd.checked = !!st.checkDup;
      updateDupStatusBanner();
      buildExpectedRules();
      const box = document.getElementById('expectedBox');
      if (box) box.style.display = (sh && sh.checked) ? 'block' : 'none';
    } catch(err){}
  }
});

window.addEventListener('keydown', e => {
    if(e.key === 'Escape') {
        closeHistoryModal();
        stopCameraScan(true);
        closeHelpModal();
    }
});

let deferredPrompt = null;

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
});

function showPwaInstallGuide() {
    if (deferredPrompt) {
        deferredPrompt.prompt();
        deferredPrompt.userChoice.then((choiceResult) => {
            if (choiceResult.outcome === 'accepted') {
                showToast("📱 Installing GM Barcode App...");
            }
            deferredPrompt = null;
        });
        return;
    }
    let msg = `<b>📱 How to Install on your Phone (100% Full-Screen):</b><br><br>
               <b>1.</b> Tap your browser's <b>Share / Menu button</b> (square with up arrow in Safari, or 3 dots in Edge/Chrome).<br>
               <b>2.</b> Tap <b>"Add to Home Screen"</b> (or "Add to Phone").<br>
               <b>3.</b> Tap <b>"Add"</b> in the top right.<br><br>
               👉 An app icon titled <b>"GM Barcode App"</b> will be on your Home Screen! It opens full-screen without any browser address bar and allows live camera auto-scanning!`;
    let body = document.getElementById('historyModalBody');
    let modal = document.getElementById('historyModal');
    if (body && modal) {
        body.innerHTML = `<div style="padding:16px;text-align:left;line-height:1.5;color:var(--text);font-size:0.95rem;">${msg}</div>`;
        modal.classList.add('open');
        document.body.style.overflow = 'hidden';
    } else {
        alert("To install: Tap Share in your browser -> Add to Home Screen -> Add!");
    }
}

/* ============ PWA APP-LIKE BEHAVIOUR ============ */

// Open or focus the existing app window instead of launching a fresh browser copy.
// A fixed window name means the browser reuses an already-open GM Scan Pro window.

function openOrFocusApp(){
  const url = location.href.split('#')[0];
  let w = null;
  try { w = window.open(url, APP_WINDOW_NAME); } catch(e){ w = null; }
  if (w) { try { w.focus(); } catch(e){} }
  return !!w;
}
// Install button: if app already installed, just bring it forward; else trigger prompt.

function launchInstalledApp(){
  if (deferredPrompt) {
    deferredPrompt.prompt();
    deferredPrompt.userChoice.then((c) => { if (c.outcome === 'accepted') showToast("📱 Installing GM Scan Pro..."); deferredPrompt = null; });
    return;
  }
  showPwaInstallGuide();
}

// Standalone detection: run like a mobile app (no browser chrome), full-screen.

function isStandalone(){
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    || window.navigator.standalone === true;
}
// Tell the user when it's running as an app.

function announceStandalone(){
  try { if (isStandalone()) document.title = 'GM Scan Pro · App'; } catch(e){}
}

// Robust service worker registration with update handling (keeps a single cached app shell).

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then(reg => {
        console.log('PWA SW registered:', reg.scope);
        // auto-update the running app when a new SW takes over
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              console.log('GM Scan Pro update available (applied on next launch).');
            }
          });
        });
      })
      .catch(err => console.log('PWA SW registration failed:', err));
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // new version active: reload only if user had no unsaved scan text
    const sc = document.getElementById('scan');
    if (!sc || !sc.value) { try { location.reload(); } catch(e){} }
  });
}

// Launch-mode: if this is being opened as a duplicate while an app window is open,
// bring that window forward instead of showing a second copy (best effort, browsers permitting).

try {
  if (window.opener && !isStandalone()) {
    // opened as a popup from the app -> just sync; do not duplicate
  }
} catch(e){}

/* ================= APP-LIKE SHELL + SERVER DUPLICATE CHECK ================= */
/* v16: verdict takeover — #out moves into the fullscreen modal on validate,
   moves back to its home slot on close. */
function closeVerdict(next){
  let modal=document.getElementById('verdictModal');
  let outEl=document.getElementById('out');
  let home=document.getElementById('outHome');
  if(modal) modal.classList.remove('open');
  if(outEl && home && outEl.parentNode!==home) home.appendChild(outEl);
  if(next){
    if(typeof clearScan==='function') clearScan();
    // v16.5 multi-scan loop: verdict -> camera with ONE tap.
    // Click >> PASS >> click >> PASS >> click >> FAIL >> click >> PASS
    if(typeof getScanMode==='function' && getScanMode()==='multi' && typeof startCameraScan==='function'){
      setTimeout(function(){ startCameraScan(); }, 200);
    }
  }
}

function switchTab(name){
  document.body.dataset.tab=name;
  // The Dot Pin tab reuses the Scan panel (same inputs, parser, validation,
  // history): only the decode order changes, via body[data-scanmode].
  const page=(name==='dotpin')?'scan':name;
  const dpm=(name==='dotpin');
  document.body.dataset.scanmode=dpm?'dpm':'label';
  document.querySelectorAll('.tabpage').forEach(s=>s.classList.toggle('active',s.id==='tab-'+page));
  document.querySelectorAll('.tabbar button').forEach(b=>b.classList.toggle('active',b.dataset.tab===name));
  const banner=document.getElementById('dpmModeBanner');
  if(banner) banner.style.display=dpm?'block':'none';
  const cap=document.getElementById('heroCap');
  if(cap) cap.textContent=dpm?'DOT-PIN · needle-etched metal':'READY · Data Matrix / Code 128';
  if(name==='history') renderHistoryTab();
  try{window.scrollTo({top:0});}catch(e){window.scrollTo(0,0);}
}

/* --------------------------------------------------------------------------
 * Startup — the single entry point. Runs after every module above
 * has loaded (scripts are at the end of <body>).
 * -------------------------------------------------------------------------- */
restorePersistedState();
buildExpectedRules();
updateHistoryCount();
announceStandalone();
applySettingsToUI();
applyDotPinVisibility();
renderHistoryTab();
if(typeof setupAutoUpdate==='function') setupAutoUpdate();
updateConnPill();

/* v16.4: auto-update — the home-screen app checks for a new version on launch
   and when returning to foreground. No more close/reopen dance: when an update
   is ready, a banner appears; one tap reloads into the new version. */
function setupAutoUpdate(){
  if(!('serviceWorker' in navigator)) return;
  let banner=document.getElementById('updateBanner');
  let btn=document.getElementById('updateBtn');
  if(btn) btn.onclick=function(){ window.location.reload(); };
  let showBanner=function(){ if(banner) banner.classList.add('show'); };
  navigator.serviceWorker.getRegistration('./sw.js').then(function(reg){
    if(!reg) return;
    // v17.5: an update installed in an earlier session may already be waiting —
    // show the banner for it too, not only for updates found in this session.
    if(reg.waiting && navigator.serviceWorker.controller) showBanner();
    reg.addEventListener('updatefound',function(){
      let nw=reg.installing;
      if(!nw) return;
      nw.addEventListener('statechange',function(){
        if(nw.state==='installed' && navigator.serviceWorker.controller) showBanner();
      });
    });
    // v17.5: with skipWaiting the new worker takes control right away —
    // that moment is also an "update ready" signal for the banner.
    navigator.serviceWorker.addEventListener('controllerchange',function(){
      if(navigator.serviceWorker.controller) showBanner();
    });
    let check=function(){ try{ reg.update(); }catch(e){} };
    check();
    document.addEventListener('visibilitychange',function(){ if(!document.hidden) check(); });
    // v17.5: long-open sessions re-check periodically, so an update pushed
    // while the app sits open still surfaces the banner.
    setInterval(check, 5*60*1000);
  }).catch(function(){});
}
