/* glance.js — Book Production Hub, r124 (2026-12-15, Mia Chen; spec = Marcus Webb's report "BPH - Book Queries Hub Scope" + mockup, David GO 15-12).
 * Per-title "At a glance" panel: the FIRST section under the title box on every title page, plus an "At a glance" entry at the top of the left menu.
 * READ-ONLY. Writes nothing anywhere: no Sheet write, no save call, no state change.
 * Data (all reuse, nothing rebuilt):
 *   - the title object already loaded by BPH (info, dates, prices, stage strip, print jobs, Future edition notes, Quick Notes);
 *   - the Final Files scanner feed through final-files.js (ffFetchFeed / ffFolderFor), the same source as the Final Files + Checks panel below;
 *   - Sheet tab "Book Queries" (read-only GET). Answering stays in Today (Team); Marcus's bph_query.py is the only writer.
 * Cover / review copy / sales kit: the scanner does not track these yet. Rows say "not tracked yet" and light up on their own once the feed carries
 * folder.extras = { cover:{name,mtime,do_not_use:[names]}, review_copy:{name,version,mtime}, sales_kit:{name,version,mtime} } (names/versions as strings).
 */
(function(){
'use strict';
const TAB='Book Queries';
const gl={q:null, qErr:'', qLoading:null};
const E=s=>(typeof esc==='function'?esc(s):String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));
function dmy(s){ const m=/^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d:\d\d))?/.exec(String(s||'')); return m?(m[3]+'-'+m[2]+'-'+m[1]+(m[4]?' '+m[4]:'')):String(s||''); }
function dm(s){ const m=/^(\d{4})-(\d\d)-(\d\d)/.exec(String(s||'')); return m?(m[3]+'-'+m[2]):String(s||''); }
const NOW=()=>{ const d=new Date(), p=n=>String(n).padStart(2,'0'); return p(d.getDate())+'-'+p(d.getMonth()+1)+'-'+d.getFullYear(); };

(function(){ if(document.getElementById('gl-css')) return; const st=document.createElement('style'); st.id='gl-css'; st.textContent=`
.gl{margin:0 0 16px}
.gl-panel{border:4px solid #3F5D42;border-radius:12px;overflow:hidden;background:#F3F6EE;box-shadow:0 0 0 1px #111,0 3px 12px rgba(63,93,66,.22);color:var(--text,#14130F);scroll-margin-top:calc(var(--hh,60px) + 46px)}
.gl-head{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 14px;background:#3F4C3A;border-bottom:3px solid #3F5D42;color:#F1EAD9;flex-wrap:wrap}
.gl-head h3{font-size:1rem;margin:0;color:#F1EAD9}.gl-fresh{font-size:.78rem;color:#DCE3D2}
.gl-top{display:grid;grid-template-columns:150px 1fr;gap:16px;padding:14px;border-bottom:1px solid #B9C7B0}
.gl-cover{width:150px;aspect-ratio:2/3;border:1px solid #111;overflow:hidden;background:#F4F1E8;display:flex;align-items:center;justify-content:center;text-align:center;font-size:.8rem;color:#6B6459;padding:6px}
.gl-cover img{width:100%;height:100%;object-fit:cover;display:block}
.gl-top h2{font-size:1.3rem;margin:0}.gl-sub{color:#6B6459;font-size:.9rem;margin:2px 0 8px}
.gl-facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 14px;font-size:.84rem}
.gl-facts div{min-width:0;overflow-wrap:anywhere}.gl-facts b{display:block;font-size:.68rem;letter-spacing:.05em;text-transform:uppercase;color:#6B6459}
.gl-sh{background:#E3EADA;padding:6px 14px;font-size:.72rem;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#4B453C;display:flex;justify-content:space-between;gap:10px;border-top:1px solid #B9C7B0}
.gl-sh span+span{font-weight:700;color:#6B6459;text-align:right}
.gl-row{display:grid;grid-template-columns:150px 1fr auto;gap:12px;align-items:center;padding:8px 14px;border-bottom:1px solid #D5DECB;font-size:.85rem}
.gl-row:last-child{border-bottom:0}.gl-row .k{font-weight:700}.gl-row .m{color:#4B453C;line-height:1.45;min-width:0;overflow-wrap:anywhere}
.gl-row .m a{color:#2B5AA8}.gl-sub2{color:#6B6459;font-size:.78rem}
.gl-pill{display:inline-block;font-size:.7rem;font-weight:800;border-radius:999px;padding:2px 10px;white-space:nowrap;border:1px solid}
.gl-ok{background:#E9EEE4;color:#2f4f35;border-color:#3F5D42}.gl-warn{background:#FBF0DE;color:#7a4a12;border-color:#C98A3E}
.gl-bad{background:#F7E6E1;color:#8a3626;border-color:#B5503C}.gl-none{background:#F4F1E8;color:#4B453C;border-color:#D2CBB8}
.gl-strip{display:flex;flex-wrap:wrap;gap:5px;padding:10px 14px}
.gl-st{font-size:.72rem;padding:3px 8px;border-radius:5px;border:1px solid}
.gl-more{padding:6px 14px;border-top:1px solid #D5DECB;font-size:.8rem}.gl-more a{color:#2B5AA8}
.gl-q{display:grid;grid-template-columns:78px 1fr;gap:10px;padding:10px 14px;border-bottom:1px solid #E4DFD1;font-size:.86rem}
.gl-q:last-child{border-bottom:0}.gl-q .w{font-size:.72rem;color:#6B6459;font-weight:700}
.gl-ans{margin-top:4px;font-size:.8rem;color:#2f4f35}.gl-wait{margin-top:4px;font-size:.78rem;color:#6B6459}
.gl-note{font-size:.72rem;color:#6B6459;padding:6px 14px;background:#EAF0E2;border-top:1px solid #D5DECB}
.gl-btn{font:600 .72rem inherit;background:none;color:#F1EAD9;border:1px solid #B9AF9B;border-radius:4px;padding:1px 8px;cursor:pointer;margin-left:8px}
@media(max-width:760px){.gl-top{grid-template-columns:1fr}.gl-facts{grid-template-columns:1fr 1fr}.gl-row{grid-template-columns:1fr}}
`; document.head.appendChild(st); })();

// ── Book Queries (read-only GET) ──
async function loadQueries(force){
  if(gl.q && !force) return;
  if(gl.qLoading && !force) return gl.qLoading;
  gl.qLoading=(async()=>{
    if(typeof devMode!=='undefined' && devMode){ gl.q=(window.GLANCE_DEV_QUERIES||[]).slice(); gl.qErr=''; return; }
    try{
      const v=await sheetsGet(CFG.TITLES_SHEET_ID,"'"+TAB+"'!A1:M3000");
      const h=(v[0]||[]).map(x=>String(x||'').trim()), out=[];
      for(let i=1;i<v.length;i++){ const r=v[i]; if(!r||!r[0]) continue; const o={}; h.forEach((k,j)=>{ if(k) o[k]=r[j]==null?'':String(r[j]); }); out.push(o); }
      gl.q=out; gl.qErr='';
    }catch(e){
      gl.q=[];
      if(typeof isAuthFailure==='function'&&isAuthFailure(e)) gl.qErr='Sheet not signed in, so queries cannot be shown.';
      else if(/ 400 /.test(String(e&&e.message))) gl.qErr=''; // tab not created yet = no queries
      else gl.qErr='Queries could not be read just now.';
    }
  })().finally(()=>{ gl.qLoading=null; });
  return gl.qLoading;
}

// ── helpers ──
const pill=(c,t)=>'<span class="gl-pill gl-'+c+'">'+E(t)+'</span>';
const row=(k,m,p)=>'<div class="gl-row"><span class="k">'+E(k)+'</span><span class="m">'+m+'</span><span>'+(p||'')+'</span></div>';
const jump=(tid,key,label)=>'<a href="#" onclick="jumpToSection(\''+E(tid)+'\',\''+key+'\');return false">'+E(label)+'</a>';
function priceLine(t){ const p=t.price||{}, a=[]; if(p.pbkGBP||p.pbkUSD) a.push('PBK '+[p.pbkGBP,p.pbkUSD].filter(Boolean).join(' / ')); if(p.hbkGBP) a.push('HBK '+p.hbkGBP); if(p.ebkUSD) a.push('eBook '+p.ebkUSD); return a.join(' · '); }
function trimShort(s){ s=String(s||''); const m=/(\d+)\s*mm\s*x\s*(\d+)\s*mm/i.exec(s); return m?(m[1]+' x '+m[2]+' mm'):s; }
// r126: outstanding stages only; the done / not required ones sit behind a "Show N done" link.
const stShowDone=new Set();
const stDone=s=>s.status==='Complete'||s.status==='Not Required';
function stageChip(s){
  const c=stDone(s)?'ok':s.status==='In Progress'?'warn':'none';
  const tail=c==='ok'?' ✓'+(s.expectedDate&&s.status==='Complete'?' '+dm(s.expectedDate):''):(s.status==='In Progress'?' · in progress':' · '+(s.status||'Not Started'));
  const note=s.notes?' · '+String(s.notes).replace(/\s+/g,' ').slice(0,40):'';
  return '<span class="gl-st gl-'+c+'" title="'+E(s.name+': '+(s.status||'')+(s.notes?' — '+s.notes:''))+'">'+E(s.name)+E(tail)+E(note)+'</span>';
}
function stageHtml(t){
  const st=((t.pipeline||{}).stages||[]), open=st.filter(s=>!stDone(s)), n=st.length-open.length, all=stShowDone.has(t.id);
  const head='<div class="gl-sh"><span>Stage strip'+(st.length?' · '+open.length+' outstanding':'')+'</span><span>from BPH Production tab</span></div>';
  if(!st.length) return head+'<div class="gl-strip"><span class="gl-sub2">No stages recorded.</span></div>';
  const list=all?st:open;
  return head+'<div class="gl-strip">'+(list.length?list.map(stageChip).join(''):'<span class="gl-sub2">Nothing outstanding.</span>')+'</div>'
    +(n?'<div class="gl-more"><a href="#" onclick="glanceToggleDone(\''+E(t.id)+'\');return false">'+(all?'Hide ':'Show ')+n+' done / not required</a></div>':'');
}
function printJobsHtml(t){
  if(typeof pjOf!=='function') return '';
  const j=pjOf(t), out=[];
  ['uk','us','ebook'].forEach(terr=>{
    const r=j[terr]; if(!r||r.skip) return;
    const has=terr==='ebook'?(typeof pjHasEbook==='function'&&pjHasEbook(t))||r.next||r.by:(r.next||r.po.no||r.po.d||pjDone(r.est)||pjDone(r.proof)||pjDone(r.deliv));
    if(!has) return;
    const stt=pjState(t,terr), pl=(typeof pjPlanFor==='function')?pjPlanFor(t,terr):null;
    const po=terr==='ebook'?null:pjPoFor(t,terr);
    const bits=[]; if(terr!=='ebook'&&po&&!po.pending&&po.no) bits.push(E(po.no)+(po.qty?' x '+E(String(po.qty)):''));
    if(pl) bits.push(terr==='ebook'?'files by '+E(pjDm(pl.poBy)):'order by '+E(pjDm(pl.poBy))+' · stock by '+E(pjDm(pl.wh)));
    const c={g:'ok',a:'warn',r:'bad',n:'none'}[stt];
    out.push(row(PJ_LABEL[terr]+' · '+(terr==='ebook'?(r.by||'eBook'):(r.printer||'—')), (r.next?E(r.next):'<span class="gl-sub2">No note</span>')+(bits.length?'<br><span class="gl-sub2">'+bits.join(' · ')+'</span>':''), pill(c,pjStateLabel(t,terr,stt))));
  });
  // r128: what was last sent to each printer (Print Checks > Final Files log), under any To the Printer lines
  const sends=(typeof window.ffSends==='function')?window.ffSends(t.id):[];
  sends.forEach(p=>out.push(row('Sent · '+p.name,'<b>'+E(p.date)+'</b> · '+E(p.po)+(p.file?'<br><span class="gl-sub2">'+E(p.file)+'</span>':''),pill('ok','sent'))));
  return out.length?out.join(''):row('Print jobs','<span class="gl-sub2">Nothing recorded yet on To the Printer.</span>',pill('none','none'));
}
function dueBand(t){
  const sd=(t.dates||{}).streetDate; if(!sd||typeof computeDayInfo!=='function') return '';
  try{ return computeDayInfo(t).label||''; }catch(e){ return ''; }
}

// ── files block: reuses the Final Files feed, never re-scans ──
function extraRow(label,x,notTracked){
  if(!x) return row(label,'<span class="gl-sub2">'+E(notTracked)+'</span>',pill('none','not tracked yet'));
  const dnu=(x.do_not_use||[]).filter(Boolean);
  const many=x.candidates||[];
  const list=many.length?'<details><summary class="gl-sub2">'+many.length+' candidates, newest first</summary>'+many.map(c=>'<div class="gl-sub2">'+E(c.name)+' · '+E(dmy(c.mtime))+'</div>').join('')+'</details>':'';
  return row(label,'<b>'+E(x.name||'')+'</b>'+(x.version?' · '+E(x.version):'')+(x.mtime?' · '+E(dmy(x.mtime)):'')+(dnu.length?'<br><b>DO NOT USE:</b> '+dnu.map(E).join(', '):'')+list,
    dnu.length||x.check?pill('warn','check'):pill('ok',x.version?String(x.version):'found'));
}
function filesHtml(t,fx){
  if(!fx||!fx.data) return row('Files','<span class="gl-sub2">'+E((fx&&fx.err)||'Loading…')+' Open Print Checks below for the same data when the PC helper is running.</span>',pill('none','not available'));
  const f=window.ffFolderFor(t.id);
  if(!f) return row('Print PDF','<span class="gl-sub2">No print PDF found for this title by the scanner (it looks for a Book_ folder with a print folder).</span>',pill('none','none found'))
    +extraRow('Cover',null,'Scanner does not track cover files yet.')+extraRow('Review copy',null,'Scanner does not track review copies yet.')+extraRow('Sales kit',null,'Scanner does not track sales kits yet.');
  const c=f.candidate||{}, ck=f.checks||{}, newer=(f.newer_pdfs||[])[0], ex=f.extras||{};
  const ran=x=>x&&x.on_candidate, pc=ck.print_pdf, ty=ck.typo;
  const bits=[]; if(!ran(pc)) bits.push('print check '+(pc?'ran on an older file':'not run')); else bits.push('print check '+pc.result);
  if(!ran(ty)) bits.push('typo check '+(ty?'ran on an older file':'not run')); else bits.push('typo check '+ty.result);
  const failed=[pc,ty].some(x=>ran(x)&&x.result==='FAIL'), unchecked=!ran(pc)||!ran(ty);
  const pdfPill=newer?pill('bad','newer file exists'):failed?pill('bad','failed'):unchecked?pill('bad','unchecked'):pill('ok','checked');
  let h=row('Print PDF','<b>'+E(c.name||'')+'</b> · '+E(dmy(c.mtime))+(c.pages?' · '+E(c.pages)+' pp':'')+'<br><span class="gl-sub2">'+(newer?'<b>Newer PDF in the folder: '+E(newer.name)+' ('+E(dmy(newer.mtime_iso))+').</b> ':'')+E(bits.join(' · '))+' · '+jump(t.id,'printChecks','details in Print Checks')+'</span>',pdfPill);
  const m=f.master, newerSrc=((f.sources||{}).newer_than_pdf||[])[0];
  h+=m?row('Layout master','<b>'+E(m.name)+'</b> · '+E(dmy(m.mtime))+(newerSrc?'<br><span class="gl-sub2">A newer source exists: '+E(newerSrc.name)+' ('+E(dmy(newerSrc.mtime_iso))+')</span>':''),newerSrc?pill('warn','newer exists'):pill('ok','current'))
        :row('Layout master','<span class="gl-sub2">No layout master found by the scanner.</span>',pill('none','none found'));
  h+=extraRow('Cover',ex.cover,'Scanner does not track cover files yet.')+extraRow('Review copy',ex.review_copy,'Scanner does not track review copies yet.')+extraRow('Sales kit',ex.sales_kit,'Scanner does not track sales kits yet.');
  return h;
}
function queriesHtml(t){
  const mine=(gl.q||[]).filter(r=>r.title_id===t.id&&(r.status==='open'||r.status==='answered'));
  const qn=((t.quickNotes||[])).filter(n=>n&&!n.archived&&(typeof qnCanSee!=='function'||qnCanSee(n,(typeof getUserIdentity==='function'?getUserIdentity():null))));
  const open=mine.filter(r=>r.status==='open').length;
  let h='<div class="gl-sh"><span>Queries · '+open+' open'+(qn.length?' · '+qn.length+' Quick Note'+(qn.length===1?'':'s'):'')+'</span><span>read-only · answer in Today (Team)</span></div>';
  if(gl.qErr) h+='<div class="gl-note">'+E(gl.qErr)+'</div>';
  if(!mine.length&&!qn.length&&!gl.qErr) h+='<div class="gl-q"><span class="w"></span><div class="gl-sub2">No open queries for this title.</div></div>';
  mine.forEach(r=>{
    const open=r.status==='open';
    h+='<div class="gl-q"><span class="w">'+E(r.from||'')+'<br>'+E(dm(r.asked))+'</span><div>'+E(r.question||'')+(open?'<div class="gl-wait">Asked of '+E(r.to||'David')+' · due '+E(/^\d{4}-/.test(r.due||'')?dm(r.due):(r.due||'—'))+' · answer it in Today (Team)</div>':'<div class="gl-ans">Answered: '+E(r.answer||'')+(r.answered_at?' ('+E(dmy(r.answered_at))+')':'')+'</div>')+'</div></div>';
  });
  qn.forEach(n=>{ h+='<div class="gl-q"><span class="w">'+E(n.author||'Note')+'<br>'+E(dm(String(n.ts||'').slice(0,10)))+'</span><div>'+E(n.text||'')+' <i class="gl-sub2">(Quick Note, shown here so it is not lost; open Quick Notes to act on it)</i></div></div>'; });
  return h;
}

function render(tid){
  const box=document.getElementById('gl-'+tid), t=(typeof getTitle==='function')?getTitle(tid):null; if(!box||!t) return;
  const fx=(typeof window.ffFeedState==='function')?window.ffFeedState():null;
  const c=t.commercial||{}, d=t.dates||{}, pd=(typeof effPrintDate==='function')?effPrintDate(t):'';
  const contract=((t.pipeline||{}).stages||[]).find(s=>/contract/i.test(s.name));
  const f=(fx&&fx.data&&window.ffFolderFor)?window.ffFolderFor(tid):null;
  const rev=f&&f.candidate&&f.candidate.revision_code?f.candidate.revision_code:'';
  const fact=(k,v)=>'<div><b>'+k+'</b>'+(v?E(v):'<span class="gl-sub2">—</span>')+'</div>';
  const band=dueBand(t);
  const fresh=(fx&&fx.data&&fx.data.generated_at)?'Files: scanner output changed '+dmy(fx.data.generated_at):'Files: scanner data not loaded';
  const cover=t.coverThumbnailFile?'<img src="'+E(t.coverThumbnailFile)+'" alt="'+E(t.title)+' cover" onerror="this.parentNode.textContent=\'No cover image\'">':'No cover image yet';
  let h='<div class="gl-panel" id="glp-'+E(tid)+'"><div class="gl-head"><h3>'+E(t.title||'Untitled')+' · At a glance</h3><span class="gl-fresh">Read '+NOW()+' · '+E(fresh)+'<button type="button" class="gl-btn" onclick="glanceRefresh(\''+E(tid)+'\')">Refresh</button></span></div>';
  h+='<div class="gl-top"><div class="gl-cover">'+cover+'</div><div><h2>'+E(t.title||'Untitled')+'</h2><div class="gl-sub">'+E([t.subtitle,t.authors,(typeof imprintName==='function'?imprintName(t.imprint):t.imprint)].filter(Boolean).join(' · '))+'</div><div class="gl-facts">'
    +fact('Status',t.status)+fact('Street date',d.streetDate?dmy(d.streetDate):'')+fact('Soft date',d.softDate?dmy(d.softDate):'')
    +fact('Print date',pd?dmy(pd):'')+fact('Countdown',band)+fact('Price',priceLine(t))
    +fact('Pages · trim',[c.pages?c.pages+' pp':'',trimShort(c.trimSize)].filter(Boolean).join(' · '))+fact('ISBN (PBK)',c.isbnPbk)+fact('Contract',contract?contract.status:'')
    +fact('Liaison',t.authorLiaison)+fact('Revision code',rev||'not read yet')+fact('Block',d.releaseBlock)
    +'</div></div></div>';
  h+=stageHtml(t);
  h+='<div class="gl-sh"><span>Print jobs</span><span>from To the Printer + Print Checks</span></div>'+printJobsHtml(t);
  h+='<div class="gl-sh"><span>Most up-to-date files</span><span>from the Final Files scanner</span></div>'+filesHtml(t,fx);
  const fe=(t.futureEdition||{}), fei=String(fe.infoAndChanges||'').replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim();
  h+='<div class="gl-sh"><span>Future edition</span><span>BPH Future edition notes</span></div>'
    +row('Notes',fei?E(fei.length>420?fei.slice(0,420)+' …':fei)+(fei.length>420?' '+jump(tid,'futureEdition','read all'):''):'<span class="gl-sub2">Nothing recorded yet (field is empty).</span>',fei?pill('ok','recorded'):pill('none','empty'))
    +row('Print-ready files','Status: '+E(fe.printReadyFilesStatus||'Not Ready'),'');
  h+=queriesHtml(t);
  h+='<div class="gl-note">Read-only view of data BPH already holds. Nothing here saves. Change things in the sections below.</div></div>';
  box.innerHTML=h;
}

// ── public ──
window.glanceSectionHtml=t=>'<div class="gl" id="gl-'+E(t.id)+'"></div>';
window.glanceOpen=async function(tid){
  render(tid); // immediate: everything from the title itself
  const jobs=[]; if(typeof window.ffFetchFeed==='function') jobs.push(window.ffFetchFeed()); jobs.push(loadQueries()); if(typeof window.ffLoadLog==='function') jobs.push(window.ffLoadLog());
  await Promise.allSettled(jobs); render(tid);
};
window.glanceRefresh=async function(tid){ gl.q=null; const jobs=[loadQueries(true)]; if(typeof window.ffLoadLog==='function') jobs.push(window.ffLoadLog(true)); if(typeof window.ffFetchFeed==='function') jobs.push(window.ffFetchFeed(true)); await Promise.allSettled(jobs); render(tid); };
window.glanceToggleDone=function(tid){ if(!stShowDone.delete(tid)) stShowDone.add(tid); render(tid); };
window.jumpToGlance=function(tid){
  const el=document.getElementById('glp-'+tid)||document.getElementById('gl-'+tid);
  if(el) el.scrollIntoView({behavior:'smooth',block:'start'});
  if(typeof setActiveSideNavItem==='function') setActiveSideNavItem('glance');
};
})();
