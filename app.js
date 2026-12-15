/*
 * app.js — Book Production Hub
 * Mia Chen — Frontend Developer / UI Engineer — 2026-07-10
 *
 * Ports the existing Headpress Hub UI (headpress.html, 2026-06-29) to the
 * new Google Sheets backend Marcus Webb provisioned (see
 * MARCUS_BookProductionHubInfra_2026-07-10.md). Same card grid / detail /
 * accordion / pipeline-strip / ISBN-manager UX; the data source underneath
 * is swapped from a local headpress-data.json file to the "Book Production
 * Titles" Google Sheet, read/written client-side via the Sheets REST API
 * using the access token BookHubAuth.getAccessToken() provides. No new
 * auth plumbing here — google-auth.js already does that.
 *
 * Column mapping is exact against the live Sheet's actual header row (read
 * directly from the Sheet on 2026-07-10, not guessed from the brief) — see
 * TITLE_COLS / ISBN_COLS below and the field-mapping notes in the build
 * report for every place the new schema doesn't map 1:1 onto the old
 * headpress-data.json shape.
 */
'use strict';

// ─── CONSTANTS ───
const APP_VER = '1.0.0';
const CFG = window.BOOK_HUB_CONFIG || {};
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets/';

// Exact column order of the "Titles" tab, row 1, as read from the live
// Sheet on 2026-07-10 (40 columns, A:AN). Keep this in lockstep with the
// Sheet — if Marcus/Fred ever add or reorder columns, this array (and the
// row<->object mapping functions below) need updating to match.
// 2026-07-26 (Mia Chen, UI revision pass): added 'blockId' (col 41/AO —
// existed live in the Sheet already for the Blocks-tab feature, but was
// never actually mapped here, so the app has silently never read/written it
// until now — needed for the new release-Block filter, item 4) and
// 'quickNotes_json' (col 42/AP — brand new column, added to the live Sheet
// this session for the new Quick Note capture feature, item 32). Read/write
// ranges below (sheetsGet/sheetsPut calls) were widened from AN to AP to
// match — the old AN-capped range silently truncated blockId even when it
// existed, which is part of why the Blocks filter was never buildable
// before now.
const TITLE_COLS = [
  'title_id','title','subtitle','author','authorLiaison','imprint','status',
  'planningSheet','releaseBlock','streetDate','softDate','printDate','printDateAutoCalc',
  'contract','isbn_pbk','isbn_hbk','isbn_ebk','isbn_pbk_backup','isbn_ebk_backup',
  'trim','pages','categoryUK','categoryUSA','nielsenNotified','keywords',
  'imagesFolderLink','workingFolderLink','coverThumbnailFile',
  'poTrackerIsbnKey','poTrackerTitleOverride','bookBiblePresent','lastUpdated',
  'price_json','production_json','publicity_json','editorial_json','authorInfo_json',
  'productionNotes_json','printerContacts_json','filesLinks_json',
  'blockId','quickNotes_json',
  // Round 10, items 1/2 — new column, appended at the end (same pattern
  // previous rounds used for imagesFolderLink etc.) so existing row
  // positions/columns are untouched. TRUE/FALSE string, see
  // applyStatusAutoRules() below for what it means.
  'statusAuto',
  // Round 57 (2026-09-10) — promoCalendar_json (col 44/AR), added to the
  // live Sheet by Marcus for the Promo Calendar tab's Sent-checkbox/Notes
  // state, verified clean (one bad row fixed to '{}' and re-read to
  // confirm) before this was wired up. Same one-JSON-blob-per-title
  // pattern as quickNotes_json: {"<emailIndex>":{"sent":bool,"notes":str}}.
  // Empty-value convention matches quickNotes_json's own ('[]' for that
  // array shape) — '{}' for this object shape, never blank.
  'promoCalendar_json'
];
const TITLE_RANGE_LAST_COL = 'AR'; // keep in lockstep with TITLE_COLS.length (44)
// Round 91 (2026-10-28) — To the Printer data lives in its own column, AZ
// (header printJobs_json), read and written as a SEPARATE range so the main
// A:AR row write never touches it, and older open tabs can never wipe it.
// AS:AY are skipped on purpose: a few rows hold stray TRUE cells there of
// unknown origin, left exactly as they are.
const PJ_COL = 'AZ', PJ_COL_INDEX = 51;
const ISBN_COLS = ['isbn','format','assignedToTitleId','assignedToTitleName','nielsenNotified','legacyArchived'];

// Pipeline stages, grouped for the reworked chained/boxed layout (items
// 25/26). Grouping + labels read directly from the row-blocking pattern in
// David's original "Book Planning 2025" Google Sheet (Team Inbox/_Bin,
// per-year tabs) — light/dark grey banding groups: Setup, Production,
// Payment, Marketing Detail, Contacts, Formats, Extras. That sheet has no
// exact "Overview" stage-group (dates/status live in their own Dates box
// here, not Pipeline), so the stage groups below start from its "Contract"
// row onward. No gap within a group (reads as one connected chain); a
// visible gap between groups, matching the blank spacer rows in that sheet.
// Round 59 (2026-09-14) — new "Printer" group (David-approved mockup, see
// _mockups/printer_pipeline_group_mockup_2026-09-14.html), inserted between
// Production and Payment. Two of its five stages are relocated, not new:
// "Cover Templates" (was in Production) and "Estimates" (was "Print
// Estimate" in Formats, renamed — the simple pipeline-stage box only, NOT
// the PO Tracker's separate Sheet-linked "Print Estimates" section, which is
// untouched). Three are brand-new generic stages: "Barcode/ISBN Check",
// "Upload To Printer", "Our Proof Approval". See STAGE_NAME_ALIASES below
// for how the "Print Estimate"->"Estimates" rename preserves every existing
// title's already-saved data for that stage.
const PIPELINE_GROUPS = [
  { label:'Setup', stages:['Contract','Publicity Statement'] },
  { label:'Production', stages:['Cover','Manuscript','PerfectIt','Images','Proofing','Layout','Index'] },
  { label:'Printer', stages:['Estimates','Cover Templates','Barcode/ISBN Check','Upload To Printer','Our Proof Approval'] },
  { label:'Payment', stages:['Author Payment','Author Copies'] },
  { label:'Marketing Detail', stages:['Info Turnaround','Info SCB','Product Page','Promo Film'] },
  { label:'Formats', stages:['eBook','Audiobook'] },
  { label:'Extras', stages:['Amazon A+','PLS.ORG','Newsletter'] }
];
const PIPELINE_STAGES = PIPELINE_GROUPS.reduce((a,g)=>a.concat(g.stages),[]);
// Round 59 (2026-09-14) — read-side, additive-only migration for the
// "Print Estimate" -> "Estimates" stage rename. Each title's saved stage
// data (production_json) is matched by STAGE NAME (see the stages-loading
// map below), not by group — so a bare rename would silently orphan every
// existing title's already-recorded status/date/notes for that stage. This
// map is checked as a fallback ONLY when no raw entry is found under the
// current name, so nothing already under the new name can ever be
// shadowed. Nothing is deleted or overwritten here — purely read-path
// backward compatibility, zero risk of data loss, and no direct write
// against the live Sheet was needed or made to migrate this. The very next
// time a title is saved through the app's normal save flow, production_json
// is regenerated from PIPELINE_STAGES (see production_json build below),
// which now writes 'Estimates' — so the Sheet naturally self-heals to the
// new name over time as titles get touched, same as any other field.
const STAGE_NAME_ALIASES = { 'Estimates': ['Print Estimate'] };
const PROD_CHECKLIST = [
  'Make copy of file before starting to edit','Change font to TNR or Arial',
  'Check headings (Navigation) with contents list','Remove empty spaces',
  'Run PerfectIt','MSWord AutoFormat',
  "Check direction of quote marks (‘40s etc)",'Em dashes','En dashes',
  'Make sure language is US or UK spelling','Spelling',
  'Tracking changes — turn off','Styles — check styles (Normal, etc)',
  'Affinity: Create character style for italics > find and replace',
  'Affinity: Create character style for bold > find and replace',
  'Apply paragraph styles after the above'];
// Round 61 (2026-09-24, David-approved mockup) — the 3 printers David
// actually uses regularly (LSI POD / Biddles UK / IBI USA) are now
// "featured": pinned as their own cards above the plain contact-row list,
// each carrying a priceRequested date + a per-contact notes box. Contact
// object shape grew from {name,email} to {name,email,priceRequested,notes,
// featured} — old saved contacts on existing titles load fine with the
// new fields simply blank (see ensureFeaturedContacts() below, which also
// back-fills the 3 featured cards onto any title that doesn't already
// carry them, so this isn't a "new titles only" migration).
const LSI_STANDING_NOTE = 'Please note: Our logo on the bottom of the spine intentionally bleeds off the edges.\nBranding at top left of front cover is ok as is in the caution area for text.';
const PRINTER_DEF = [
  {name:'LSI POD', email:'', priceRequested:'', notes:LSI_STANDING_NOTE, featured:true},
  {name:'Biddles UK', email:'estimating@biddles.co.uk', priceRequested:'', notes:'', featured:true},
  {name:'IBI USA — Cecilia Rodas', email:'c.rodas@booksintl.com', priceRequested:'', notes:'', featured:true},
  {name:'Lakeside US', email:'nicholas.barrett@lakesidebook.com', priceRequested:'', notes:'', featured:false},
  {name:'Sheridan US', email:'jameson.gibson@sheridan.com', priceRequested:'', notes:'', featured:false},
  {name:'Frank Gaynor US', email:'fwgaynor@bookprinterswest.com', priceRequested:'', notes:'', featured:false}];
// Matches an existing contact to one of the 3 featured printers by name
// (case-insensitive substring) rather than an id, since these contacts
// have always been plain name/email rows with no stable id of their own —
// this is also why the Printer field on a featured card is rendered
// readonly (see renderPrint()): renaming it would break the match on next
// load.
const PRINTER_FEATURED_DEFS = [
  {match:/lsi/i, name:'LSI POD', email:'', notes:LSI_STANDING_NOTE},
  {match:/biddles/i, name:'Biddles UK', email:'estimating@biddles.co.uk', notes:''},
  {match:/\bibi\b/i, name:'IBI USA — Cecilia Rodas', email:'c.rodas@booksintl.com', notes:''}];
function ensureFeaturedContacts(contacts){
  contacts = (contacts||[]).map(c=>Object.assign({priceRequested:'',notes:'',featured:false},c));
  PRINTER_FEATURED_DEFS.forEach(def=>{
    const existing = contacts.find(c=>def.match.test(c.name||''));
    if(existing){
      existing.featured = true;
      if(!existing.notes && def.notes) existing.notes = def.notes;
    } else {
      contacts.unshift({name:def.name, email:def.email, priceRequested:'', notes:def.notes, featured:true});
    }
  });
  // Featured trio always renders in this fixed LSI/Biddles/IBI order at
  // the top, regardless of where they sit in the saved array.
  const featured = PRINTER_FEATURED_DEFS.map(def=>contacts.find(c=>def.match.test(c.name||''))).filter(Boolean);
  const rest = contacts.filter(c=>featured.indexOf(c)===-1);
  return featured.concat(rest);
}

// ─── STATE ───
// `blocks` added Round 4 — the live "Blocks" tab (sheetId 1400180106, same
// "Book Production Titles" Sheet), loaded once alongside titles/isbns (see
// loadAllData()/loadDevSampleData()) and read synchronously off this cache
// from here on, same pattern as `isbns`.
let data = { titles: [], isbns: [], blocks: [], codes: [] };
// Round 61 (2026-09-24) — which titles have their Printer Contacts "More
// Contacts" disclosure expanded, this browser session only. See
// toggleMoreContacts()/renderPrint().
const moreContactsOpenIds = new Set();
// 2026-08-11: saveTimer (singular) removed — see saveTimers map + the
// debouncedSave()/flushPendingSave() comment block further down for why a
// single shared timer was the root cause of a real data-loss bug.
let view = 'titles', selectedId = null, syncStatus = 'none';
// Round 25 (2026-08-20, David request) — Progress Report popout window.
// isPopoutReport is true only in the SEPARATE browser window opened by
// openReportPopout() below (this same page, loaded again with
// ?popout=report on the URL) — never in the main Hub window. Read once at
// script-load time since the query string never changes over a page's
// lifetime. See init() (forces view='report' + adds the popout-mode body
// class that hides header/footer/nav chrome via CSS) and
// openReportPopout()/refreshPopoutReport() further down for the rest of
// this feature.
const isPopoutReport = new URLSearchParams(location.search).get('popout') === 'report';
// Round 14 (2026-08-12), item 2 — 'sort' added to the existing filters
// object (same session-only, in-memory pattern as every other filter key
// here — no persistence needed, this is a display-order control, not data).
// Default 'alpha': the All Titles view previously had no explicit sort at
// all, just data.titles' raw array order (== Sheet row order == creation
// order ascending, oldest-first, since confirmAddTitle() pushes new titles
// onto the end — see addTitle's _row comment). Alphabetical is the more
// useful default for a working list of this size, but 'recent' (below) gets
// David back to something close to the old implicit order if he wants it,
// just newest-first instead of oldest-first.
// Round 44 — filters.printTiming removed (merged into filters.status, now
// holding a unifiedStateKey() value, see renderTitles()/onFilterStatus()).
let accordionOpen = {}, filters = { status:'', imprint:'', search:'', block:'', sort:'alpha' }, isbnFilter = 'all';
// Round 52 (2026-09-09, David request) — ISBN Manager sort state. No
// existing table in this app has a click-header sort control to match (the
// Dashboard's sort is a <select>, see onFilterSort() — not applicable to a
// plain data table like this one), so this is a fresh, standard
// click-column-header-to-toggle-ascending/descending pattern, consistent
// with the small-caps/muted styling the rest of this table already uses.
// col: null (unsorted/Sheet row order) | 'isbn' | 'title'; dir: 'asc'|'desc'.
let isbnSort = { col:null, dir:'asc' };
let isbnLocked = {}; // titleId -> {isbnPbk:bool, isbnHbk:bool, isbnEbk:bool} — true = locked (default). Item 18 lock mechanism, session-only by design (see build report).
// Round 22, item 1 — same lock mechanism, applied to Cover & Folder Links'
// three fields (coverThumbnailFile, imagesFolderLink, workingFolderLink).
// Session-only, same as isbnLocked above, but with a different DEFAULT: a
// field only starts locked once it actually holds a value (see
// linkLockRow()) — an empty field on a brand-new title has nothing to
// protect yet and needs to stay freely typeable without an extra unlock
// click first.
let linksLocked = {}; // titleId -> {coverThumbnailFile:bool, imagesFolderLink:bool, workingFolderLink:bool}
let qnOpen = false;
// Item 6 (Round 3) — Active/Archived toggle state for the Quick Notes list
// view. Session-only (not persisted) — always opens back on Active, same
// pattern as isbnFilter above.
let qnListMode = 'active';
// Round 53 (2026-09-10) — currently-selected Release Block on the Promo
// Calendar tab. null until first render, at which point renderPromoCalendar()
// defaults it via promoDefaultBlockId() (see there).
let promoBlockId = null;
let assignCtx = null;
let devMode = false; // true when previewing with sample data, no network writes
// Round 47 (2026-09-07) — poLogRowsCache (lazy-loaded 'PO Log' tab rows) is
// gone: the embedded "Matching Print Estimates" table it fed was removed
// entirely per David's approved mockup (see renderPoTracker/
// loadPrintEstimatesFor below) in favour of a plain deep-link out to that
// title's own tab in the workbook. poTabGidCache (already declared here,
// previously unused) is now put to use as that lookup's session cache — see
// findEstimatesTabGid().
let poTabGidCache = null; // spreadsheetId -> [{sheetId,title}, ...] full tab list, lazy-loaded
// 2026-08-11 (Marcus Webb) — titleIds with an edit that hasn't been
// confirmed saved to the Sheet yet (scheduled in debouncedSave(), cleared
// only on a successful saveTitle()). Two jobs: (1) drives the automatic
// retry-all the moment a reconnect succeeds after an auth failure, so
// nothing typed during an expired-token window has to be re-typed; (2)
// gates the beforeunload warning so a reload/close can't silently discard
// unsaved edits without at least one confirmation prompt.
let pendingSaveTitleIds = new Set();
// Round 32 (2026-08-26, David request) — in-app Calendar. calYear/calMonth
// are the currently-displayed month (session-only, always opens on the real
// current month — see calToday()/init() below, no persistence needed).
let calYear = new Date().getFullYear(), calMonth = new Date().getMonth();
let calYearPrintStyleEl = null; // temp <style> injected only while printing the Year Overview — see printCalendarYear()

// ─── HELPERS (unchanged from headpress.html) ───
function esc(s){ if(s==null) return ''; return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
// JSON-encode a string for safe use as the RHS of a JS assignment inside an
// HTML attribute (e.g. onerror="this.x=THIS"). JSON.stringify handles JS
// string-literal escaping (quotes, backslashes); we additionally
// HTML-entity-escape the resulting double quotes so they can't prematurely
// close the surrounding double-quoted HTML attribute — the browser decodes
// &quot; back to " before the JS ever runs, so the string comes through
// intact. Safe here because coverPhHtml() only emits esc()-escaped text.
function escAttrJson(s){ return JSON.stringify(s).replace(/"/g,'&quot;'); }
// Placeholder cover — same as the original app, plus a small folder
// indicator if an images folder link exists. Used both as the default (no
// coverThumbnailFile URL set) and as the onerror fallback if a set URL
// fails to load (expired/renamed file, host down, etc.) — see renderCard().
// 2026-07-26: imprint is no longer shown as text anywhere on the card (item
// 6 — colour-code instead, see .book-card[data-imprint] in index.html) —
// dropped the old .cover-ph-imprint text line from the placeholder.
function coverPhHtml(t){
  return `<div class="cover-ph"><div class="cover-ph-h">B</div><div class="cover-ph-title">${esc(t.title)}</div>${t.imagesFolderLink?'<div class="cover-ph-folder">&#128193; images linked</div>':''}</div>`;
}
function uid(){ return Date.now().toString(36)+Math.random().toString(36).slice(2); }
function getTitle(id){ return data.titles.find(t=>t.id===id)||null; }
function daysUntil(ds){ if(!ds) return null; const d=new Date(ds); if(isNaN(d)) return null; d.setHours(0,0,0,0); const t=new Date(); t.setHours(0,0,0,0); return Math.round((d-t)/86400000); }
function formatDate(ds){ if(!ds) return ''; const d=new Date(ds); if(isNaN(d)) return ds; return d.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}); }
// Round 17 (2026-08-13, David request) — long-form date display for the
// Dates & Scheduling section (Soft/Street/Print Date): "5 November 2026"
// instead of the native date input's short numeric display (e.g.
// "05/11/2026"). Same {day:'numeric',month:'long',year:'numeric'} en-GB
// options already used for the "created" date in rtfFooterGroup()'s Word
// export footer — reused rather than inventing a second long-date
// convention. Display-only: underlying stored value/format (ISO
// yyyy-mm-dd, read/written via fc()/onStreetDateChange()) is untouched.
function formatDateLong(ds){ if(!ds) return ''; const d=new Date(ds); if(isNaN(d)) return ds; return d.toLocaleDateString('en-GB',{day:'numeric',month:'long',year:'numeric'}); }
// Keeps a Dates & Scheduling long-format overlay (see renderDates()) in
// sync with its paired native <input type="date">'s current value. Needed
// beyond the input's own onchange in two situations: (1) live-updating as
// the user types/picks, since onchange only fires on commit — wired via
// oninput; (2) the two places Print Date's value is set programmatically
// (onStreetDateChange()/onAutoPrint(), when auto-calculate is on), which
// don't fire input/change events on the element they assign to.
function syncDateDisplay(inputEl){
  if(!inputEl) return;
  const overlay=inputEl.parentElement && inputEl.parentElement.querySelector('.date-long-overlay');
  if(!overlay) return;
  const val=inputEl.value;
  overlay.textContent = val ? formatDateLong(val) : '';
  overlay.classList.toggle('is-empty', !val);
}
// 2026-11-05 (David YES): To the Printer is the single source for the print
// date. Auto print date = the earliest order-by (PO by) date across the UK / US
// print lines that are not skipped; falls back to street minus 60 only when no
// street date or both lines are skipped. A manually typed Print Date (auto
// off) is still honoured as typed. Feeds Progress Report's Print Deadline, the
// title-page Print line, the Print Status pill, sort, calendar and attention.
function effPrintDate(t){
  const d=t.dates||{};
  if(!d.autoPrintDate) return d.printDate;
  let best='';
  try{
    ['uk','us'].forEach(k=>{
      const j=pjOf(t)[k]; if(j.skip) return;
      const pl=pjPlanFor(t,k); if(!pl||!pl.poBy) return;
      const iso=pjIso(pl.poBy); if(!best||iso<best) best=iso;
    });
  }catch(e){ best=''; }
  return best||calcAutoPrint(d.streetDate);
}
function calcAutoPrint(sd){ if(!sd) return ''; const d=new Date(sd); if(isNaN(d)) return ''; d.setDate(d.getDate()-60); return d.toISOString().slice(0,10); }
// Round 37 (2026-08-28) — numeric sort key for the new Street/Print/Soft
// date sort options (renderTitles()). Missing/unparseable dates return
// Infinity so they always sort to the end regardless of ascending/blank
// mix, rather than being coerced to 0/epoch and reading as "earliest".
function dateSortKey(ds){ if(!ds) return Infinity; const d=new Date(ds); return isNaN(d) ? Infinity : d.getTime(); }
// Item 7 (Round 2) — default "Not Started" colour changed from the old
// neutral grey to white per the brief (dots are now squares too, see
// index.html .detail-p-dot — a border was added there since a plain white
// square needs one to stay visible against the box's own background).
// Round 6, item 6 — reverted back to grey (#9AA5B1, the --neutral-dot token)
// so these summary dots match the actual Production Pipeline box's own
// "Not Started" stage colour (.stage-not-started, index.html) — David's ask
// was specifically for the two to be consistent with each other.
// Round 12, item 2d — 'Not Required' added; treated identically to
// 'Complete' (same sage dot colour), per the "both mean nothing outstanding"
// equivalence in the brief.
function dotColor(status){ if(status==='Complete'||status==='Not Required') return 'var(--sage)'; if(status==='In Progress') return 'var(--amber)'; return '#9AA5B1'; }
// 2026-07-26 bug fix (item 15): live Sheet data uses the literal string
// "Completed" for status (confirmed live — 5 titles), not "Complete" as the
// Add-Title dropdown writes — a pre-existing mismatch that meant already-
// finished titles fell through every status===Complete check (badge, dot
// colour, day-count) straight to the "not scheduled" default. Also
// confirmed live: 3 of those titles have the *literal string* "Completed"
// sitting in the printDate field itself (real data, not a hypothetical) —
// `new Date("Completed")` is an Invalid Date, so daysUntil() returned NaN,
// which is the exact "NaN days to print" bug reported. isPublished() below
// is the single source of truth used everywhere a status check happens now,
// so both the string-mismatch and the NaN-fallthrough are fixed at the root
// rather than patched at each call site.
// Round 27 (2026-08-21) — David's ask: Complete/Completed/Released were
// three literal strings meaning exactly the same "done" thing (this
// function already treated them as equivalent, see the item-15 history
// above), so the dropdown is consolidated down to one label. 'Complete' was
// picked over 'Completed'/'Released' for consistency with the per-stage
// status vocabulary (PIPELINE_STAGE_STATUSES below already uses 'Complete').
// normalizeStatus() (right below STATUS_VALUES) remaps any legacy literal
// still sitting in the Sheet the moment a row loads, so this check never
// needs to look for the old strings again — see that function for the
// self-healing migration.
function isPublished(t){ return t.status==='Complete'; }
// Round 52 (2026-09-09, David request) — display-only "counts as In Print"
// check, separate from isPublished() above. Deliberately NOT folded into
// isPublished() itself, because isPublished() is also the exclusion filter
// reportRows() uses to drop a title from the Progress Report table entirely
// (Round 24 comment) — the Round 50 fix specifically chose to keep a
// manually-overridden title (e.g. Print Status: "In Print") VISIBLE there
// with its override label, not vanish it, and legacyStatus for the 'In
// Print' override is deliberately kept as 'In Progress' rather than
// 'Complete' for exactly that reason (see the PRINT_STATUS_OVERRIDES /
// Round 45 comment block above computeDayInfo() — this exact ambiguity was
// flagged there as needing David's confirmation "if that distinction
// matters in practice"). Today's report confirms it does, but only for
// this one place: renderCard()'s progress-bar footer. Investigation: the
// SAME card already shows "In Print" correctly on its deadline pill
// (computeDayInfo() checks the override first), but the progress-bar
// footer below it was still reading raw isPublished(t) (t.status==
// 'Complete') and showing a stage-count fraction instead — two parts of
// one card visibly disagreeing, confirmed on "Last Orgy By the Cemetery"
// (David screenshot). This helper is exactly isPublished(t) plus the one
// override value ('In Print') David's actual usage shows he means as
// "done, no more schedule tracking needed" — 'Out of Print' doesn't need
// adding here since its legacyStatus already maps to 'Complete'.
function isPublishedForDisplay(t){ return isPublished(t) || t.dates.printStatusOverride==='In Print'; }
// Round 27 — legacy-value remap, same self-healing pattern
// normalizePrintStatusOverride() (further down) already uses for its own
// old-literal-value cleanup: applied once, at load (rowToTitle), so any
// title still carrying the old 'Completed'/'Released' literal from before
// this round is silently corrected to the new canonical 'Complete' in
// memory — and the very next save (titleToRow always writes back whatever's
// currently in memory) rewrites the Sheet cell to match too, no separate
// one-off script/backfill needed.
function normalizeStatus(v){
  if(v==='Completed' || v==='Released') return 'Complete';
  return v;
}
// Round 9, item 1 — the values status can hold. Round 27 (2026-08-21):
// consolidated Complete/Completed/Released into a single 'Complete' value
// per David, and added 'On Hold/Cancelled' as a new distinct status (a
// title that's stalled/dead, not simply "not yet scheduled").
// Round 44 (2026-09-05) — STATUS_VALUES/statusEditSelect/onStatusChange
// below are now LEGACY-ONLY: t.status is still a real, live field (still
// what's written to the Sheet's `status` column, still what
// isPublished()/the Progress Report scheduling filter read), but nothing
// in the UI lets David set it directly here any more. It's now purely a
// derived mirror kept in sync by applyUnifiedStatus() (see
// PRINT_STATUS_OVERRIDES below) every time he picks a value on the ONE
// merged Status control in Dates & Scheduling. Left intact rather than
// deleted — same "don't delete, just stop calling it" precedent as
// statusEditSelect's own Round 43 comment further down.
const STATUS_VALUES=['Not Scheduled','In Progress','Complete','On Hold/Cancelled'];
// Single source of truth for the badge/edit-control colour class, factored
// out of renderDetail() so the same logic backs both the read-only card
// badge and the new editable one (statusEditSelect below) — previously
// this was inlined once, in renderDetail only.
function statusBadgeClass(status){
  return isPublished({status}) ? 'badge-complete' : ({'In Progress':'badge-inprogress','Not Scheduled':'badge-notscheduled','On Hold/Cancelled':'badge-onhold'}[status]||'badge-notscheduled');
}
function toBool(v){ return v===true || v==='TRUE' || v==='true' || v===1 || v==='1'; }
function fromBool(v){ return v ? 'TRUE' : 'FALSE'; }
function safeJson(str, fallback){ if(!str) return fallback; try{ const p=JSON.parse(str); return p==null?fallback:p; }catch(e){ return fallback; } }

// ─── STATUS AUTO-DERIVATION (Round 10, items 1/2) ───
// t.statusAuto:true means Status is still under this app's automatic
// control — either untouched at the 'Not Scheduled' default, or advanced by
// one of the two rules below (never by a deliberate pick from the
// statusEditSelect dropdown). onStatusChange() sets this to false the
// instant David picks ANY value himself, forever — from that point on
// neither rule below is allowed to touch Status again for this title, no
// matter what the pipeline stages or Street Date do afterwards.
//
// Build note on wording: the brief asks for the auto value "In Production",
// which isn't one of STATUS_VALUES above (only Not Scheduled/In Progress/
// Complete/On Hold/Cancelled exist as of Round 27 — matching the Add Title
// modal and real Sheet data). Read this as shorthand for the existing "actively
// being worked on" state rather than a brand-new 6th status value/Sheet
// schema change, and mapped it onto 'In Progress' — already styled
// (badge-inprogress), already what the dropdown offers for exactly this
// meaning. Flagged in the build report; happy to add a genuinely distinct
// value instead if that's not what was meant.
function applyStatusAutoRules(t){
  if(t.statusAuto===false) return false;
  let changed=false;
  // Item 2 — Street Date passed: title counts as Complete/Published, full
  // stop. Checked ahead of item 1 so an already-released title can never be
  // left sitting on a stale auto-'In Progress' value. Reuses daysUntil() —
  // the same date-comparison helper computeDayInfo() (and the Progress
  // Report further down, Round 24) already use for this exact "has this
  // date passed" question — rather than a new one-off date parser.
  if(!isPublished(t)){
    const d=daysUntil(t.dates.streetDate);
    if(d!==null && d<0){ t.status='Complete'; changed=true; }
  }
  // Item 1 — any Production Pipeline stage moves off its own 'Not Started'
  // default: advance the still-untouched 'Not Scheduled' default forward.
  // Only fires from the exact untouched default value, so it can never fire
  // twice, and never fights whatever item 2 (above) may just have set.
  if(!changed && t.status==='Not Scheduled' && t.pipeline.stages.some(s=>s.status!=='Not Started')){
    t.status='In Progress'; changed=true;
  }
  return changed;
}

// ─── SHARED GROWABLE LISTS (item 4, Round 3 — generalised to also cover
// Release Block, added same round after David's live follow-up) ───
// Both Author Liaison/PR Contact (item 4) and Release Block (David's
// follow-up) share the exact same underlying problem: a value that used to
// be either hardcoded in source (Author Liaison's David/Jen/Other <select>)
// or free-typed with no master list at all (PR Contact; Release Block —
// "e.g. 2027 Q1" typed fresh per title, risking inconsistent naming, which
// is exactly what David flagged), where what's actually wanted is one
// shared, growable list David can add to over time, reused everywhere that
// value is picked. One generic named-list helper (getLocalList/
// addToLocalList) plus growableListSelectHtml() (the shared <select>-with-
// "+ Add new…" renderer) underlie both features.
//
// UPDATE — Round 4: Contacts stays on localStorage; Release Block moved to
// the live Sheet. Round 3's design decision below (still accurate for
// Contacts) flagged the per-device tradeoff plainly and named the exact
// follow-up if it ever mattered: "have Marcus add real Sheet tabs, then swap
// the get*/add* wrappers to read/write via sheetsGet/sheetsAppend." That
// follow-up landed this round for Release Block specifically — Marcus's
// research (MARCUS_BookProductionHub_MultiUserAccess_2026-07-27.md) found
// the Sheet tab already existed (`Blocks`, sheetId 1400180106, built by Fred
// 2026-07-11) as the real managed, user-growable list — see the dedicated
// RELEASE BLOCKS section below getContacts/addContactName for the swap.
// Contacts (Author Liaison/PR Contact) are UNTOUCHED this round — David
// hasn't confirmed those need the same fix, so they stay exactly as round 3
// shipped them, per-device tradeoff and all.
//
// DESIGN DECISION (Round 3, still current for Contacts only) — why
// localStorage, not a new Sheet tab/column (see build report for the full
// tradeoff writeup): every other shared/growable list this app reads (ISBN
// pool, PO Tracker) lives in a Sheet tab a human (Marcus, or David via Sheet
// share) provisioned ahead of time — and this codebase has already been
// bitten twice by shipping code that assumes a column/tab exists before it
// actually does (see the blockId/quickNotes_json comment above TITLE_COLS:
// blockId sat unread in the live Sheet for weeks because the column-mapping
// code was never updated to match it). Adding a real Sheet tab for Contacts
// would need it created live in the actual spreadsheet first — outside
// what this build can verify/guarantee lands before this code ships.
// localStorage has no such dependency: fully self-contained in what's
// shipped here, works immediately, David grows the list himself via "+ Add
// new…" inline, no separate admin step. The real tradeoff, flagged plainly:
// this list is per-browser/per-device, not synced like the Sheet-backed
// title data itself — a contact name David adds on his desktop won't
// automatically show up on his laptop. If cross-device sync turns out to
// matter for Contacts too, the same follow-up applies: have Marcus add a
// real Sheet tab, then swap getContacts/addContactName to sheetsGet/
// sheetsAppend — contactSelectHtml()/onContactSelect() would need no
// changes either way, same as the Release Block swap below didn't need to
// touch growableListSelectHtml() or releaseBlockSelectHtml()'s callers.
function getLocalList(storageKey, seedFn){
  try{
    const raw = (typeof localStorage!=='undefined') ? localStorage.getItem(storageKey) : null;
    if(raw){ const arr = JSON.parse(raw); if(Array.isArray(arr) && arr.length) return arr; }
  }catch(e){}
  return seedFn ? seedFn() : [];
}
function saveLocalList(storageKey, list){
  try{ if(typeof localStorage!=='undefined') localStorage.setItem(storageKey, JSON.stringify(list)); }catch(e){}
}
function addToLocalList(storageKey, name, seedFn){
  name=(name||'').trim(); if(!name) return null;
  const list=getLocalList(storageKey, seedFn);
  if(!list.some(n=>n.toLowerCase()===name.toLowerCase())){ list.push(name); saveLocalList(storageKey, list); }
  return name;
}
// Generic renderer: a <select> populated from `list`, plus a trailing
// "+ Add new…" option, used for both contacts and release blocks. If the
// field's current saved value isn't already in the list (legacy free-text
// data, or the old hardcoded "Other" option), it's added as an extra option
// at the top so nothing already saved is silently dropped from view.
// `list` accepts either a flat array of strings (value===label — what
// Contacts still passes) or an array of {value,label} objects (Round 4 —
// what Release Block now passes, since its stored/matched value is a
// block_id slug but the visible text is the human block_name from the
// Blocks tab). Normalised to {value,label} once here so no caller below
// needs to care which shape it was given.
function growableListSelectHtml(fieldId, currentVal, list, changeHandlerJs, addLabel){
  const opts=list.map(item=>(item && typeof item==='object')?item:{value:item,label:item});
  if(currentVal && !opts.some(o=>String(o.value).toLowerCase()===String(currentVal).toLowerCase())){
    // Legacy/orphaned value not (or not yet) in the managed list — still
    // shown so nothing already saved silently vanishes from view. No name
    // to look up for it, so it falls back to showing the raw value as its
    // own label.
    opts.unshift({value:currentVal,label:currentVal});
  }
  // If nothing's set yet, an explicit blank option is selected by default —
  // otherwise the <select> would silently render its first real option as
  // "selected" purely by HTML default, even though nothing was actually
  // chosen/saved for this title yet (t.blockId etc. would stay '' internally
  // until the user actually interacts with the dropdown).
  const blankOption = !currentVal ? `<option value="" selected>— none —</option>` : '';
  const optionsHtml=opts.map(o=>`<option value="${esc(o.value)}" ${String(o.value)===String(currentVal)?'selected':''}>${esc(o.label)}</option>`).join('');
  return `<select id="${fieldId}" onchange="${changeHandlerJs}">${blankOption}${optionsHtml}<option value="__add_new__">+ Add new ${esc(addLabel||'')}…</option></select>`;
}

const CONTACTS_LS_KEY = 'bookHub_contactList_v1';
function getContacts(){ return getLocalList(CONTACTS_LS_KEY, ()=>['David','Jen']); } // seed matches the previous hardcoded Author Liaison list
function addContactName(name){ return addToLocalList(CONTACTS_LS_KEY, name, ()=>['David','Jen']); }
// Shared field for both Author Liaison and PR Contact — path is the fc()
// dot-path to write to ('authorLiaison' or 'publicity.prContact').
function contactSelectHtml(fieldId,titleId,path,currentVal){
  return growableListSelectHtml(fieldId, currentVal, getContacts(), `onContactSelect('${titleId}','${path}',this)`, 'contact');
}
function onContactSelect(titleId,path,selectEl){
  if(selectEl.value==='__add_new__'){
    const name=window.prompt('Add a new contact name (shared across both Author Liaison and PR Contact):');
    if(name && name.trim()){ addContactName(name.trim()); fc(titleId,path,name.trim()); }
    // Full re-render either way: on success the option lists on BOTH
    // contact selects need the new name; on cancel, the <select> already
    // visually jumped to "__add_new__" and needs resetting back to the
    // field's real saved value.
    renderDetail();
    return;
  }
  fc(titleId,path,selectEl.value);
}

// ─── RELEASE BLOCKS (Round 4 — swapped from localStorage to the live
// "Blocks" tab, per Marcus Webb's research: MARCUS_BookProductionHub_
// MultiUserAccess_2026-07-27.md) ───
// The Blocks tab (sheetId 1400180106, columns block_id/block_name/
// sortOrder/notes, in the same "Book Production Titles" Sheet) already
// existed — built by Fred 2026-07-11 — as the real managed, user-growable
// list: David adds a row there directly and it exists, no code change
// needed, and it's naturally shared across every device/browser since it
// lives in the Sheet rather than one browser's localStorage. data.blocks is
// loaded once in loadAllData()/loadDevSampleData() (same pattern as
// data.isbns) — everything below reads that cache rather than re-fetching
// per render.
//
// RETARGET (same pass, per Marcus's correction): the dropdown's save path
// moves from `dates.releaseBlock` to `blockId`. Per the Sheet's own ReadMe
// (2026-07-11 addendum), `releaseBlock`/`planningSheet` are explicitly
// read-only migration provenance, not meant to be live-edited — `blockId`
// is the actual authoritative live field, already what the round-2 Block
// filter keys off (populateBlockFilter() below). titleToRow() still writes
// back whatever `dates.releaseBlock` value a title loaded with, unchanged —
// nothing edits or clears it, it just stops being the field this dropdown
// drives.
//
// FLAGGED, NOT SILENTLY HANDLED — migration/backfill edge case: a title can
// have a `dates.releaseBlock` value (e.g. "2027 Q1") but no `blockId` at
// all — the dev-preview sample title 'sample-1' is deliberately left in
// exactly this state below, unfixed, to exercise it. There's no reliable
// automatic mapping from old free-text values onto the 5 real block_ids
// (2025-h2/2026-h1/2026-h2/2027/not-yet-assigned) — "2027 Q1" could
// plausibly mean '2027' or a half-year bucket that doesn't cleanly exist,
// and guessing wrong silently would misfile a title. Titles in this state
// render with blockId's dropdown on "— none —" (same as never having been
// set) and fall into the existing "Unassigned" bucket in the Block filter,
// same as any other title with no blockId — nothing crashes or
// misrepresents data, but David/whoever owns this needs to actually pick
// the right block per title rather than have this code guess for them.
// Round 31 (2026-08-26) — BUG FIX (David report): this used to sort by raw
// sortOrder ascending, i.e. OLDEST first — the one place in the app that
// never got Round 21's newest-first ordering (see blockSortKey/
// sortBlocksNewestFirst above, and populateBlockFilter/renderManageBlocksList
// which both already used it). That's exactly why the per-title Release
// Block dropdown in Dates & Scheduling has been listing blocks in a
// different order than the Dashboard's Block filter and the Manage Release
// Blocks modal — three views of the same underlying data.blocks that must
// always agree, now all routed through the one shared comparator so they
// can't drift apart again.
function getReleaseBlocks(){
  return sortBlocksNewestFirst(data.blocks||[])
    .map(b=>({value:b.block_id, label:b.block_name}));
}
function slugifyBlockName(name){
  let s = String(name||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
  if(!s) s = 'block-'+Date.now();
  // De-dupe against existing block_ids — e.g. two differently-worded names
  // that happen to slugify the same, or the same name typo'd twice — rather
  // than silently colliding two different blocks onto one id.
  let candidate=s, n=2;
  const existing = new Set((data.blocks||[]).map(b=>b.block_id));
  while(existing.has(candidate)){ candidate = s+'-'+n; n++; }
  return candidate;
}
// Appends a new row to the live Blocks tab and updates the local cache
// immediately (optimistic — same pattern as ISBN assignment's
// `data.isbns.push(rec); saveIsbn(rec);` a few hundred lines down: update
// state synchronously so the UI reflects it at once, fire the Sheets write
// in the background). Returns the new block_id once the local state is
// updated (the caller doesn't need to wait on the network write to proceed,
// but this function is itself async so it CAN be awaited where useful, e.g.
// onReleaseBlockSelect below awaits it just long enough to get the id back).
async function addReleaseBlockName(name){
  name=(name||'').trim(); if(!name) return null;
  const existingMatch=(data.blocks||[]).find(b=>b.block_name.toLowerCase()===name.toLowerCase());
  if(existingMatch) return existingMatch.block_id;
  const block_id=slugifyBlockName(name);
  const sortOrder=Math.max(0,...(data.blocks||[]).map(b=>b.sortOrder||0))+1;
  data.blocks.push({block_id, block_name:name, sortOrder, notes:''});
  if(!devMode){
    try{
      await sheetsAppend(CFG.TITLES_SHEET_ID, 'Blocks', [block_id, name, sortOrder, '']);
    }catch(e){
      const auth = isAuthFailure(e);
      showReconnect('Adding release block failed to save to the Sheet: '+(auth?'signed out / token expired.':e.message)+' — the new block is visible locally this session but was NOT saved; a reload will lose it.'+(auth?' Click Reconnect, then re-pick it from the dropdown to save it.':''), auth);
      console.error(e);
    }
  }
  return block_id;
}
// 2026-08-20 round, item 1 — real reverse-chronological sort key for a
// release Block, derived from its NAME (not its block_id). Checked the real
// data before writing this (see mia_check_blocks_and_counts.py / Team Inbox
// report): the block_id was NOT a safe thing to parse a year/half out of —
// the 5 original blocks happen to use a clean 'YYYY-hN' id shape, but any
// block added later via the "+ Add new release block" flow gets its id
// generated by slugifyBlockName() from whatever free-text name David types
// (see slugifyBlockName above) — confirmed live, a real block already
// exists as block_id '2027-1-2-august-january' (name "2027 (1/2)
// August-January"). block_name is the one thing that reliably carries the
// "YYYY" or "YYYY (N/2)" convention David actually uses, so that's what
// this parses.
// Returns a single number that sorts higher = more recent (year*10 + half),
// or null for a name that isn't dated at all (e.g. "Not Yet Assigned") —
// callers put null-key blocks after every dated one rather than guessing
// where they chronologically belong.
function blockSortKey(blockName){
  const m = String(blockName||'').match(/^(\d{4})\s*(?:\((\d)\/\d\))?/);
  if(!m) return null;
  const year = Number(m[1]);
  // A bare "YYYY" (no "(N/2)" suffix) means "on the year-sheet, no half
  // chosen yet" (see the 2026-07-26 build notes on the original '2027'
  // block) — ranks just OLDER than either specific half of that same year,
  // since a still-unsplit year is less "resolved"/current than a title
  // that's already been placed in one of that year's real halves.
  const half = m[2] ? Number(m[2]) : 0;
  return year*10 + half;
}
// Shared comparator: newest-first by blockSortKey, dated blocks before
// undated ones, undated ones falling back to the Blocks tab's own
// sortOrder (stable, not just insertion order) so two undated blocks don't
// jump around release to release. Used by both populateBlockFilter (item 1)
// and renderManageBlocksList (item 4) so the two views of "all blocks" never
// disagree with each other on order.
function sortBlocksNewestFirst(blocks){
  return blocks.slice().sort((a,b)=>{
    const ka=blockSortKey(a.block_name), kb=blockSortKey(b.block_name);
    if(ka!==null && kb!==null) return kb-ka;
    if(ka!==null) return -1;
    if(kb!==null) return 1;
    return (a.sortOrder||0)-(b.sortOrder||0);
  });
}
function releaseBlockSelectHtml(fieldId,titleId,currentBlockId){
  return growableListSelectHtml(fieldId, currentBlockId, getReleaseBlocks(), `onReleaseBlockSelect('${titleId}',this)`, 'release block');
}
async function onReleaseBlockSelect(titleId,selectEl){
  if(selectEl.value==='__add_new__'){
    const name=window.prompt('Add a new release block (e.g. "2027 Q2"):');
    if(name && name.trim()){
      const blockId=await addReleaseBlockName(name.trim());
      if(blockId) fc(titleId,'blockId',blockId);
    }
    renderDetail();
    return;
  }
  fc(titleId,'blockId',selectEl.value);
}
// Auto-expanding textarea helper (items 20/22 — Content & Marketing/Author
// boxes read as a real word-processing surface, not a fixed scrollable
// frame). Works alongside the CSS field-sizing:content progressive
// enhancement in index.html — this JS version is what actually drives the
// behaviour in browsers that don't yet support field-sizing (Firefox/Safari
// at time of writing), so the effect is real everywhere, not just Chrome.
function autoGrow(el){ if(!el) return; el.style.height='auto'; el.style.height=(el.scrollHeight+2)+'px'; }
function autoGrowAll(root){ (root||document).querySelectorAll('textarea.autoexpand').forEach(autoGrow); }

// ─── SHEETS API ───
// 2026-08-11 (Marcus Webb) — token-expiry incident fix. Previously
// authHeaders() synchronously pulled whatever token happened to be cached
// and threw immediately if it had expired, with nothing upstream ever
// refreshing it — a session left open past ~1hr would then fail every save
// from that point on ("Save failed: Not signed in / token expired") until
// David manually reloaded the page, which also discarded any unsaved edits
// sitting only in the in-memory `data` object. See
// book_production_hub_save_failed_token_expired_2026-08-11 memory.
//
// Fix, two layers:
//  1. authHeaders() is now async and calls BookHubAuth.ensureFreshToken(),
//     which silently refreshes the token in the background if it's close
//     to expiry (google-auth.js also proactively keeps it warm on a timer,
//     so this should almost always be an instant no-op).
//  2. AuthExpiredError + withAuthRetry(): if a request still comes back
//     needing auth (ensureFreshToken() couldn't get a silent token, or the
//     API itself returns 401 — e.g. access was revoked externally),
//     sheetsGet/Put/Append make ONE more attempt after an explicit
//     BookHubAuth.reconnect() (still silent-first) before giving up. Only
//     if that also fails does the caller see an AuthExpiredError — at which
//     point saveTitle()/saveIsbn() show the reconnect banner, which now has
//     a real "Reconnect" button (see onReconnectClick) instead of just a
//     dismiss "x". Unsaved edits are never dropped by any of this — they
//     stay in the in-memory `data` object regardless of save outcome, and
//     pendingSaveTitleIds (below) drives an automatic retry-all the moment
//     reconnect succeeds.
class AuthExpiredError extends Error {}

async function authHeaders(){
  if(!window.BookHubAuth) throw new AuthExpiredError('Not signed in / token expired.');
  try{
    const tok = await window.BookHubAuth.ensureFreshToken();
    return { 'Authorization': 'Bearer '+tok };
  }catch(e){
    throw new AuthExpiredError('Not signed in / token expired.');
  }
}
function isAuthFailure(e){
  return e instanceof AuthExpiredError || /^Sheets (GET|PUT|APPEND) 401\b/.test(e && e.message || '');
}
// Wraps a single Sheets API attempt with one automatic reconnect-and-retry
// if it fails for an auth reason. Network/permission/other API errors
// (403 not-shared-with-you, 5xx, etc.) pass straight through unchanged —
// only auth failures get the retry, so this never masks a real problem.
async function withAuthRetry(fn){
  try{
    return await fn();
  }catch(e){
    if(!isAuthFailure(e)) throw e;
    await new Promise((resolve,reject)=>{
      if(!window.BookHubAuth) { reject(e); return; }
      window.BookHubAuth.reconnect(()=>resolve(), (err)=>reject(err||e));
    });
    return await fn(); // one retry only — a second failure bubbles up for real
  }
}
async function sheetsGet(spreadsheetId, range){
  return withAuthRetry(async ()=>{
    const url = SHEETS_API+spreadsheetId+'/values/'+encodeURIComponent(range);
    const resp = await fetch(url, { headers: await authHeaders() });
    if(resp.status===401) throw new AuthExpiredError('Sheets GET 401 on '+range);
    if(!resp.ok){
      const body = await resp.text().catch(()=>'');
      throw new Error('Sheets GET '+resp.status+' on '+range+': '+body.slice(0,300));
    }
    const j = await resp.json();
    return j.values || [];
  });
}
async function sheetsPut(spreadsheetId, range, rowValues, echo){
  return withAuthRetry(async ()=>{
    const url = SHEETS_API+spreadsheetId+'/values/'+encodeURIComponent(range)+'?valueInputOption=USER_ENTERED'+(echo?'&includeValuesInResponse=true':'');
    const resp = await fetch(url, { method:'PUT', headers: Object.assign({'Content-Type':'application/json'}, await authHeaders()), body: JSON.stringify({ values:[rowValues] }) });
    if(resp.status===401) throw new AuthExpiredError('Sheets PUT 401 on '+range);
    if(!resp.ok){
      const body = await resp.text().catch(()=>'');
      throw new Error('Sheets PUT '+resp.status+' on '+range+': '+body.slice(0,300));
    }
    return resp.json();
  });
}
async function sheetsAppend(spreadsheetId, sheetName, rowValues, echo){
  return withAuthRetry(async ()=>{
    const range = sheetName+'!A1';
    const url = SHEETS_API+spreadsheetId+'/values/'+encodeURIComponent(range)+':append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS'+(echo?'&includeValuesInResponse=true':'');
    const resp = await fetch(url, { method:'POST', headers: Object.assign({'Content-Type':'application/json'}, await authHeaders()), body: JSON.stringify({ values:[rowValues] }) });
    if(resp.status===401) throw new AuthExpiredError('Sheets APPEND 401 on '+sheetName);
    if(!resp.ok){
      const body = await resp.text().catch(()=>'');
      throw new Error('Sheets APPEND '+resp.status+' on '+sheetName+': '+body.slice(0,300));
    }
    const j = await resp.json();
    if(echo) echo.values = (((j.updates||{}).updatedData||{}).values||[])[0] || null;
    // updatedRange looks like "Titles!A17:AN17" — pull the row number out.
    const m = /![A-Z]+(\d+):/.exec((j.updates||{}).updatedRange||'');
    return m ? parseInt(m[1],10) : null;
  });
}
// Round 9, item 2 — real row delete, added for Delete Title. Checked every
// existing Sheets helper first (sheetsGet/Put/Append above, plus how ISBN
// pool saves and Blocks-tab appends work): none of them delete anything —
// this app had never needed to remove a row before, only read/write/append
// one. sheetsGet/Put/Append all address a sheet by NAME (e.g. 'Titles'),
// which is all the values API needs — but a genuine row delete has to go
// through spreadsheets.batchUpdate's deleteDimension request, which
// addresses sheets by their numeric gid, not name, so that has to be
// resolved first.
const _sheetGidCache = {};
// Round 31 (2026-08-26) — BUG FIX (David report: deleting the "2027" release
// block threw an error advising him to reconnect). Root cause traced here,
// NOT a real token-expiry/GIS timing issue: `headers: authHeaders()` was
// missing its `await` — authHeaders() is async, so this was handing fetch()
// a bare, still-pending Promise object as the headers value instead of the
// resolved `{Authorization: 'Bearer …'}` object. Object.assign/fetch see no
// enumerable Authorization property on a Promise, so the request went out
// with NO auth header at all, every single time — guaranteed 401 regardless
// of whether the actual token was fresh or stale. Every other Sheets helper
// (sheetsGet/Put/Append above) already did `await authHeaders()` correctly;
// this row-delete path (added later, Round 9) was the one place that didn't.
// Also now wrapped in withAuthRetry + throws AuthExpiredError on a genuine
// 401, same pattern as sheetsGet/Put/Append, so a REAL expired-token case
// gets the same one-shot silent-reconnect-and-retry those already get,
// instead of surfacing the reconnect banner on the very first attempt.
async function getSheetGid(spreadsheetId, sheetName){
  const key = spreadsheetId+'::'+sheetName;
  if(_sheetGidCache[key] !== undefined) return _sheetGidCache[key];
  return withAuthRetry(async ()=>{
    const url = SHEETS_API+spreadsheetId+'?fields='+encodeURIComponent('sheets.properties(sheetId,title)');
    const resp = await fetch(url, { headers: await authHeaders() });
    if(resp.status===401) throw new AuthExpiredError('Sheets metadata GET 401 on '+sheetName);
    if(!resp.ok){
      const body = await resp.text().catch(()=>'');
      throw new Error('Sheets metadata GET '+resp.status+': '+body.slice(0,300));
    }
    const j = await resp.json();
    const sheet = (j.sheets||[]).find(s=>s.properties && s.properties.title===sheetName);
    if(!sheet) throw new Error('Could not find a "'+sheetName+'" tab in the spreadsheet.');
    _sheetGidCache[key] = sheet.properties.sheetId;
    return sheet.properties.sheetId;
  });
}
// Physically removes ONE row via batchUpdate/deleteDimension — a real
// Sheets-side delete, not a client-side splice that reappears on reload and
// not a blank-out-the-cells soft-delete either: the row is actually gone,
// so the sheet doesn't accumulate dead rows every time a title is deleted.
// rowNumber1Based is the same 1-indexed sheet row already cached as
// t._row everywhere else (see saveTitle's Titles!A{row} range) — converted
// here to the API's 0-indexed, end-exclusive range.
//
// Known consequence, handled by the caller (deleteTitleConfirmed below):
// deleteDimension shifts every row BELOW the deleted one up by one. Any
// other title object already loaded this session has its _row cached from
// before the shift, so it's stale the instant this call succeeds — the
// caller re-runs loadAllData() straight after so every title's _row is
// recomputed against the sheet's new layout, rather than leaving other
// titles' next save silently writing to the wrong (shifted) row.
async function sheetsDeleteRow(spreadsheetId, sheetName, rowNumber1Based){
  const sheetId = await getSheetGid(spreadsheetId, sheetName);
  // Same missing-`await authHeaders()` bug as getSheetGid above, fixed the
  // same way — see that function's comment for the full root-cause trace.
  return withAuthRetry(async ()=>{
    const url = SHEETS_API+spreadsheetId+':batchUpdate';
    const body = { requests: [{ deleteDimension: { range: {
      sheetId, dimension: 'ROWS',
      startIndex: rowNumber1Based-1, // 0-indexed, inclusive
      endIndex: rowNumber1Based      // exclusive — removes exactly this one row
    } } }] };
    const resp = await fetch(url, { method:'POST', headers: Object.assign({'Content-Type':'application/json'}, await authHeaders()), body: JSON.stringify(body) });
    if(resp.status===401) throw new AuthExpiredError('Sheets batchUpdate (delete row) 401 on '+sheetName);
    if(!resp.ok){
      const errBody = await resp.text().catch(()=>'');
      throw new Error('Sheets batchUpdate (delete row) '+resp.status+': '+errBody.slice(0,300));
    }
    return resp.json();
  });
}

// ─── TITLE ROW <-> OBJECT MAPPING ───
// Deliberate mapping/consolidation calls made porting the old
// headpress.html shape onto Marcus's new columns (documented in the build
// report — flagging the highlights inline too, since this is the part most
// likely to need a tweak once Fred's real data lands):
//  - `contract` (top-level scalar column) is a Sheets-side mirror of the
//    Pipeline section's "Contract" stage status, kept in sync on every
//    save — not independently editable in the UI, so it can never drift.
//  - `illustrations` / `illustrationCount` (present in the original app,
//    dropped from the new column list) are preserved as extra keys inside
//    productionNotes_json rather than silently lost.
//  - Content section's old onlineQuotes + printQuote1/2/3 (4 fields)
//    consolidate onto publicity_json.quotes (one array) — the new schema
//    only has one quotes list, so this is a UI simplification, not a data
//    loss; same for sellingPoints (now an array, edited as one
//    newline-separated textarea for UX continuity with the original app).
//  - amazonAPlus / plsOrg / newsletter / promoFilm status fields from the
//    original Publicity section are DROPPED as separate fields — they
//    already exist as Pipeline stages (Amazon A+, PLS.ORG, Newsletter,
//    Promo Film) in production_json, so keeping a second, disconnected
//    status field for the same thing would just invite drift. Use the
//    stage's own `notes` field for anything that needs a note against
//    Promo Film etc.
// ─── Round 62 (2026-10-06) — Competing Titles: legacy-string parser ───
// David-approved mockup (_mockups/competing-titles-autoexpand-mockup-2026-10-06.html).
// Hardened against Marcus Webb's real-data dump (40 titles, see
// _mockups/competingTitles_parse_results_2026-10-06.md). ISBN-anchored: the
// ISBN is found anywhere in the line and the title is the cleaned text around
// it, so "/" and "," inside titles (Corman/Poe) are never split on.
const CT_SLOTS=5;
const CT_ISBN_RE=/(?<![\dXx])(?:97[89][-\s]?)?(?:\d[-\s]?){9}[\dXx](?![\dXx])/;
const CT_YEAR=String.raw`(?:c\.\s*)?(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+)?(?:19|20)\d{2}`;
function ctIsbnDigits(s){return String(s||'').replace(/[^\dXx]/g,'').toUpperCase();}
function ctFindIsbn(line){
  const re=new RegExp(CT_ISBN_RE.source,'g');let m;
  while((m=re.exec(line))){const n=ctIsbnDigits(m[0]).length; if(n===10||n===13) return {index:m.index,text:m[0].trim(),len:m[0].length};}
  return null;
}
// HTML → plain lines, invisible chars out, entities decoded.
function ctNormalise(str){
  let s=String(str||'');
  // <i>…</i> titles inside citation-style lines: mark them so the italic
  // text can be used as the title (Beyond Bone Tomahawk's format).
  s=s.replace(/<\s*(i|em)\b[^>]*>/gi,'\u0001').replace(/<\s*\/\s*(i|em)\s*>/gi,'\u0002');
  s=s.replace(/<\s*br\s*\/?>|<\s*\/?\s*(p|div|li|ul|ol|tr)\b[^>]*>/gi,'\n').replace(/<[^>]+>/g,'');
  s=s.replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
  s=s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/g,'').replace(/\u00a0/g,' ');
  s=s.replace(/^\s*\[NEEDS REVIEW\]\s*/i,'');
  return s;
}
// Split on newlines, and on ';' only outside brackets (Sweet and Savage
// has "(Creation, 1994; Headpress, 2015)" inside one entry).
function ctSplit(s){
  const out=[];let cur='',depth=0;
  for(const ch of s){
    if(ch==='('||ch==='[') depth++;
    else if((ch===')'||ch===']')&&depth>0) depth--;
    if(ch==='\n'||(ch===';'&&depth===0)){out.push(cur);cur='';continue;}
    cur+=ch;
  }
  out.push(cur);return out;
}
function ctStripMarker(line){
  return line.replace(/\t/g,' ').replace(/^\s*(?:[a-z]\)|\(?[a-z]\)|\d{1,2}[.)]|[•·▪◦‣∙*\-–—])\s+/i,'').replace(/^\s*[•·▪◦‣∙]\s*/,'').replace(/\s{2,}/g,' ').trim();
}
function ctBalance(s){
  const o=(s.match(/\(/g)||[]).length,c=(s.match(/\)/g)||[]).length;
  if(o>c) s+=')'.repeat(o-c);
  return s;
}
// Trim separators, years, placeholders and citation parens from a title.
function ctCleanTitle(s){
  let t=String(s||'').replace(/[\u0001\u0002]/g,'');
  const yearSeg=new RegExp(String.raw`(?:\s*(?:[\/,|]|\s[-–—])\s*|\s+)\(?(?:${CT_YEAR}|\d{3})\)?\.?$`,'i');
  const isbnLabel=/(?:\s*(?:[\/,|]|\s[-–—]))?\s*\(?\s*ISBN(?:-1[03])?\s*[:\-]?\s*\)?$/i;
  let prev;
  do{
    prev=t;
    t=t.replace(/\s*(?:[\/,;:|]|[-–—])\s*$/,'').trim();
    t=t.replace(isbnLabel,'').trim();
    t=t.replace(/\s*\(\s*\)$/,'').trim();
    // trailing "(Publisher, 2020)" / "(updated edition, Princeton UP, 2015)"
    t=t.replace(new RegExp(String.raw`\s*\([^()]*\b(?:19|20)\d{2}\b[^()]*\)\.?$`),'').trim();
    if(/[A-Za-z]/.test(t.replace(yearSeg,''))) t=t.replace(yearSeg,'').trim();
  }while(t!==prev);
  return ctBalance(t.replace(/\s{2,}/g,' ').trim());
}
// Lines that are notes/prose rather than a title.
function ctIsNote(line){
  const l=line.trim();
  if(/^\[.*\]$/.test(l)) return true;                       // [bracketed editorial note]
  if(/^(note|nb|n\.b\.)\b/i.test(l)) return true;
  if(l.length>220) return true;
  return false;
}
function ctIsHeading(line){ return /:$/.test(line.trim()) && !ctFindIsbn(line) && line.trim().split(/\s+/).length<=8; }
function ctIsFiller(line){ return !line.trim() || /^[\s*_=~.\-–—#]+$/.test(line); }
/* Returns { rows:[{title,isbn}] (all parsed, may exceed 5), dropped:[string] (notes / unparseable) } */
function parseLegacyCompetingTitles(str){
  const res={rows:[],dropped:[]};
  if(!str||!String(str).trim()) return res;
  const lines=ctSplit(ctNormalise(str)).map(ctStripMarker);
  for(const raw of lines){
    if(ctIsFiller(raw)) continue;
    if(ctIsHeading(raw)){ res.dropped.push(raw); continue; }
    let line=raw, note='';
    // trailing " -- commentary" and bracketed/lower-case parenthetical notes
    const dd=line.match(/\s+--\s+(.+)$/); if(dd){note=dd[1].trim();line=line.slice(0,dd.index);}
    line=line.replace(/\s*\[([^\]]+)\]/g,(m,inner)=>{note=(note?note+'; ':'')+inner.trim();return '';});
    line=line.replace(/\s*\(([a-z][^()]*)\)/g,(m,inner)=>{ if(inner.trim().split(/\s+/).length>=3 && !/\b(19|20)\d{2}\b/.test(inner)){note=(note?note+'; ':'')+inner.trim();return '';} return m; });
    if(!line.replace(/[\u0001\u0002]/g,'').trim()||ctIsNote(line)){ res.dropped.push(raw.replace(/[\u0001\u0002]/g,'')); continue; }
    const hit=ctFindIsbn(line);
    let title='',isbn='';
    if(hit){
      isbn=hit.text.replace(/\s+/g,'-').replace(/-+/g,'-');
      const before=line.slice(0,hit.index), after=line.slice(hit.index+hit.len).replace(/^\s*\)/,'');
      const b=ctCleanTitle(before);
      title=/[A-Za-z]{2}/.test(b)?b:ctCleanTitle(after.replace(/^[\s\/,\-–—|]+/,''));
      // ISBN on its own line (broken off the line above): attach upward
      if(!/[A-Za-z]{2}/.test(title)){
        const last=res.rows[res.rows.length-1];
        if(last&&!last.isbn){ last.isbn=isbn; continue; }
        res.dropped.push(raw); continue;
      }
    }else{
      const it=line.match(/\u0001([^\u0002]+)\u0002/);
      if(it) title=ctCleanTitle(it[1]);
      else {
        // No ISBN: only now treat spaced " - " / " / " as field separators,
        // and drop placeholder/year-only trailing fields.
        const parts=line.replace(/[\u0001\u0002]/g,'').split(/\s+[-–—\/|]\s+/).map(s=>s.trim()).filter(Boolean);
        while(parts.length>1 && /^(ISBN[:\s]*|\(?\s*(?:c\.\s*)?(?:19|20)?\d{2,3}\d?\)?\.?|n\/?a|tbc|\?+)$/i.test(parts[parts.length-1])) parts.pop();
        title=ctCleanTitle(parts.join(' / '));
      }
      if(!/[A-Za-z]{2}/.test(title)){ res.dropped.push(raw.replace(/[\u0001\u0002]/g,'')); continue; }
    }
    if(note) res.dropped.push('Note on “'+title+'”: '+note);
    res.rows.push({title,isbn});
  }
  return res;
}
// Builds the title's Competing Titles model from editorial_json.
// - Array (saved by Round 62+): used as-is; legacy string kept alongside.
// - String (pre-Round 62 rich-text box / Marcus's 2026-10-05 data): parsed
//   client-side for display only. Nothing is written back until David edits
//   the title, and the original string always rides along in
//   competingTitlesLegacy so nothing can be lost.
// `notMigrated` is display-only (never saved): entries over the 5-row cap,
// plus notes/unparseable lines, shown in the collapsed "From old list" note.
function competingTitlesFromEditorial(editorial){
  const raw=editorial.competingTitles;
  const legacy=typeof editorial.competingTitlesLegacy==='string' ? editorial.competingTitlesLegacy : (typeof raw==='string'?raw:'');
  const parsed=parseLegacyCompetingTitles(legacy);
  const overflow=parsed.rows.slice(CT_SLOTS).map(x=>x.title+(x.isbn?' — '+x.isbn:''));
  const notMigrated=overflow.concat(parsed.dropped);
  let rows;
  if(Array.isArray(raw)) rows=raw.map(r=>({title:String((r&&r.title)||''),isbn:String((r&&r.isbn)||'')}));
  else rows=parsed.rows.slice(0,CT_SLOTS).map(r=>({title:r.title,isbn:r.isbn}));
  return { rows: rows.slice(0,CT_SLOTS), legacy, notMigrated };
}
function rowToTitle(row){
  const c = {}; TITLE_COLS.forEach((k,i)=>c[k]=row[i]!==undefined?row[i]:'');
  const price = Object.assign({pbkGBP:'',pbkUSD:'',ebkUSD:'',hbkGBP:''}, safeJson(c.price_json, {}));
  const editorial = Object.assign({fullDescription:'',jacketBlurb:'',briefDescription:'',salesHandle:'',toc:'',excerpt:'',authorInsight:'',competingTitles:''}, safeJson(c.editorial_json, {}));
  const ct = competingTitlesFromEditorial(editorial);
  const publicity =Object.assign({publicityStatement:'',prContact:'',marketing:'',targetAudience:'',quotes:[],sellingPoints:[]}, safeJson(c.publicity_json, {}));
  // Round 5, item 2 — contributorRole added to the existing authorInfo_json
  // blob (no new Sheet column — same "add a key to an existing JSON blob"
  // approach already used for illustrationsText/poManualNotes etc.). Default
  // 'Author(s)' matches every title's existing behaviour before this field
  // existed (name shown plain, no role prefix).
  const authorInfo = Object.assign({bio:'',hometown:'',socials:'',otherContributors:'',previousPublications:'',contributorRole:'Author(s)'}, safeJson(c.authorInfo_json, {}));
  // 2026-07-26 (item 19): illustrations is now one free-text field instead
  // of a bool+count pair — e.g. "black and white images: 10, colour images:
  // 20, posters and photographs". Migrated automatically from the old
  // illustrationCount on first load if illustrationsText was never set, so
  // existing data isn't silently blanked.
  // Round 11, item 4c (2026-08-11) — pagesBreakdown added the same way
  // illustrationsText was (item 19 above): a new key inside the existing
  // productionNotes_json blob, no new Sheet column needed. Free text only,
  // David's own reference notes (e.g. "front matter i-iv; body of book
  // 1-172") — never parsed/computed against anywhere else.
  // Round 27 (2026-08-21), item 3 — releaseNote added the same way
  // printStatusOverride/pagesBreakdown were before it: a new key inside the
  // existing productionNotes_json blob, no new Sheet column needed. Free
  // text David uses to capture why/what's happening when a title misses its
  // scheduled release date; conceptually a Dates & Scheduling field (see
  // t.dates.releaseNote below) even though, like printStatusOverride, it
  // physically lives in this JSON blob.
  // Round 28 (2026-08-26), item 3 — authorBookkeepingLink (new "Author
  // Bookkeeping" field in Cover & Folder Links) added the same no-new-
  // column way: a key inside this same productionNotes_json blob. A real
  // Sheet column (the imagesFolderLink/workingFolderLink pattern) was tried
  // first but the live "Book Production Titles" Sheet edit needed to add it
  // got blocked by the session's own permission guard mid-task (adding a
  // header cell to the live production schema reads as a real, confirmable
  // write) — flagged rather than forced through. This JSON-blob route sidesteps
  // that entirely (no Sheet schema touch at all, same mechanism already
  // proven safe by releaseNote/pagesBreakdown above) and is functionally
  // identical from the UI's perspective — conceptually a Cover & Folder
  // Links field (see t.authorBookkeepingLink below) even though, like
  // releaseNote, it physically lives in this blob rather than its own
  // column.
  const pn = Object.assign({checklist:[],proofingNotes:'',typesettingNotes:'',combinedNotes:'',lsiNotes:'',scbEbookCover:'1400px on shortest side / RGB',printerEstimates:'',futureEditionNotes:'',printReadyFiles:'Not Ready',illustrations:false,illustrationCount:0,illustrationsText:'',poManualNotes:'',pagesBreakdown:'',pagesTbc:false,illustrationsTbc:false,printStatusOverride:'',releaseNote:'',authorBookkeepingLink:''}, safeJson(c.productionNotes_json, {}));
  let illustrationsText = pn.illustrationsText;
  if(!illustrationsText && pn.illustrations && pn.illustrationCount) illustrationsText = String(pn.illustrationCount)+' illustrations';
  let checklist = pn.checklist && pn.checklist.length ? pn.checklist.map(x=>({text:x.item||x.text||'',checked:!!x.checked})) : PROD_CHECKLIST.map(t=>({text:t,checked:false}));
  const pc = safeJson(c.printerContacts_json, {});
  let contacts = ensureFeaturedContacts((pc.contacts && pc.contacts.length) ? pc.contacts.slice() : PRINTER_DEF.map(p=>Object.assign({},p)));
  const filesLinks = Object.assign({links:[]}, safeJson(c.filesLinks_json, {}));
  // Item 6 (Round 3) — every note is normalised to always carry a stable
  // `id` and an `archived` flag the moment data loads, regardless of
  // whether it's a brand-new note (already gets both at creation, see
  // saveQuickNote()) or older data saved before this round existed. This
  // means archiveQuickNote()/restoreQuickNote() can always reference a note
  // reliably by id, and `!n.archived` reads as "active" for legacy notes
  // with no flag at all, with no separate migration step required.
  // Round 58 (2026-09-14) — David/Jen bug report: every Quick Note's
  // sender showed "Unknown", including ones posted moments earlier under a
  // set identity. ROOT CAUSE: saveQuickNote()/saveQnTabNote() (below) DO
  // correctly stamp `author:getUserIdentity()` on every new note, and
  // renderQuickNotesList() DOES correctly read `n.author` — but THIS
  // normaliser, run every time a title loads/reloads from the Sheet, was
  // rebuilding each note object from an explicit field list that never
  // included `author`, silently discarding it on every reload. Confirmed
  // against the live Sheet (Titles!quickNotes_json): the display bug is
  // real, but reloading+re-saving (e.g. clicking Mark Resolved after a
  // reload) then persists the now-author-less object right back to the
  // Sheet — so this single missing field was actively erasing genuine
  // author data on every read/write round-trip, not just hiding it.
  // Fix: carry `author` through like every other field. Notes that already
  // went through a load+save cycle before this fix have had their real
  // author permanently overwritten in the Sheet with no way to recover it
  // here without guessing who wrote what — left as "Unknown" per standing
  // content-policy (never fabricate attribution). See build report for the
  // full list of affected titles/notes and a possible Sheet version-history
  // recovery route, which is beyond this fix's scope.
  const quickNotes = (safeJson(c.quickNotes_json, []) || []).map(n=>({
    id: n.id || uid(), ts: n.ts, text: n.text, author: n.author||'', archived: !!n.archived, archivedTs: n.archivedTs||'',
    // Round 78 (2026-10-15) — MUST be carried here or a reload wipes them (same trap as `author`, 09-10).
    // self: true = note to self, false = to the other person, absent = older note (read from its "Name >" prefix).
    ...((n.self===true||n.self===false)?{self:n.self}:{}),
    replies: Array.isArray(n.replies) ? n.replies.filter(r=>r && r.text).map(r=>({id:r.id||uid(), ts:r.ts||'', author:r.author||'', text:String(r.text)})) : []
  }));
  // Round 57 (2026-09-10) — promoCalendar_json: {"<emailIndex>":{"sent":bool,
  // "notes":str}}, one blob per title (same pattern as quickNotes_json).
  // safeJson's own fallback already treats a blank cell as {}, but the real
  // Sheet convention (Marcus, verified) is an explicit '{}' string, never
  // blank — defensive either way. Malformed entries are dropped rather than
  // thrown on, same defensive stance as everywhere else touching data a
  // second Editor (Jen) could hand-edit.
  const promoCalendarRaw = safeJson(c.promoCalendar_json, {}) || {};
  const promoCalendar = {};
  Object.keys(promoCalendarRaw).forEach(k=>{
    const v = promoCalendarRaw[k];
    if(v && typeof v==='object') promoCalendar[k] = {sent: !!v.sent, notes: v.notes||''};
  });
  let stagesRaw = safeJson(c.production_json, []);
  let stages = PIPELINE_STAGES.map(name=>{
    let found = (stagesRaw||[]).find(s=>s.stage===name || s.name===name);
    // Round 59 (2026-09-14) — "Print Estimate"->"Estimates" migration
    // fallback: only consulted when the current name has no data, so it can
    // never shadow real data already saved under the new name.
    if(!found && STAGE_NAME_ALIASES[name]){
      found = (stagesRaw||[]).find(s=>STAGE_NAME_ALIASES[name].includes(s.stage) || STAGE_NAME_ALIASES[name].includes(s.name));
    }
    return found ? {name, status: found.status||'Not Started', expectedDate: found.expectedDate||'', notes: found.notes||''} : {name, status:'Not Started', expectedDate:'', notes:''};
  });
  return {
    id: c.title_id, _row: null,
    // 2026-09-02 incident guard: remember whether Title was genuinely
    // non-blank at load time. saveTitle() below refuses to persist a blank
    // Title over a row that had a real one, using this flag — see the long
    // comment on that guard for the full incident writeup ("Is This Real?"
    // lost Title/Subtitle/Author to an unidentified cause and the blank
    // state got silently written back to the Sheet on the very next save).
    _hadTitleOnLoad: !!(c.title||'').trim(),
    title: c.title||'', subtitle: c.subtitle||'', authors: c.author||'',
    authorLiaison: c.authorLiaison||'David', imprint: c.imprint||'Headpress', status: normalizeStatus(c.status||'Not Scheduled'),
    // Round 10, items 1/2 — statusAuto is a new column, so it's blank ('',
    // see rowToTitle's c[k]=row[i]!==undefined?row[i]:'' default above) on
    // every row until this app next saves it. Blank is read as "derive from
    // the current status value": still true (auto-eligible) if status is
    // literally the untouched 'Not Scheduled' default, false otherwise — so
    // real legacy titles that already carry a deliberately-set status (from
    // the old create-once Add Title modal, before per-title editing existed)
    // are never retroactively auto-managed, only ones genuinely still
    // sitting at default. Once this saves once, the real TRUE/FALSE string
    // takes over via toBool().
    statusAuto: c.statusAuto==='' ? (c.status||'Not Scheduled')==='Not Scheduled' : toBool(c.statusAuto),
    planningSheet: c.planningSheet||'', bookBiblePresent: toBool(c.bookBiblePresent), lastUpdated: c.lastUpdated||'',
    blockId: c.blockId||'',
    dates: { releaseBlock: c.releaseBlock||'', softDate: c.softDate||'', streetDate: c.streetDate||'', printDate: c.printDate||'', autoPrintDate: toBool(c.printDateAutoCalc), printStatusOverride: normalizePrintStatusOverride(pn.printStatusOverride||''), releaseNote: pn.releaseNote||'' },
    commercial: {
      isbnPbk: c.isbn_pbk||'', isbnHbk: c.isbn_hbk||'', isbnEbk: c.isbn_ebk||'',
      // Backup ISBN fields removed from the UI entirely (item 18 — see build
      // report for the lock-mechanism reasoning) but the *raw sheet values*
      // are preserved verbatim here and written straight back unmodified in
      // titleToRow — this is a UI removal, not a data-deletion, so nothing
      // already sitting in those two columns is lost.
      _backupIsbnPbkRaw: c.isbn_pbk_backup||'', _backupIsbnEbkRaw: c.isbn_ebk_backup||'',
      trimSize: c.trim||'', pages: c.pages||'', categoryUK: c.categoryUK||'', categoryUSA: c.categoryUSA||'',
      nielsenNotified: toBool(c.nielsenNotified),
      illustrationsText: illustrationsText||'',
      pagesBreakdown: pn.pagesBreakdown||'',
      // Round 82 — TBC ticks (estimates). true/false in productionNotes_json.
      pagesTbc: pn.pagesTbc===true, illustrationsTbc: pn.illustrationsTbc===true,
      // Round 93 — Print Checks fields, inside productionNotes_json (no new column). Only present once set.
      ...('interior' in pn ? {interior: String(pn.interior||'')} : {}),
      ...('humanAuthored' in pn ? {humanAuthored: pn.humanAuthored===true} : {}),
      ...('illosCount' in pn ? {illosCount: String(pn.illosCount==null?'':pn.illosCount)} : {})
    },
    price,
    content: { keywords: c.keywords||'', fullDescription: editorial.fullDescription, jacketBlurb: editorial.jacketBlurb, briefDescription: editorial.briefDescription, salesHandle: editorial.salesHandle, sellingPoints: (publicity.sellingPoints||[]).join('\n'),
      // Round 73 (2026-10-10, David-approved) — Selling Points split UK (Turnaround) / USA (SCB),
      // like Marketing Notes. Both start as a copy of the old single list; the old list is kept unchanged.
      sellingPointsUK: (Array.isArray(publicity.sellingPointsUK) ? publicity.sellingPointsUK : (publicity.sellingPoints||[])).join('\n'),
      sellingPointsUSA: (Array.isArray(publicity.sellingPointsUSA) ? publicity.sellingPointsUSA : (publicity.sellingPoints||[])).join('\n'),
      quotes: (publicity.quotes||[]).join('\n'), targetAudience: publicity.targetAudience,
      // Round 62 — Competing Titles moved here from box 6 as Title + ISBN rows
      // (see competingTitlesFromEditorial()). _ctNotMigrated is display-only.
      competingTitles: ct.rows, competingTitlesLegacy: ct.legacy, _ctNotMigrated: ct.notMigrated },
    authorInfo: (()=>{ const a=Object.assign({}, authorInfo); delete a._orig; return a; })(),
    // Round 65 — "Original" snapshots, one per field, keyed by field path.
    // Stored as an `_orig` key inside the JSON cell the field already lives
    // in (no new Sheet column), merged here into one map.
    originals: (()=>{ const o=Object.assign({}, origFrom(editorial), origFrom(publicity), origFrom(authorInfo), origFrom(pn));
      // Round 68 — the new UK/USA Marketing fields inherit the old Marketing field's Original.
      ['publicity.marketingUK','publicity.marketingUSA'].forEach(k=>{ if(!o[k] && o['publicity.marketing']) o[k]=Object.assign({},o['publicity.marketing']); });
      // Round 73 — same for the UK/USA Selling Points.
      ['content.sellingPointsUK','content.sellingPointsUSA'].forEach(k=>{ if(!o[k] && o['content.sellingPoints']) o[k]=Object.assign({},o['content.sellingPoints']); });
      return o; })(),
    pipeline: { stages },
    print: { printEstimate: pn.printerEstimates, scbEbookCoverSpec: pn.scbEbookCover, forLsiNotes: pn.lsiNotes, printerContacts: contacts },
    // Round 68 (2026-10-09, David-approved) — Marketing Notes split into UK
    // (Turnaround) and USA (SCB). Until a title is saved with the new keys,
    // both start as a copy of the old single Marketing field, which itself
    // is kept in the data unchanged (marketing) for reference.
    publicity: { publicityStatement: publicity.publicityStatement, prContact: publicity.prContact, marketing: publicity.marketing,
      marketingUK: ('marketingUK' in publicity) ? (publicity.marketingUK||'') : (publicity.marketing||''),
      marketingUSA: ('marketingUSA' in publicity) ? (publicity.marketingUSA||'') : (publicity.marketing||'') },
    toc: { tableOfContents: editorial.toc, howICameToWriteThis: editorial.authorInsight, excerpt: editorial.excerpt },
    // Round 42 (2026-09-03) — Proofing Notes + Typesetting Notes collapsed
    // into one field (David: "PRODUCTION NOTES... just a single text
    // block"). `notes` is the new single field the UI now reads/writes;
    // `proofingNotes`/`typesettingNotes` stay in the model verbatim
    // (round-tripped unedited in titleToRow below) purely so nothing already
    // saved is lost if either ever needs recovering — the UI no longer shows
    // them separately. On first load after this change, if `combinedNotes`
    // itself is still blank (nobody has saved through the new field yet) but
    // either legacy field has real content, seed `notes` with both legacy
    // values combined under clear labels rather than silently picking one —
    // see legacyMergeNotes() below.
    productionNotes: { checklist, notes: pn.combinedNotes || legacyMergeNotes(pn.proofingNotes,pn.typesettingNotes), proofingNotes: pn.proofingNotes, typesettingNotes: pn.typesettingNotes },
    futureEdition: { infoAndChanges: pn.futureEditionNotes, printReadyFilesStatus: pn.printReadyFiles },
    filesLinks: { links: filesLinks.links||[] },
    quickNotes,
    promoCalendar,
    printJobs: pjNormalize(safeJson(row[PJ_COL_INDEX], {})), // Round 91 (col AZ)
    poManualNotes: pn.poManualNotes||'',
    // Round 69 — distributor-only fields (SCB / Turnaround), edited on the distributor page.
    dist: Object.assign({}, DIST_DEFAULTS, (pn.distributor && typeof pn.distributor==='object') ? pn.distributor : {}),
    imagesFolderLink: c.imagesFolderLink||'', workingFolderLink: c.workingFolderLink||'', coverThumbnailFile: c.coverThumbnailFile||'',
    authorBookkeepingLink: pn.authorBookkeepingLink||'',
    poTrackerIsbnKey: c.poTrackerIsbnKey||'', poTrackerTitleOverride: c.poTrackerTitleOverride||''
  };
}
// Round 42 (2026-09-03) — one-time display-side merge for titles that had
// real content in BOTH legacy Proofing Notes and Typesetting Notes fields
// when the single-field Production Notes redesign shipped. Labelled, not
// silently concatenated, so it's obvious on open which part came from
// which old field; empty legacy fields contribute nothing (no empty
// headings). Only ever consulted when `combinedNotes` itself is still
// blank — see rowToTitle() above.
function legacyMergeNotes(proofing,typesetting){
  const p=(proofing||'').trim(), ts=(typesetting||'').trim();
  if(p && ts) return `<p><strong>Proofing Notes (migrated):</strong></p>${proofing}<p><strong>Typesetting Notes (migrated):</strong></p>${typesetting}`;
  return p || ts || '';
}
function titleToRow(t){
  const price_json = JSON.stringify(t.price||{});
  const production_json = JSON.stringify(t.pipeline.stages.map(s=>({stage:s.name,status:s.status,expectedDate:s.expectedDate,notes:s.notes})));
  const publicity_json = origJson(t,'publicity_json',{
    publicityStatement: t.publicity.publicityStatement||'', prContact: t.publicity.prContact||'', marketing: t.publicity.marketing||'',
    marketingUK: t.publicity.marketingUK||'', marketingUSA: t.publicity.marketingUSA||'',
    targetAudience: t.content.targetAudience||'',
    quotes: (t.content.quotes||'').split('\n').map(s=>s.trim()).filter(Boolean),
    sellingPoints: (t.content.sellingPoints||'').split('\n').map(s=>s.trim()).filter(Boolean),
    sellingPointsUK: (t.content.sellingPointsUK||'').split('\n').map(s=>s.trim()).filter(Boolean),
    sellingPointsUSA: (t.content.sellingPointsUSA||'').split('\n').map(s=>s.trim()).filter(Boolean)
  });
  const editorial_json = origJson(t,'editorial_json',{
    fullDescription: t.content.fullDescription||'', jacketBlurb: t.content.jacketBlurb||'', briefDescription: t.content.briefDescription||'',
    salesHandle: t.content.salesHandle||'', toc: t.toc.tableOfContents||'', excerpt: t.toc.excerpt||'',
    authorInsight: t.toc.howICameToWriteThis||'',
    // Round 62 — saved as [{title,isbn}] (filled rows only); the original
    // pre-Round 62 string is always carried forward unchanged.
    competingTitles: (t.content.competingTitles||[]).map(r=>({title:(r.title||'').trim(),isbn:(r.isbn||'').trim()})).filter(r=>r.title||r.isbn),
    competingTitlesLegacy: t.content.competingTitlesLegacy||''
  });
  const authorInfo_json = origJson(t,'authorInfo_json',Object.assign({},t.authorInfo||{}));
  const productionNotes_json = origJson(t,'productionNotes_json',{
    checklist: (t.productionNotes.checklist||[]).map(c=>({item:c.text,checked:!!c.checked})),
    combinedNotes: t.productionNotes.notes||'',
    // Legacy fields round-tripped verbatim — the UI no longer edits these
    // (see the Round 42 comment on the `productionNotes` object in
    // rowToTitle() above), only ever written back unchanged so nothing
    // already saved under the old two-field layout is lost.
    proofingNotes: t.productionNotes.proofingNotes||'', typesettingNotes: t.productionNotes.typesettingNotes||'',
    lsiNotes: t.print.forLsiNotes||'', scbEbookCover: t.print.scbEbookCoverSpec||'', printerEstimates: t.print.printEstimate||'',
    futureEditionNotes: t.futureEdition.infoAndChanges||'', printReadyFiles: t.futureEdition.printReadyFilesStatus||'Not Ready',
    illustrationsText: t.commercial.illustrationsText||'', poManualNotes: t.poManualNotes||'',
    pagesBreakdown: t.commercial.pagesBreakdown||'', pagesTbc: t.commercial.pagesTbc===true, illustrationsTbc: t.commercial.illustrationsTbc===true, printStatusOverride: t.dates.printStatusOverride||'',
    releaseNote: t.dates.releaseNote||'', authorBookkeepingLink: t.authorBookkeepingLink||'',
    distributor: t.dist||{},
    // Round 93 — Print Checks fields; written only once the title has them.
    ...(t.commercial.interior!==undefined ? {interior: t.commercial.interior||''} : {}),
    ...(t.commercial.humanAuthored!==undefined ? {humanAuthored: t.commercial.humanAuthored===true} : {}),
    ...(t.commercial.illosCount!==undefined ? {illosCount: String(t.commercial.illosCount||'')} : {})
  });
  const printerContacts_json = JSON.stringify({ contacts: t.print.printerContacts||[] });
  const filesLinks_json = JSON.stringify({ links: t.filesLinks.links||[] });
  const quickNotes_json = JSON.stringify(t.quickNotes||[]);
  // Round 57 (2026-09-10) — always a real '{}'/'{...}' string, matching
  // Marcus's confirmed empty-value convention (never blank), the same way
  // quickNotes_json always writes '[]' rather than an empty cell.
  const promoCalendar_json = JSON.stringify(t.promoCalendar||{});
  const contractStage = t.pipeline.stages.find(s=>s.name==='Contract');
  const c = {
    title_id: t.id, title: t.title, subtitle: t.subtitle, author: t.authors, authorLiaison: t.authorLiaison,
    imprint: t.imprint, status: t.status, planningSheet: t.planningSheet||'',
    releaseBlock: t.dates.releaseBlock, streetDate: t.dates.streetDate, softDate: t.dates.softDate, printDate: t.dates.printDate,
    printDateAutoCalc: fromBool(t.dates.autoPrintDate),
    contract: contractStage ? contractStage.status : '',
    isbn_pbk: t.commercial.isbnPbk, isbn_hbk: t.commercial.isbnHbk, isbn_ebk: t.commercial.isbnEbk,
    isbn_pbk_backup: t.commercial._backupIsbnPbkRaw||'', isbn_ebk_backup: t.commercial._backupIsbnEbkRaw||'',
    trim: t.commercial.trimSize, pages: t.commercial.pages, categoryUK: t.commercial.categoryUK, categoryUSA: t.commercial.categoryUSA,
    nielsenNotified: fromBool(t.commercial.nielsenNotified), keywords: t.content.keywords,
    imagesFolderLink: t.imagesFolderLink, workingFolderLink: t.workingFolderLink, coverThumbnailFile: t.coverThumbnailFile,
    poTrackerIsbnKey: t.commercial.isbnPbk || t.commercial.isbnHbk || t.poTrackerIsbnKey || '',
    poTrackerTitleOverride: t.poTrackerTitleOverride||'',
    bookBiblePresent: fromBool(t.bookBiblePresent), lastUpdated: new Date().toISOString(),
    blockId: t.blockId||'',
    // Round 10, items 1/2 — persist statusAuto as a real TRUE/FALSE string
    // once this title has been through this app at all, so subsequent loads
    // stop having to guess from the status text (see rowToTitle above).
    statusAuto: fromBool(t.statusAuto),
    price_json, production_json, publicity_json, editorial_json, authorInfo_json,
    productionNotes_json, printerContacts_json, filesLinks_json, quickNotes_json,
    promoCalendar_json
  };
  return TITLE_COLS.map(k=>c[k]!==undefined?c[k]:'');
}
function isbnRowToObj(row){
  const c = {}; ISBN_COLS.forEach((k,i)=>c[k]=row[i]!==undefined?row[i]:'');
  return { isbn:c.isbn||'', format:c.format||'', assignedToTitleId:c.assignedToTitleId||'', assignedToTitleName:c.assignedToTitleName||'', nielsenNotified: toBool(c.nielsenNotified), legacyArchived: toBool(c.legacyArchived), _row:null };
}
function isbnObjToRow(r){
  return [r.isbn, r.format||'', r.assignedToTitleId||'', r.assignedToTitleName||'', fromBool(r.nielsenNotified), fromBool(r.legacyArchived)];
}

// ─── DEFAULT NEW TITLE ───
// Round 7, item 5 — every new title now defaults its Cover Image URL to
// David's real branded "Awaiting Cover" placeholder (yellow bg, AWAITING
// COVER text) committed into this repo, instead of the old blank field that
// fell through to the generic "B" + title-text placeholder box. David can
// overwrite it with a real cover URL at any time via the same Cover Image
// URL field as always.
// Round 10, item 8 — repointed at David's own upload, covers/Awaiting Cover
// - 600.jpg (no leading underscore — he uploaded it himself directly via the
// GitHub website, confirmed live: verified 200 OK / correct byte size on both
// raw.githubusercontent.com and the Pages URL before wiring this in). The old
// covers/_awaiting-cover.jpg stays in the repo untouched, just no longer
// referenced as the default.
const DEFAULT_COVER_PLACEHOLDER='covers/Awaiting Cover - 600.jpg';
function defTitle(o={}){
  const base = {
    id: uid(), title:'', subtitle:'', authors:'', authorLiaison:'David', imprint:'Headpress', status:'Not Scheduled',
    // Round 10, items 1/2 — statusAuto:true means Status is still under this
    // app's automatic control (see applyStatusAutoRules() below); a brand
    // new title always starts here. Flips to false forever the instant
    // David picks a value himself via statusEditSelect/onStatusChange.
    statusAuto:true,
    planningSheet:'', bookBiblePresent:false, lastUpdated:'', blockId:'',
    dates:{releaseBlock:'',softDate:'',streetDate:'',printDate:'',autoPrintDate:false,printStatusOverride:'',releaseNote:''},
    commercial:{isbnPbk:'',isbnHbk:'',isbnEbk:'',_backupIsbnPbkRaw:'',_backupIsbnEbkRaw:'',trimSize:'',pages:'',categoryUK:'',categoryUSA:'',nielsenNotified:false,illustrationsText:'',pagesBreakdown:'',pagesTbc:false,illustrationsTbc:false},
    // Round 11, item 4a (2026-08-11) — pbkUSD kept in the data model (still
    // read/written round-trip) even though its UI field is gone — see the
    // long comment above renderCommercial()'s price rows for why: 9 of 26
    // live titles have real $-price data sitting in this exact key, so it's
    // preserved rather than dropped, same non-destructive precedent as
    // _backupIsbnPbkRaw/_backupIsbnEbkRaw just above.
    price:{pbkGBP:'',pbkUSD:'',ebkUSD:'',hbkGBP:''},
    content:{keywords:'',fullDescription:'',jacketBlurb:'',briefDescription:'',salesHandle:'',sellingPoints:'',sellingPointsUK:'',sellingPointsUSA:'',quotes:'',targetAudience:'',competingTitles:[],competingTitlesLegacy:'',_ctNotMigrated:[]},
    authorInfo:{bio:'',hometown:'',socials:'',otherContributors:'',previousPublications:'',contributorRole:'Author(s)'},
    pipeline:{stages:PIPELINE_STAGES.map(n=>({name:n,status:'Not Started',expectedDate:'',notes:''}))},
    print:{printEstimate:'',scbEbookCoverSpec:'1400px on shortest side / RGB',forLsiNotes:'',printerContacts:PRINTER_DEF.map(p=>Object.assign({},p))},
    publicity:{publicityStatement:'',prContact:'',marketing:'',marketingUK:'',marketingUSA:''},
    toc:{tableOfContents:'',howICameToWriteThis:'',excerpt:''},
    productionNotes:{checklist:PROD_CHECKLIST.map(t=>({text:t,checked:false})),notes:'',proofingNotes:'',typesettingNotes:''},
    futureEdition:{infoAndChanges:'',printReadyFilesStatus:'Not Ready'},
    filesLinks:{links:[]},
    quickNotes:[], promoCalendar:{}, printJobs:pjNormalize({}), poManualNotes:'', originals:{}, dist:Object.assign({},DIST_DEFAULTS),
    imagesFolderLink:'', workingFolderLink:'', coverThumbnailFile:DEFAULT_COVER_PLACEHOLDER, authorBookkeepingLink:'', poTrackerIsbnKey:'', poTrackerTitleOverride:'',
    _row: null
  };
  return Object.assign({}, base, o);
}

// ─── DEV SAMPLE DATA (offline preview only — no sign-in, no network) ───
function loadDevSampleData(){
  devMode = true;
  data = { titles:[
    // Round 4 — 'sample-1' is deliberately left with a dates.releaseBlock
    // value ("2027 Q1") but NO blockId, on purpose: this is the exact
    // migration/backfill edge case flagged in the RELEASE BLOCKS comment
    // above (real live titles can be in this state) — kept unfixed here so
    // the dropdown's "— none —"/Unassigned fallback path actually gets
    // exercised by the smoke test, rather than silently guess-assigning it
    // to a blockId.
    defTitle({id:'sample-1', title:'Beyond Bone Tomahawk', subtitle:'On The Borders And The Brutality Of The Western', authors:'Rich Johnson', status:'In Progress', imprint:'Headpress',
      commercial:Object.assign({},defTitle().commercial,{isbnPbk:'978-1-915316-62-2', isbnEbk:'978-1-915316-63-9'}),
      dates:{releaseBlock:'2027 Q1',softDate:'',streetDate: new Date(Date.now()+45*86400000).toISOString().slice(0,10), printDate:'', autoPrintDate:true},
      imagesFolderLink:'https://onedrive.live.com/example-images-folder', workingFolderLink:'D:\\PROJECTS - BOOKS\\Book_Beyond Bone Tomahawk',
      content:Object.assign({},defTitle().content,{fullDescription:'Sample description for dev preview.'}),
      // Item 6 (Round 3) dev-preview fixtures — two active notes + one
      // already-archived note, so the Active/Archived toggle and the
      // grouped-checkbox behaviour both have something real to exercise
      // without needing a live Sheet.
      quickNotes:[
        {id:'qn-sample-1a', ts:new Date(Date.now()-2*86400000).toISOString(), text:'Chase Rich for the final author photo.', archived:false, archivedTs:''},
        {id:'qn-sample-1b', ts:new Date(Date.now()-1*86400000).toISOString(), text:'Confirm trim size with Marcus before print quote.', archived:false, archivedTs:''},
        {id:'qn-sample-1c', ts:new Date(Date.now()-6*86400000).toISOString(), text:'Old note — already dealt with.', archived:true, archivedTs:new Date(Date.now()-3*86400000).toISOString()}
      ]
    }),
    defTitle({id:'sample-2', title:'Sample Not Scheduled Title', authors:'Jane Author', status:'Not Scheduled', imprint:'Oil On Water Press'}), // Round 16 (2026-08-12) — was 'Oil and Water Press' (wrong name), fixed for consistency
    // Round 10, items 1/2 dev-preview fixture — status still auto-managed
    // (statusAuto:true, the defTitle() default, not overridden here) but its
    // Street Date is already 10 days in the past, so the normalisation pass
    // below (applyStatusAutoRules(), run once per title straight after this
    // data is built) should flip it to 'Complete' the moment dev preview
    // loads — exercises item 2 without needing to wait for a real calendar
    // date to pass.
    defTitle({id:'sample-3', title:'Sample Auto-Complete Title', authors:'Pat Editor', status:'In Progress', imprint:'Headpress',
      dates:{releaseBlock:'',softDate:'',streetDate:new Date(Date.now()-10*86400000).toISOString().slice(0,10), printDate:'', autoPrintDate:false}
    }),
    // Round 44 (2026-09-05), MOCKUP — new dev-preview fixtures exercising
    // the merged Status field's states that had nothing to demo them
    // before this round.
    // sample-4 — pipeline work already started (Contract moved off 'Not
    // Started') but NO dates picked yet. Before this round's
    // computeDayInfo() fix this showed "Not scheduled" in Print Status
    // while the old separate Status field said "In Progress" right next to
    // it — the exact "working in opposition" bug David flagged. Now both
    // read off the one merged Auto branch and agree: "In Progress".
    defTitle({id:'sample-4', title:'Sample Early-Stage Title', authors:'Alex Writer', imprint:'Headpress',
      pipeline:{stages: PIPELINE_STAGES.map((n,i)=>({name:n, status:i===0?'In Progress':'Not Started', expectedDate:'', notes:''}))}
    }),
    // sample-5 — manual 'Print Ready' override, a state that had no
    // dedicated fixture before.
    defTitle({id:'sample-5', title:'Sample Print Ready Title', authors:'Jordan Author', imprint:'Headpress',
      status:'In Progress', statusAuto:false,
      dates:{releaseBlock:'',softDate:'',streetDate:'',printDate:'',autoPrintDate:false,printStatusOverride:'Print Ready'}
    }),
    // sample-6 — manual 'Delayed/On Hold': still a real, live project, just
    // stalled — SHOULD still show the attention ribbon (attention:true).
    defTitle({id:'sample-6', title:'Sample Delayed Title', authors:'Sam Editor', imprint:'Oil On Water Press',
      status:'On Hold/Cancelled', statusAuto:false,
      dates:{releaseBlock:'',softDate:'',streetDate:'',printDate:'',autoPrintDate:false,printStatusOverride:'Delayed/On Hold'}
    }),
    // sample-7 — manual 'Cancelled': the NEW state this round split out
    // from the old combined 'On Hold/Cancelled' — a dead project, should
    // NOT show the attention ribbon (unlike sample-6 above), same
    // "settled, not urgent" treatment as Out of Print.
    defTitle({id:'sample-7', title:'Sample Cancelled Title', authors:'Robin Author', imprint:'Headpress',
      status:'On Hold/Cancelled', statusAuto:false,
      dates:{releaseBlock:'',softDate:'',streetDate:'',printDate:'',autoPrintDate:false,printStatusOverride:'Cancelled'}
    }),
    // sample-8 — manual 'Out of Print': was published, no longer being
    // kept in print. Existed as an override option before this round but
    // had no dev-preview fixture demonstrating it.
    defTitle({id:'sample-8', title:'Sample Out of Print Title', authors:'Casey Writer', imprint:'Headpress',
      status:'Complete', statusAuto:false,
      dates:{releaseBlock:'',softDate:'',streetDate:new Date(Date.now()-400*86400000).toISOString().slice(0,10),printDate:'',autoPrintDate:false,printStatusOverride:'Out of Print'}
    }),
    // 2026-11-17 (Marcus Webb): real-library dev titles so the Final Files + Checks panel previews against the scanner's staging data. Dev preview only, nothing saved.
    defTitle({id:'trashfilm-roadshows', title:'Trashfilm Roadshows', authors:'Johannes Schönherr', status:'In Progress', imprint:'Headpress',
      commercial:Object.assign({},defTitle().commercial,{interior:'Mixed', pages:'268'}), dates:{releaseBlock:'2026-h2',softDate:'',streetDate:'',printDate:'',autoPrintDate:true}}),
    defTitle({id:'sex-murder-art', title:'Sex Murder Art', authors:'Various', status:'In Progress', imprint:'Headpress',
      commercial:Object.assign({},defTitle().commercial,{interior:'Mono', pages:'294'}), dates:{releaseBlock:'2026-h2',softDate:'',streetDate:'',printDate:'',autoPrintDate:true}})
  ], isbns:[
    {isbn:'978-1-909394-11-7', format:'', assignedToTitleId:'', assignedToTitleName:'', nielsenNotified:false, legacyArchived:false, _row:null},
    {isbn:'978-1-909394-12-4', format:'PBK', assignedToTitleId:'', assignedToTitleName:'', nielsenNotified:false, legacyArchived:false, _row:null}
  ], blocks:[
    // Mirrors the real live "Blocks" tab exactly (Marcus Webb's research,
    // 2026-07-27) so dev preview exercises the same shape/values as
    // production, not an arbitrary stand-in set.
    {block_id:'2025-h2', block_name:'2025 (2/2) August-January', sortOrder:1, notes:'provenance note, per-title sourcing'},
    {block_id:'2026-h1', block_name:'2026 (1/2) February-July', sortOrder:2, notes:'provenance note'},
    {block_id:'2026-h2', block_name:'2026 (2/2) August-January', sortOrder:3, notes:'provenance note (incl. harmonised titles)'},
    {block_id:'2027', block_name:'2027', sortOrder:4, notes:'titles on the 2027 year-sheet, no half-year chosen yet'},
    {block_id:'not-yet-assigned', block_name:'Not Yet Assigned', sortOrder:999, notes:'titles genuinely unscheduled'}
  ], codes:[
    // Round 72 — mirrors the live Codes tab's seed row
    {list:'BIC', code:'AP', desc:'Film, TV & Radio', addedBy:'Seed', addedOn:'2026-10-10', _row:2}
  ]};
  // Round 10, item 2 — same load-time normalisation pass loadAllData() runs
  // on real data (see there); saveTitle() no-ops under devMode anyway, but
  // running it here too keeps dev preview's behaviour identical to live.
  data.titles.forEach(t=>{ applyStatusAutoRules(t); });
  document.getElementById('auth-overlay').classList.add('hidden');
  document.getElementById('whoami').textContent = 'DEV PREVIEW — not saving';
  setSyncStatus('none');
  render();
  bphApplyDeepLink(); // Round 94
}

// ─── AUTH / LOAD ───
function doSignIn(){
  const errEl = document.getElementById('auth-error');
  errEl.style.display = 'none';
  const btn = document.getElementById('auth-signin-btn');
  btn.disabled = true; btn.textContent = 'Signing in…';
  try{
    window.BookHubAuth.signIn(
      async () => {
        btn.disabled = false; btn.textContent = 'Sign in with Google';
        // Round 85 — a token can arrive just after a "popup_closed" message: clear it and note it.
        if(errEl.style.display !== 'none'){ errEl.style.display = 'none'; bphErrNote('Signed in after all (token arrived after the message above, ignore it)'); }
        document.getElementById('auth-overlay').classList.add('hidden');
        setWhoami(true);
        // Round 84 — already loaded (this is a re-sign-in after a failed reconnect): keep what's
        // in memory and retry the unsaved edits, as the banner promises. Reloading would drop them.
        if(data.titles.length || data.blocks.length){
          reconnectHide();
          await retryPendingSaves();
        } else {
          await loadAllData();
        }
      },
      (err) => {
        btn.disabled = false; btn.textContent = 'Sign in with Google';
        const m = 'Sign-in failed: ' + (err && err.message ? err.message : (err && err.type) ? err.type : JSON.stringify(err));
        bphErrNote(m);
        errEl.style.display = 'block';
        errEl.innerHTML = esc(m) + ' <button type="button" class="btn-ghost err-copy" onclick="bphCopyErrors(this)">Copy error</button>';
      }
    );
  }catch(e){
    btn.disabled = false; btn.textContent = 'Sign in with Google';
    bphErrNote('Sign-in failed: '+e.message);
    errEl.style.display = 'block';
    errEl.textContent = e.message;
  }
}
// Round 84 — lightweight error log so the exact text can be sent to the team next time.
// Last 20 messages (time + text) in this browser only; never contains a token.
const BPH_ERR_KEY='bph_err_log';
function bphErrLog(){ try{ return JSON.parse(localStorage.getItem(BPH_ERR_KEY)||'[]')||[]; }catch(e){ return []; } }
function bphErrNote(msg){ try{ const l=bphErrLog(); l.push({at:new Date().toISOString(),m:String(msg||'').slice(0,600)}); localStorage.setItem(BPH_ERR_KEY,JSON.stringify(l.slice(-20))); }catch(e){} }
function bphErrText(){ const p=n=>String(n).padStart(2,'0');
  const l=bphErrLog().slice(-8).map(x=>{ const d=new Date(x.at); return (isNaN(d)?x.at:p(d.getDate())+'-'+p(d.getMonth()+1)+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds()))+'  '+x.m; });
  return 'BPH error log (r92, '+navigator.userAgent.replace(/^.*(Chrome\/[\d.]+).*$/,'$1')+')\n'+(l.length?l.join('\n'):'(no errors logged)'); }
function bphCopyErrors(btn){ ctCopyText(bphErrText(),btn,'Error text copied: paste it to Thomas'); }
async function fetchCoreRows(){
  // Round 91: read through AZ (printJobs_json); AS:AY are read but ignored.
  const titleRows = await sheetsGet(CFG.TITLES_SHEET_ID, 'Titles!A2:'+PJ_COL+'2000');
  const isbnRows = await sheetsGet(CFG.TITLES_SHEET_ID, 'ISBNs!A2:F2000');
  // Round 4 — Blocks tab (block_id/block_name/sortOrder/notes).
  const blockRows = await sheetsGet(CFG.TITLES_SHEET_ID, 'Blocks!A2:D200');
  // Round 72 — BIC / BISAC / Thema code lists (Codes tab) and Round 91 lead times.
  // Both optional: if a tab can't be read the titles still load.
  let codeRows = null, leadRows = null;
  try{ codeRows = await sheetsGet(CFG.TITLES_SHEET_ID, 'Codes!A2:E2000'); }catch(e){ console.warn('Codes tab not loaded:', e && e.message); }
  try{ leadRows = await sheetsGet(CFG.TITLES_SHEET_ID, 'PrintSettings!A2:B60'); }catch(e){ console.warn('PrintSettings tab not loaded, using defaults:', e && e.message); }
  return {titleRows, isbnRows, blockRows, codeRows, leadRows};
}
function applyCoreRows(raw){
  const {titleRows, isbnRows, blockRows, codeRows, leadRows} = raw;
  bphKeepUnsavedBeforeReplace(); // Round 118 — nothing typed and unsaved is dropped silently
  data.titles = titleRows
    .map((r,i) => ({r, n:i+2}))
    .filter(x => x.r[0] && x.r[0] !== 'EXAMPLE-DELETE-ME')
    .map(x => titleFromRow(x.r, x.n));
  // Round 10, item 2 — Street Date is a calendar fact, not a user action,
  // so there's no click/onchange handler to hook it onto the way item 1
  // hooks into cycleStage(). Instead it's re-checked here, once per load
  // (covers the normal "David opens the app" case) — any title whose
  // Street Date has passed since it was last opened gets corrected and
  // saved back immediately, same non-override rule as everywhere else
  // (applyStatusAutoRules() no-ops instantly on any title David has
  // manually set Status on).
  data.titles.forEach(t=>{ if(applyStatusAutoRules(t)) saveTitle(t.id); });
  data.isbns = isbnRows.map((r,i) => { const o = isbnRowToObj(r); o._row = i+2; bphHide(o,'_base',r.slice()); return o; });
  data.blocks = blockRows.map((r,i)=>({r, n:i+2})).filter(x=>x.r[0]).map(({r,n})=>({
    block_id: r[0]||'', block_name: r[1]||r[0]||'',
    sortOrder: (r[2]!==undefined && r[2]!=='') ? Number(r[2]) : 999,
    notes: r[3]||'',
    // 2026-08-20 round, item 4 — real Sheets-row delete for an empty block
    // (see "MANAGE RELEASE BLOCKS" section below) needs the 1-indexed sheet row.
    _row: n
  }));
  data.codes = codeRows ? codeRowsToObjs(codeRows) : [];
  applyPrintRows(leadRows);
  bphRawRest = JSON.stringify([blockRows, codeRows, leadRows]);
}
// The Xero PO cache answers after the titles; redraw the views that depend on it.
function bphXeroRedraw(){
  // Round 91 — the card ribbon needs PO numbers from the Xero cache. Until it
  // answers, no ribbon fires (never a false alarm); then the current view
  // redraws once with the real state.
  // Round 117 — "Print ordered" also needs the cache, so the title page's status
  // spots and the Progress Report redraw too.
  loadXeroPoCache().then(()=>{ if(view==='titles') renderTitles(); else if(view==='detail' && selectedId){ pjFillDetail(selectedId); updateDaysDisplay(selectedId); updateSectionHeaders(selectedId); } else if(view==='report') renderReport(); trkRenderSide(TRK_VIEWS.includes(view)); }).catch(e=>console.warn('Xero cache not loaded for ribbons:', e && e.message));
}
async function loadAllData(){
  setSyncStatus('saving'); // reused as "loading" visual — amber pulsing dot
  try{
    applyCoreRows(await fetchCoreRows());
    setSyncStatus('saved');
    bphLoadedNow(); // Round 118 — "Data loaded HH:MM" in the footer
    render();
    bphApplyDeepLink(); // Round 94 — #title=…[&section=print-checks] waits for the titles
    bphXeroRedraw();
  }catch(e){
    setSyncStatus('error');
    if(isAuthFailure(e)){ showReconnect('Could not load data: signed out / token expired. Click Reconnect.'); console.error(e); return; }
    showReconnect('Could not load data: ' + e.message + ' — if this is a 403, ask David to share the Sheet with your Google account.');
    console.error(e);
  }
}

// `authFailure` (default true) controls whether the banner's Reconnect
// button is shown — no point offering it for a non-auth error (e.g. a 403
// "not shared with you" or a genuine network outage) where retrying the
// same request will just fail the same way again.
let lastReconnect={m:'',n:0,at:0};
function showReconnect(msg, authFailure){
  bphErrNote(msg);
  // Round 84 — the same message again within a minute says so, instead of silently re-showing.
  const now=Date.now();
  if(msg===lastReconnect.m && now-lastReconnect.at<60000 && reconnectOn) lastReconnect.n++; else lastReconnect={m:msg,n:1,at:now};
  lastReconnect.at=now;
  document.getElementById('reconnect-msg').textContent = msg + (lastReconnect.n>1?' (×'+lastReconnect.n+')':'');
  const btn = document.getElementById('reconnect-retry-btn');
  if(btn) btn.style.display = (authFailure===false) ? 'none' : '';
  reconnectOn = true; bphBannerSync();
  // Round 53 (2026-09-10) — a genuine auth failure (token/session lost) is
  // the one real "not signed in" state that can surface mid-session; flip
  // the header pill to match rather than leaving it saying "Signed in"
  // while the reconnect banner disagrees right below it. A non-auth error
  // (network/403) isn't actually a sign-in problem, so it's left alone.
  if(authFailure!==false) setWhoami(false);
}
function setSyncStatus(s){
  syncStatus = s;
  ['sync-dot','footer-sync-dot'].forEach(id=>{ const el=document.getElementById(id); if(el) el.className='sync-dot '+s; });
}
// Round 53 (2026-09-10, David feedback on the Promo Calendar mockup) —
// higher-contrast signed-in/not-signed-in pill (see .who-pill/.who-signed/
// .who-notsigned in index.html) replacing the old flat #whoami text, which
// never actually changed colour between states.
function setWhoami(signedIn){
  const el=document.getElementById('whoami');if(!el)return;
  el.textContent = signedIn ? 'Signed in' : 'Not signed in';
  el.classList.toggle('who-signed', !!signedIn);
  el.classList.toggle('who-notsigned', !signedIn);
}

// ─── SAVE (debounced full-row rewrite, mirrors headpress.html's debounced-save pattern) ───
// 2026-08-11 (Marcus Webb, David's batch) — ROOT CAUSE FIX for the
// data-loss bug flagged the same day as the token-refresh incident: this
// used to key off ONE shared `saveTimer` variable for every title. Editing
// title A, then switching to title B within the 1s debounce window,
// cleared A's timer via clearTimeout(saveTimer) and replaced it with B's —
// A's edit stayed correct in memory (and in pendingSaveTitleIds) but its
// setTimeout callback had been silently cancelled, so saveTitle(A) would
// never actually run unless David happened to reopen title A later or a
// reconnect triggered retryPendingSaves(). That's a real, silent,
// indefinite loss — not just a delay. Fixed at the root by giving every
// title its OWN debounce timer (saveTimers, keyed by titleId) so switching
// titles can never cancel a different title's pending save again.
let saveTimers = {}; // titleId -> setTimeout id
function debouncedSave(titleId){
  if(devMode) return; // preview only, never writes
  pendingSaveTitleIds.add(titleId);
  clearTimeout(saveTimers[titleId]);
  saveTimers[titleId] = setTimeout(()=>{ delete saveTimers[titleId]; saveTitle(titleId); }, 1000);
}
// Belt-and-braces on top of the per-title-timer fix above: if the title
// David is actively navigating AWAY from still has a live, not-yet-fired
// debounce timer (i.e. he edited a field in the last <1s and is now
// switching titles/views before it would have fired on its own), save it
// immediately instead of waiting — so there's never a live pending edit
// sitting only in a timer that a stray reload/crash could still catch
// between now and 1s from now. Called from every gotoX() navigation
// function below. Safe to call on a title with nothing pending (no-op).
function flushPendingSave(titleId){
  if(!titleId) return;
  if(saveTimers[titleId]){
    clearTimeout(saveTimers[titleId]);
    delete saveTimers[titleId];
    saveTitle(titleId);
  }
}
// Round 118 — saves for one title (or ISBN) run one at a time, and each one first
// re-reads that row: if someone else changed it since BPH read it, nothing is
// written and what was typed is kept on screen (bphBlockTitle).
const saveChains = {};
let bphWrites = 0; // writes in progress (a re-read on return waits for them)
function saveTitle(titleId){
  if(devMode) return Promise.resolve(); // preview only, never writes — guarded here too since
                       // confirmAddTitle() calls saveTitle() directly rather
                       // than via the debounced path.
  bphWrites++;
  const run = (saveChains[titleId]||Promise.resolve()).then(()=>saveTitleNow(titleId)).finally(()=>{ bphWrites--; });
  saveChains[titleId] = run.catch(()=>{});
  return run;
}
async function saveTitleNow(titleId){
  const t = getTitle(titleId); if(!t) return;
  // 2026-09-02 incident guard — see _hadTitleOnLoad comment in rowToTitle().
  // "Is This Real?" had its Title/Subtitle/Author silently blanked in
  // memory (root cause not conclusively identified — a full-codebase search
  // found no keydown/keyup/keypress listener anywhere in this app that
  // touches these fields, so it was NOT a mis-scoped keyboard-shortcut
  // handler as first suspected; whatever cleared them did so outside this
  // app's own event-handling code) and the blank state was then persisted
  // to the Sheet on the very next debounced save, overwriting the real
  // values with no warning. Regardless of what clears it in memory, this
  // refuses to let that transition ever reach the Sheet again: a title that
  // loaded with a real Title never has that Title (or Subtitle/Author)
  // saved blank without a human explicitly re-confirming. This is a save-
  // path safety net, not a fix for whatever the original trigger was.
  if(t._row && t._hadTitleOnLoad && !((t.title||'').trim())){
    pendingSaveTitleIds.add(titleId); // keep flagged — this is NOT saved
    setSyncStatus('error');
    showReconnect('Save blocked for "'+(t.id||titleId)+'": Title (and possibly Subtitle/Author) would be saved BLANK, but this title had a real Title on load. Nothing was written to the Sheet — retype the Title to clear this warning and save normally. If you meant to blank it, edit it once more with the value you want, then it will save.', false);
    console.error('saveTitle: refused to persist blank Title over a previously-populated row for', titleId, t);
    return;
  }
  setSyncStatus('saving');
  try{
    if(t._row){
      const now = await locateTitleRow(t);
      if(!now || !bphRowUnchanged(t, now)){ bphBlockTitle(t, now); return; }
    }
    const sent = bphClone(t), row = titleToRow(t);
    // Round 91 — To the Printer data, own cell (AZ), only once it holds something.
    const pjJson = JSON.stringify(pjNormalize(t.printJobs||{}));
    const wantPj = (t._pjSaved!==pjJson) && (pjHasData(t) || t._pjSaved);
    const attempt = row.slice(); if(wantPj) attempt[PJ_COL_INDEX] = pjJson;
    bphHide(t,'_attempt',attempt); // lets a save whose reply was lost be recognised as our own
    if(t._row){
      const res = await sheetsPut(CFG.TITLES_SHEET_ID, 'Titles!A'+t._row+':'+TITLE_RANGE_LAST_COL+t._row, row, true);
      await bphAdoptCells(t, 0, TITLE_COLS.length, ((res&&res.updatedData&&res.updatedData.values)||[])[0]);
    } else {
      const echo = {};
      const assignedRow = await sheetsAppend(CFG.TITLES_SHEET_ID, 'Titles', row, echo);
      if(assignedRow){ t._row = assignedRow; bphHide(t,'_base',[]); await bphAdoptCells(t, 0, TITLE_COLS.length, echo.values); }
    }
    if(t._row && wantPj){
      const res = await sheetsPut(CFG.TITLES_SHEET_ID, 'Titles!'+PJ_COL+t._row, [pjJson], true);
      const v = ((res&&res.updatedData&&res.updatedData.values)||[])[0];
      t._base[PJ_COL_INDEX] = v ? v[0] : pjJson;
      t._pjSaved = pjJson;
    }
    bphHide(t,'_baseObj',sent);
    if(!saveTimers[titleId]) pendingSaveTitleIds.delete(titleId);
    bphUnsavedDrop('title:'+titleId);
    setSyncStatus('saved');
    document.getElementById('footer-last-saved').textContent = 'Saved '+new Date().toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
  }catch(e){
    // NOTE: titleId deliberately stays in pendingSaveTitleIds here — the
    // edit is safe in memory (t already holds it) and will be retried
    // automatically the moment reconnect succeeds (see onReconnectClick).
    pendingSaveTitleIds.add(titleId);
    setSyncStatus('error');
    const auth = isAuthFailure(e);
    showReconnect(
      auth
        ? 'Save failed: signed out / token expired. Your edits are kept — click Reconnect to sign back in and save them.'
        : 'Save failed: '+e.message,
      auth
    );
    console.error(e);
    // Round 118 — Google busy: try this title again by itself shortly.
    if(/\b(429|5\d\d)\b/.test(e.message||'')) setTimeout(()=>{ if(pendingSaveTitleIds.has(titleId) && !saveTimers[titleId] && !bphUnsaved['title:'+titleId]) saveTitle(titleId); }, 20000);
  }
}
const isbnChains = {};
function saveIsbn(rec){
  if(devMode) return Promise.resolve();
  bphWrites++;
  const run = (isbnChains[rec.isbn]||Promise.resolve()).then(()=>saveIsbnNow(rec)).finally(()=>{ bphWrites--; });
  isbnChains[rec.isbn] = run.catch(()=>{});
  return run;
}
async function saveIsbnNow(rec){
  try{
    if(rec._row){
      const now = await locateIsbnRow(rec);
      if(!now || !bphIsbnUnchanged(rec, now)){ bphBlockIsbn(rec, now); return; }
    }
    const row = isbnObjToRow(rec);
    bphHide(rec,'_attempt',row.slice());
    if(rec._row){
      const res = await sheetsPut(CFG.TITLES_SHEET_ID, 'ISBNs!A'+rec._row+':F'+rec._row, row, true);
      bphHide(rec,'_base',((res&&res.updatedData&&res.updatedData.values)||[])[0]||row);
    } else {
      const echo = {};
      const assignedRow = await sheetsAppend(CFG.TITLES_SHEET_ID, 'ISBNs', row, echo);
      if(assignedRow){ rec._row = assignedRow; bphHide(rec,'_base',echo.values||row); }
    }
    bphUnsavedDrop('isbn:'+rec.isbn);
  }catch(e){
    const auth = isAuthFailure(e);
    showReconnect(auth ? 'ISBN save failed: signed out / token expired. Click Reconnect and try again.' : 'ISBN save failed: '+e.message, auth);
    console.error(e);
  }
}
// 2026-08-11 (Marcus Webb) — the reconnect banner's "Reconnect" button.
// Tries a silent reconnect first (no popup, works as long as David's
// underlying Google browser session is still alive — the common case);
// only falls back to the interactive "Sign in with Google" overlay if that
// genuinely fails. Either way, the moment we're signed in again, every
// title with an unsaved edit (pendingSaveTitleIds) gets its save retried
// automatically — David doesn't have to touch each field again.
function onReconnectClick(){
  const btn = document.getElementById('reconnect-retry-btn');
  if(btn){ btn.disabled = true; btn.textContent = 'Reconnecting…'; }
  window.BookHubAuth.reconnect(
    async () => {
      if(btn){ btn.disabled = false; btn.textContent = 'Reconnect'; }
      reconnectHide();
      setWhoami(true);
      if(!data.titles.length && !data.blocks.length){
        await loadAllData(); // initial load itself failed — retry it now we're reconnected
      } else {
        await retryPendingSaves();
      }
    },
    () => {
      if(btn){ btn.disabled = false; btn.textContent = 'Reconnect'; }
      // Silent reconnect failed (e.g. the Google session itself is gone) —
      // surface the normal interactive sign-in overlay instead of forcing a
      // page reload, so pendingSaveTitleIds / in-memory edits survive.
      document.getElementById('reconnect-msg').textContent =
        'Could not reconnect silently — please sign in again below. Your unsaved edits are kept and will save automatically once you do.';
      const errEl = document.getElementById('auth-error');
      if(errEl){ errEl.style.display = 'none'; }
      document.getElementById('auth-overlay').classList.remove('hidden');
    }
  );
}
// Retries every title currently believed unsaved. Safe to call any time —
// saveTitle() no-ops harmlessly if a title is already gone/renamed, and
// re-saving a title that actually did succeed just writes the same row
// again (idempotent, no duplicate rows: sheetsPut/Append key off t._row).
async function retryPendingSaves(){
  const ids = Array.from(pendingSaveTitleIds);
  for(const id of ids){ await saveTitle(id); }
}
// Cheap last-resort safety net for the exact failure mode that caused the
// 2026-08-11 incident (David reloading/closing the tab while a save was
// still stuck failed, discarding in-memory-only edits): if anything is
// still unsaved, the browser shows its native "leave site?" confirmation.
window.addEventListener('beforeunload', function(e){
  if(pendingSaveTitleIds.size > 0){
    e.preventDefault();
    e.returnValue = '';
    return '';
  }
});

// ─── ROUND 118 (01-12-2026) — CHECK BEFORE SAVE + "DATA LOADED" ───
// Why: BPH reads the Sheet when it loads; a save rewrites the whole title row.
// A tab open since the morning could put old values back over newer ones.
// Each title / ISBN object keeps (hidden, never saved) the Sheet row as read
// (_base) and the object as it then was (_baseObj, to list what was typed).
function bphHide(o,k,v){ Object.defineProperty(o,k,{value:v,writable:true,configurable:true,enumerable:false}); }
function bphClone(o){ return JSON.parse(JSON.stringify(o)); }
function colLetter(i){ let s=''; for(i=i+1;i>0;i=Math.floor((i-1)/26)) s=String.fromCharCode(65+(i-1)%26)+s; return s; }
function titleFromRow(r, rowNo){
  const t = rowToTitle(r); t._row = rowNo;
  if(r[PJ_COL_INDEX]) t._pjSaved = JSON.stringify(t.printJobs);
  bphHide(t,'_base',r.slice()); bphHide(t,'_baseObj',bphClone(t));
  return t;
}
async function bphCheckRead(range){
  try{ return await sheetsGet(CFG.TITLES_SHEET_ID, range); }
  catch(e){ if(!/^Sheets GET (429|5\d\d)\b/.test(e.message||'')) throw e; await new Promise(r=>setTimeout(r,4000)); return sheetsGet(CFG.TITLES_SHEET_ID, range); }
}
// The title's row as it is now; follows it if rows have moved. null = gone from the Sheet.
async function locateTitleRow(t){
  const read = async n => (await bphCheckRead('Titles!A'+n+':'+PJ_COL+n))[0] || [];
  let row = await read(t._row);
  if(String(row[0]||'')===t.id) return row;
  const ids = await bphCheckRead('Titles!A2:A2000'), i = ids.findIndex(r=>r[0]===t.id);
  if(i<0) return null;
  t._row = i+2; return read(t._row);
}
async function locateIsbnRow(rec){
  const read = async n => (await bphCheckRead('ISBNs!A'+n+':F'+n))[0] || [];
  let row = await read(rec._row);
  if(String(row[0]||'')===rec.isbn) return row;
  const ids = await bphCheckRead('ISBNs!A2:A2000'), i = ids.findIndex(r=>r[0]===rec.isbn);
  if(i<0) return null;
  rec._row = i+2; return read(rec._row);
}

// ── Comparing ──
const BPH_COLS = [...TITLE_COLS.keys(), PJ_COL_INDEX]; // the only cells BPH writes
const BPH_COL_LABEL = {title:'Title', subtitle:'Subtitle', author:'Author', authorLiaison:'Author liaison', imprint:'Imprint', status:'Status', streetDate:'Street date', softDate:'Soft date', printDate:'Print date', pages:'Pages', trim:'Trim size', keywords:'Keywords', blockId:'Release block',
  price_json:'Price', production_json:'Pipeline', publicity_json:'Publicity', editorial_json:'Content', authorInfo_json:'Author info', productionNotes_json:'Notes and dates', printerContacts_json:'Printer contacts', filesLinks_json:'Links', quickNotes_json:'Quick Note', promoCalendar_json:'Promo calendar'};
const BPH_PLAIN_IGNORE = new Set(['lastUpdated']);          // a time stamp alone is not a change
const BPH_MINE_IGNORE = new Set(['lastUpdated','contract','poTrackerIsbnKey']); // filled in by BPH itself
function bphJsonDiff(a,b,path,out,skipOrig){
  if(JSON.stringify(a)===JSON.stringify(b)) return;
  const isO = v => !!v && typeof v==='object' && !Array.isArray(v);
  if(Array.isArray(a) || Array.isArray(b)){
    const A = Array.isArray(a)?a:[], B = Array.isArray(b)?b:[];
    const keyOf = x => isO(x) ? (x.stage||x.item||x.id||x.title||x.name||null) : null;
    if(A.concat(B).every(x=>keyOf(x)!==null)){
      const ka = new Map(A.map(x=>[keyOf(x),x])), kb = new Map(B.map(x=>[keyOf(x),x]));
      new Set([...ka.keys(),...kb.keys()]).forEach(k=>{
        const x = kb.get(k)||ka.get(k), name = x.id===k ? String(x.text||x.name||x.title||'entry').slice(0,40) : k;
        if(!kb.has(k)) out.push([path.concat(name),'(removed)']); else bphJsonDiff(ka.get(k)||{}, kb.get(k), path.concat(name), out, skipOrig);
      });
      return;
    }
    out.push([path,b]); return;
  }
  if((isO(a)||a===undefined) && (isO(b)||b===undefined)){
    new Set([...Object.keys(a||{}), ...Object.keys(b||{})]).forEach(k=>{
      if((skipOrig && k==='_orig') || k==='id' || k==='ts') return;
      bphJsonDiff((a||{})[k], (b||{})[k], path.concat(k), out, skipOrig);
    });
    return;
  }
  if((a===undefined||a==='') && (b===undefined||b==='')) return;
  out.push([path,b]);
}
function bphRowChanges(a, b, mine){
  const out = [], skip = mine ? BPH_MINE_IGNORE : BPH_PLAIN_IGNORE;
  BPH_COLS.forEach(i=>{
    const x = String((a||[])[i]??''), y = String((b||[])[i]??''); if(x===y) return;
    const col = i===PJ_COL_INDEX ? 'printJobs_json' : TITLE_COLS[i]; if(skip.has(col)) return;
    const label = i===PJ_COL_INDEX ? 'To the Printer' : (BPH_COL_LABEL[col]||col);
    if(/_json$/.test(col)) bphJsonDiff(safeJson(x,undefined), safeJson(y,undefined), [label], out, !!mine);
    else out.push([[label], y]);
  });
  return out;
}
function bphRowUnchanged(t, now){
  if(!t._base) return false;
  if(!bphRowChanges(t._base, now).length) return true;
  // Our own earlier save whose reply never arrived: every differing cell is what we sent.
  const sent = t._attempt;
  return !!sent && BPH_COLS.every(i=>{ const n=String(now[i]??''); return n===String(t._base[i]??'') || n===String(sent[i]??''); });
}
// After a write, the Sheet's own copy of what it stored becomes the new baseline.
async function bphAdoptCells(t, from, count, values){
  let v = values;
  if(!v) v = ((await bphCheckRead('Titles!A'+t._row+':'+PJ_COL+t._row))[0]||[]).slice(from, from+count);
  if(!t._base) bphHide(t,'_base',[]);
  for(let i=0;i<count;i++) t._base[from+i] = v[i]??'';
}
function bphFullRow(t){ const r = titleToRow(t); r[PJ_COL_INDEX] = JSON.stringify(pjNormalize(t.printJobs||{})); return r; }
function bphText(v){
  if(v===undefined || v===null || v==='') return '(blank)';
  if(typeof v!=='string') return typeof v==='object' ? JSON.stringify(v) : String(v);
  if(!/<[a-z\/][^>]*>/i.test(v)) return v;
  const d = new DOMParser().parseFromString(v.replace(/<\/(p|li|div|h\d)>|<br\s*\/?>/gi,'$&\n'),'text/html');
  return d.body.textContent.trim();
}
// What was typed in this tab and is not in the Sheet, one line per field.
function bphMyChanges(t){
  const was = t._baseObj ? bphFullRow(bphClone(t._baseObj)) : [];
  return bphRowChanges(was, bphFullRow(bphClone(t)), true).map(([p,v])=>p.join(' > ')+': '+bphText(v));
}

// ── "Not saved" entries: kept on screen, and in this browser, until Done ──
const BPH_UNSAVED_KEY = 'bph-unsaved-entries';
let bphUnsaved = {}, bphUnsavedHidden = false, reconnectOn = false;
try{ bphUnsaved = JSON.parse(localStorage.getItem(BPH_UNSAVED_KEY)||'{}') || {}; }catch(e){ bphUnsaved = {}; }
function bphUnsavedPersist(){ try{ localStorage.setItem(BPH_UNSAVED_KEY, JSON.stringify(bphUnsaved)); }catch(e){} }
// An entry from before a reload is no longer "live": file it so a new one can't replace it.
function bphUnsavedArchive(key){ const e = bphUnsaved[key]; if(!e || e.reloaded) return; delete bphUnsaved[key]; e.reloaded = true; bphUnsaved[key+'#'+Date.now()] = e; }
Object.keys(bphUnsaved).forEach(bphUnsavedArchive); bphUnsavedPersist();
function bphUnsavedSet(key, entry){ bphUnsaved[key] = entry; bphUnsavedHidden = false; bphUnsavedPersist(); bphBannerSync(); bphFooter(); }
function bphUnsavedDrop(key){ if(!bphUnsaved[key]) return; delete bphUnsaved[key]; bphUnsavedPersist(); bphBannerSync(); bphFooter(); }
function bphBlockTitle(t, now){
  pendingSaveTitleIds.add(t.id); setSyncStatus('error');
  const where = now ? [...new Set(bphRowChanges(t._base, now).map(([p])=>p.slice(0,2).join(' > ')))] : [];
  bphUnsavedSet('title:'+t.id, {kind:'title', id:t.id, name:t.title||t.id, since:bphStamp(dataLoadedAt), gone:!now, where, mine:bphMyChanges(t), reloaded:false});
}
function bphIsbnUnchanged(rec, now){
  const same = (a,b) => !!a && !!b && JSON.stringify(isbnRowToObj(a))===JSON.stringify(isbnRowToObj(b));
  return same(rec._base, now) || same(rec._attempt, now);
}
function bphIsbnLines(rec){ return ['ISBN: '+rec.isbn, 'Format: '+bphText(rec.format), 'Assigned to: '+bphText(rec.assignedToTitleName), 'Nielsen notified: '+(rec.nielsenNotified?'Yes':'No'), 'Archived: '+(rec.legacyArchived?'Yes':'No')]; }
function bphBlockIsbn(rec, now){
  setSyncStatus('error');
  const there = now ? isbnRowToObj(now) : null;
  bphUnsavedSet('isbn:'+rec.isbn, {kind:'isbn', id:rec.isbn, name:'ISBN '+rec.isbn, since:bphStamp(dataLoadedAt), gone:!now,
    where: there ? ['now assigned to: '+(there.assignedToTitleName||'nobody')] : [], mine:bphIsbnLines(rec).concat(rec.assignedToTitleName?'(Check the ISBN box on "'+rec.assignedToTitleName+'" too.)':[]), reloaded:false});
}
// A full re-read is about to replace the objects in memory: keep anything unsaved.
function bphKeepUnsavedBeforeReplace(){
  [...pendingSaveTitleIds].forEach(id=>{
    const t = getTitle(id);
    if(t){ const mine = bphMyChanges(t); if(mine.length) bphUnsaved['title:'+id] = Object.assign({kind:'title', id, name:t.title||id, since:bphStamp(dataLoadedAt), where:[]}, bphUnsaved['title:'+id]||{}, {mine, reloaded:false}); }
    clearTimeout(saveTimers[id]); delete saveTimers[id]; pendingSaveTitleIds.delete(id);
  });
  Object.keys(bphUnsaved).forEach(bphUnsavedArchive); bphUnsavedPersist(); bphBannerSync();
}
function bphBannerSync(){
  const b = document.getElementById('reconnect-banner'); if(!b) return;
  const keys = Object.keys(bphUnsaved), showBox = keys.length>0 && !bphUnsavedHidden;
  document.getElementById('reconnect-row').style.display = reconnectOn ? '' : 'none';
  const box = document.getElementById('conflict-box');
  box.innerHTML = showBox ? keys.map(k=>{
    const e = bphUnsaved[k], q = '“'+esc(e.name)+'”';
    const head = e.reloaded ? `<b>Not saved:</b> your entry for ${q}. Redo it if still wanted.`
      : (e.gone ? `<b>Not saved:</b> ${q} is no longer in the Sheet.` : `<b>Not saved:</b> ${q} has changed since ${esc(e.since)}. Reload it first.`);
    const where = !e.reloaded && e.where && e.where.length ? `<div class="cf-sub">Changed elsewhere: ${esc(e.where.join(' · '))}</div>` : '';
    const text = (e.mine||[]).join('\n') || '(nothing typed: BPH tried to update this by itself)';
    return `<div class="cf-item"><div class="cf-head">${head}</div>${where}<div class="cf-sub">What you entered (kept here):</div>
      <textarea class="cf-text" readonly rows="${Math.min(6,Math.max(2,text.split('\n').length))}">${esc(text)}</textarea>
      <div class="cf-btns"><button type="button" class="btn-ghost" data-k="${esc(k)}" onclick="bphCopyEntry(this)">Copy my entry</button>${e.reloaded
        ? `<button type="button" class="btn-ghost" data-k="${esc(k)}" onclick="bphUnsavedDrop(this.dataset.k)">Done, remove this</button>`
        : `<button type="button" class="btn-ghost cf-main" data-k="${esc(k)}" onclick="bphReloadEntry(this)">${e.kind==='isbn'?'Reload this ISBN':'Reload this title'}</button><button type="button" class="btn-ghost" onclick="bphHideUnsaved()">Hide</button>`}</div></div>`;
  }).join('') : '';
  b.classList.toggle('hidden', !reconnectOn && !showBox);
}
function reconnectHide(){ reconnectOn = false; bphBannerSync(); }
function bphHideUnsaved(){ bphUnsavedHidden = true; bphBannerSync(); bphFooter(); }
function bphCopyEntry(btn){ const e = bphUnsaved[btn.dataset.k]; if(e) ctCopyText(e.name+'\n'+(e.mine||[]).join('\n'), btn, 'Your entry is copied'); }
async function bphReloadEntry(btn){
  const key = btn.dataset.k, e = bphUnsaved[key]; if(!e) return;
  btn.disabled = true; btn.textContent = 'Reloading…';
  try{
    if(e.kind==='title'){
      await saveChains[e.id];
      const t = getTitle(e.id);
      if(t){
        const row = await locateTitleRow(t);
        e.mine = bphMyChanges(t); // include anything typed since the warning
        clearTimeout(saveTimers[e.id]); delete saveTimers[e.id]; pendingSaveTitleIds.delete(e.id);
        if(row) data.titles[data.titles.indexOf(t)] = titleFromRow(row, t._row);
        else data.titles = data.titles.filter(x=>x!==t);
      }
    } else {
      const rec = data.isbns.find(r=>r.isbn===e.id);
      if(rec){ const row = await locateIsbnRow(rec); if(row){ Object.assign(rec, isbnRowToObj(row), {_row:rec._row}); bphHide(rec,'_base',row.slice()); } else data.isbns = data.isbns.filter(x=>x!==rec); }
    }
    bphUnsavedArchive(key); bphUnsavedPersist(); setSyncStatus(pendingSaveTitleIds.size?'error':'saved');
    bphRedrawKeepingPlace(); bphBannerSync(); bphFooter();
  }catch(err){
    btn.disabled = false; btn.textContent = 'Try reload again';
    showReconnect('Could not reload: '+(err.message||err)+' Your entry is still below.', isAuthFailure(err));
  }
}

// ── "Data loaded HH:MM" in the footer, and a re-read on return to the tab ──
const BPH_MIN_GAP = 60000; // at most one re-read a minute
let dataLoadedAt = null, bphLastReadAt = 0, bphRawRest = '', bphRefreshing = false, bphFootNote = '', bphFootKind = '';
function bphStamp(d){
  if(!d) return 'BPH read it';
  const p = n => String(n).padStart(2,'0'), t = p(d.getHours())+':'+p(d.getMinutes());
  return d.toDateString()===new Date().toDateString() ? t : p(d.getDate())+'-'+p(d.getMonth()+1)+' '+t;
}
function bphFooter(){
  const el = document.getElementById('footer-sync-label'); if(!el || !dataLoadedAt) return;
  const n = Object.values(bphUnsaved).filter(e=>!e.reloaded).length, kept = Object.keys(bphUnsaved).length;
  let note = bphFootNote, kind = bphFootKind;
  if(n){ note = n+(n===1?' change':' changes')+' not saved: click to see'; kind = 'act'; }
  else if(kept && bphUnsavedHidden){ note = 'unsaved entry kept: click to see'; kind = 'act'; }
  el.className = kind ? 'dl-'+kind : '';
  el.innerHTML = 'Data loaded <b>'+bphStamp(dataLoadedAt)+'</b>' + (note ? ' &middot; <span>'+note+'</span>' : '');
}
function bphNote(note, kind){ bphFootNote = note||''; bphFootKind = kind||''; bphFooter(); }
function bphLoadedNow(note, kind){ dataLoadedAt = new Date(); bphLastReadAt = Date.now(); bphNote(note, kind); bphBannerSync(); }
// Typed into a box that only acts on a button press: redrawing would lose it.
const bphTypedIn = new Set();
document.addEventListener('input', e=>{
  const el = e.target;
  if(el && el.matches && el.matches('textarea,input[type=text],input:not([type]),[contenteditable]') && el.closest('#main')
     && !['oninput','onchange','onblur','onkeyup'].some(a=>el.getAttribute(a))) bphTypedIn.add(el);
}, true);
// Reasons never to redraw: anything that could be lost.
function bphHoldReason(){
  if(pendingSaveTitleIds.size || Object.keys(saveTimers).length || bphWrites>0
     || (typeof pqPend!=='undefined' && pqPend.size) || (typeof pdPend!=='undefined' && pdPend.size)) return 'a change is not saved yet';
  if(document.querySelector('.modal-overlay:not(.hidden),#quick-note-panel:not(.hidden),#auth-overlay:not(.hidden)')) return 'a form is open';
  const a = document.activeElement;
  if(a && (a.isContentEditable || a.matches('input,textarea,select'))) return 'you are in a field';
  for(const el of bphTypedIn){ if(!el.isConnected) bphTypedIn.delete(el); else if(String(el.value??el.textContent).trim()) return 'you have typed something not yet added'; }
  return '';
}
function bphHeld(why){ bphNote('not refreshed, '+why+(why==='a form is open' ? ': click after closing it' : ': click to refresh'), 'act'); }
function bphCoreChanged(raw){
  const rows = raw.titleRows.filter(r=>r[0] && r[0]!=='EXAMPLE-DELETE-ME');
  if(rows.length!==data.titles.length) return true;
  if(rows.some((r,i)=>{ const t=data.titles[i]; return r[0]!==t.id || !t._base || bphRowChanges(t._base, r).length; })) return true;
  if(raw.isbnRows.length!==data.isbns.length || raw.isbnRows.some((r,i)=>{ const c=data.isbns[i]; return !c._base || JSON.stringify(isbnRowToObj(r))!==JSON.stringify(isbnRowToObj(c._base)); })) return true;
  return JSON.stringify([raw.blockRows, raw.codeRows, raw.leadRows])!==bphRawRest;
}
function bphRedrawKeepingPlace(){ const y = window.scrollY; poTrackerLoadedFor = {}; render(); window.scrollTo(0,y); }
async function bphRefresh(byClick){
  if(isPopoutReport || devMode || bphRefreshing || !dataLoadedAt) return; // the report pop-out stays manual
  if(byClick){ // finish any waiting save first
    Object.keys(saveTimers).forEach(flushPendingSave);
    for(let i=0; i<50 && bphWrites>0; i++) await new Promise(r=>setTimeout(r,100));
  }
  if(!byClick && Date.now()-bphLastReadAt < BPH_MIN_GAP) return;
  if(!navigator.onLine){ bphNote('offline, not refreshed','warn'); return; }
  // No Google sign-in call without a click (r111: it can leave empty sign-in windows behind).
  if(!window.BookHubAuth.hasTimeLeft()){
    if(!byClick){ bphNote('sign-in expired: click to refresh','act'); return; }
    try{ await new Promise((ok,no)=>window.BookHubAuth.reconnect(ok,no)); reconnectHide(); setWhoami(true); }
    catch(e){ showReconnect('Not refreshed: sign-in expired. Click Reconnect.', true); return; }
  }
  const why = bphHoldReason(); if(why){ bphHeld(why); return; }
  bphRefreshing = true; bphLastReadAt = Date.now(); setSyncStatus('saving'); bphNote('checking…');
  try{
    const raw = await fetchCoreRows();
    const late = bphHoldReason(); // typing may have started while we were reading
    if(late){ setSyncStatus('saved'); bphHeld(late); return; }
    if(!bphCoreChanged(raw)){ setSyncStatus('saved'); bphLoadedNow(); return; }
    applyCoreRows(raw); setSyncStatus('saved'); bphRedrawKeepingPlace(); bphXeroRedraw(); bphLoadedNow('page updated','ok');
  }catch(e){ setSyncStatus('saved'); bphNote('could not refresh: click to try again','act'); console.warn('Refresh on return failed:', e && e.message); }
  finally{ bphRefreshing = false; }
}
document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState==='visible') bphRefresh(false); });
window.addEventListener('focus', ()=>bphRefresh(false));
window.addEventListener('online', ()=>bphRefresh(false));
document.addEventListener('DOMContentLoaded', ()=>{
  const el = document.getElementById('footer-sync-label');
  if(el) el.addEventListener('click', ()=>{
    if(Object.keys(bphUnsaved).length && el.classList.contains('dl-act') && /see$/.test(el.textContent)){ bphUnsavedHidden = false; bphBannerSync(); return; }
    if(el.classList.contains('dl-act')) bphRefresh(true);
  });
});

// ─── SECTION STATUS / ATTENTION ───
// Round 58 (2026-09-14) — David: "can we ensure that this info is only
// based upon the Dates & Scheduling info?" flagging Conspiracy Cinema
// showing "45 DAYS LATE" with Soft/Print/Street Date all not yet due.
// ROOT CAUSE, confirmed against the live Sheet row: this function used to
// return true (triggering the ribbon) the instant ANY production pipeline
// stage (Proofing, Images, etc. — the internal work-tracking checklist,
// completely separate from Dates & Scheduling) was marked "In Progress"
// with its own expectedDate in the past. Conspiracy Cinema's Proofing
// stage had expectedDate 2026-07-29 — nothing to do with its real dates
// (streetDate 2027-06-03, softDate 2026-12-03, printDate blank/auto, none
// yet due) — so the "DAYS LATE" banner was reporting pipeline-checklist
// drift, mislabelled as release-date lateness. Fix: the pipeline-stage
// branch is removed outright. Attention/lateness is now driven exclusively
// by printStatusOverride and the effective print date (autoPrintDate ?
// calcAutoPrint(streetDate) : printDate) — the same Dates & Scheduling
// source computeDayInfo() already uses, so a title only ever shows late
// once one of those dates has actually passed. Pipeline-stage delay is
// still visible where it always was — the Pipeline section's own
// 'overdue' status dot (getSectionStatus('pipeline')) — just no longer
// conflated with this banner.
function hasAttention(t){
  // 2026-08-11 (item 3 follow-up) — same override-consistency fix as
  // getSectionStatus's 'dates' case just above: a card's red "needs
  // attention" dot is driven by this function, which used to compute the
  // print-date proximity fresh every time, blind to printStatusOverride —
  // so a title David explicitly marked "In Print" would still flash the
  // attention dot from a Print Date that's since passed. "Delayed / On
  // Hold" is the one override value that SHOULD still flag attention.
  // Round 44 (2026-09-05) — reads the `attention` flag off
  // PRINT_STATUS_OVERRIDES now instead of a hardcoded string compare, since
  // the merge added more override values (Not Scheduled/In Progress/
  // Published/Cancelled) that must NOT flag attention — only Delayed/On
  // Hold still has attention:true there.
  // Round 91 (2026-10-28, David's brief) — the ribbon no longer counts down
  // from street −60. It fires ONLY when a print territory (UK/US) has no PO
  // and is past its order-by date (per-printer lead times, To the Printer).
  // Delayed/On Hold still shows ON HOLD; Cancelled / Out of Print never alarm.
  const ov=t.dates.printStatusOverride;
  if(ov && PRINT_STATUS_OVERRIDES[ov] && PRINT_STATUS_OVERRIDES[ov].attention) return true;
  if(ov==='Cancelled' || ov==='Out of Print') return false;
  return pjLateTerritories(t).length > 0;
}
// Round 38 (2026-08-28) — David: the red ribbon is a flat alarm colour with
// no urgency level shown, floated a "-60 days"-style countdown. Genuinely
// low-effort per the investigation: hasAttention() above already computes
// exactly the signal that decides whether the ribbon shows at all
// (Delayed-On-Hold override / print date within 60 days) — this just turns
// that same signal into a short display string, reusing computeDayInfo()
// (below) for the print-date branch instead of re-deriving day-math a
// third time. Mirrors hasAttention()'s exact precedence (override checked
// first, then print date) so the label can never disagree with whether the
// ribbon is showing.
// Format: literal negative-number countdown ("-60d") rejected in favour of
// "N DAYS" while approaching — reads as "how long you have", which is what
// a heads-up ribbon is for, vs. a negative number reading as "how far past
// zero" (backwards for a not-yet-due item). Once genuinely overdue, switches
// to "N DAYS LATE" (singular "1 DAY LATE") — keeps the approaching/overdue
// distinction David raised last round visible at a glance, not just implied
// by the ribbon already being red either way.
// Round 58 (2026-09-14) — the pipeline-stage-overdue branch that used to
// run first here is removed (see the long comment above hasAttention()).
// This function is now purely Dates & Scheduling: override label, or
// computeDayInfo()'s overdue/counting state (effective print date, i.e.
// streetDate-derived or manual printDate — the same fields David named).
function attentionLabel(t){
  // Round 44 — this branch only runs once hasAttention(t) is already true
  // (renderCard's only caller), and Delayed/On Hold is the sole override
  // value with attention:true, so the literal check is still correct — but
  // reading the flag keeps this in lockstep automatically if that ever
  // changes, rather than needing a second hand-maintained string compare.
  if(t.dates.printStatusOverride && PRINT_STATUS_OVERRIDES[t.dates.printStatusOverride] && PRINT_STATUS_OVERRIDES[t.dates.printStatusOverride].attention) return 'ON HOLD';
  // Round 91 — "US 91 DAYS LATE" / "UK+US 9 DAYS LATE": the territory with no
  // PO, and how far past its order-by date the latest one is.
  const late=pjLateTerritories(t);
  if(late.length){ const n=Math.max(...late.map(l=>l.days)); return late.map(l=>PJ_LABEL[l.terr]).join('+')+' '+n+(n===1?' DAY LATE':' DAYS LATE'); }
  return 'ATTENTION'; // safety net only — hasAttention()'s own branches should make this unreachable
}
// 2026-07-26 (items 13/14/15) — single source of truth for the
// print-timing status shown on cards, detail view, and the new print-
// timing filter, so all three can never drift out of sync with each other.
//   kind: 'published' | 'nodate' | 'overdue' | 'counting'
//   colorClass: which of the 4 status colours to paint (published/overdue
//   share their kind's colour; 'counting' has 3 shade tiers — ok/notice/
//   due-soon — all deliberately short of the alarm red reserved for overdue)
// Round 11, item 3 (2026-08-11) — Print Status manual-override lock.
// INVESTIGATION FINDING (flagged in the build report, not guessed past):
// before this change, "Print Status" was NOT a manually-set field at all —
// there was no stored value for it anywhere; it was 100% computed fresh
// every render, purely from Print Date vs today (via this exact function),
// completely ignoring the overall Status field. That's the actual root
// cause of "gets stuck on OVERDUE even after I try to change it" — David
// was very likely changing the overall Status dropdown (expecting Print
// Status to follow), which this function never looked at, so a passed
// Print Date kept showing OVERDUE regardless of what Status said.
// Fix: a genuine manual override, same design pattern as the existing
// Status auto-derivation lock (statusAuto/applyStatusAutoRules above) —
// once David explicitly sets one of PRINT_STATUS_OVERRIDES via the new
// control in renderDates(), it sticks permanently (checked FIRST, ahead of
// even the Published/overdue auto-logic below) until he explicitly sets it
// back to "Auto (from Print Date)". Persisted as
// productionNotes_json.printStatusOverride (existing JSON-blob pattern, no
// new Sheet column — see illustrationsText/pagesBreakdown for precedent).
// NOTE: this is the sensible-fix-first attempt the brief asked for, not a
// confirmed exact match to David's mental model — flagged directly to him
// in the build report to confirm this is the state model he actually wants.
//
// Round 14 (2026-08-12) — David: "we seem to have a couple of options that
// effectively mean the same (In Print and Printed)" — collapsed the list to
// exactly 4: Auto (from Print Date) / In Print / Delayed/On Hold / Out of
// Print. 'Printed' is REMOVED as a selectable option (merged into 'In
// Print', per David's own framing that they mean the same thing); 'Delayed
// / On Hold' is renamed 'Delayed/On Hold' (no spaces, matching his exact
// wording) — same meaning, same colour, label only. 'Out of Print' is
// genuinely new (books that were printed but are no longer being kept in
// print), given its own neutral/muted colour rather than reusing red —
// deliberately not an "attention" state like overdue, just a settled one
// (see hasAttention()/getSectionStatus('dates') below, neither of which
// were told to treat it as urgent).
//
// Live-data safety check BEFORE this change (Marcus, 2026-08-12, direct
// Sheets API read of Titles!productionNotes_json across all 27 real rows):
// 25 rows Auto/blank, 2 rows already 'In Print', ZERO rows using 'Printed',
// ZERO rows using 'Delayed / On Hold'. So there was nothing live to
// migrate — but normalizePrintStatusOverride() below still defensively
// remaps both old values on load (not just at the point of writing this),
// in case a row is ever hand-edited in the Sheet with the old literal
// values later. No ambiguous/unmapped values found live.
function normalizePrintStatusOverride(v){
  if(v==='Printed') return 'In Print';
  if(v==='Delayed / On Hold') return 'Delayed/On Hold';
  // Round 45 (2026-09-05), MOCKUP — 'Published' removed as of the In Print/
  // Published merge below (David: "In Print & Published can just read 'In
  // Print' — collapse those two into one state/label"). Same defensive
  // self-healing remap pattern as the two lines above: 'Published' only
  // ever existed as a selectable value for a few hours within this same
  // mockup round (Round 44, earlier today) and was never written to the
  // real Sheet, so there's no live data to migrate — but remapping it here
  // costs nothing and means a stray old value (a browser tab left open
  // mid-edit, a locally-cached draft, etc.) self-heals instead of silently
  // falling through PRINT_STATUS_OVERRIDES as unrecognised.
  if(v==='Published') return 'In Print';
  return v;
}
// Round 43 (2026-09-04), MOCKUP — 'Print Ready' added per David's brief.
// Positioned FIRST among the manual overrides (right after "Auto (from
// Print Date)"): it's the pre-press state — files finalised, waiting to go
// to the printer — which sits logically before 'In Print' (actually being
// printed) in this pipeline's real-world order, same reasoning the Round 14
// comment above gives for the existing three. Object key order drives the
// <option> order in renderDates() below (Object.keys(...).map(...)), so no
// separate ordering list to keep in sync.
// Given its own colour ('due-soon', the burnt-orange already used for the
// "30-90 days to print" auto tier) rather than reusing 'notice' (already
// spoken for by Delayed/On Hold) or 'ok' (already spoken for by In Print) —
// keeps all four manual states visually distinct on the card grid.
//
// Round 44 (2026-09-05), MOCKUP — Print Status / Status MERGE, per David:
// "they are working in opposition, unless I update both... is there a way
// to amalgamate the two?" Before this round there were genuinely TWO
// separate stored fields David could set independently and which could
// visibly disagree: this override (schedule-side: Print Ready/In Print/
// Delayed-On Hold/Out of Print, plus Auto) and t.status (the older
// title-block field: Not Scheduled/In Progress/Complete/On Hold-Cancelled,
// see STATUS_VALUES/statusEditSelect above — already made read-only in the
// title block last round, but the underlying field was still separately
// live and separately editable down here in Dates & Scheduling. Two knobs,
// one dial). This map is now the SINGLE list behind ONE control (still this
// same select in renderDates(), still surfaced read-only in the title block
// via printStatusPill) that replaces both.
//
// Working through every real state, and how each old-field value maps in
// (see applyUnifiedStatus() below for the actual sync code):
//   - 'Not Scheduled' / 'In Progress' — Status's two "nothing to see here
//     yet" / "somebody's working on it" values had no equivalent at all on
//     the Print Status side (Print Status's Auto branch only ever looked at
//     dates, never at whether pipeline work had actually started — see the
//     computeDayInfo() Auto-branch comment below for the live bug that
//     caused: a title with pipeline stages already moving but no dates yet
//     used to show "Not scheduled" in Print Status while Status said "In
//     Progress" right next to it). Folded in as their own manual override
//     values, AND the Auto branch itself now also checks pipeline activity
//     (below) so most titles never need the manual override at all — Auto
//     alone now produces "In Progress" the moment real work starts, exactly
//     what Status used to do on its own.
//   - 'Print Ready' / 'In Print' — unchanged, Print Status's own values,
//     no Status equivalent existed. Both mapped to legacy status 'In
//     Progress' (still accurate — a book that's print-ready or in-print is,
//     by any reasonable reading, still "in progress" until it's actually
//     out/published) purely so any other code still reading t.status
//     (Progress Report's block-scheduling filter, CSV/Sheet exports) keeps
//     behaving sensibly without a wider rewrite.
//   - 'Published' — this is the one field NEW to this list, but not a new
//     CONCEPT: it's simply Status's 'Complete' promoted from the old
//     title-block field into this one shared control, so "mark this
//     published" is available as ONE explicit pick instead of two
//     differently-named ones in two places (isPublished() already just
//     checks legacy status==='Complete' under the hood — unchanged).
//   - 'Out of Print' — unchanged, Print Status's own value (a book that WAS
//     published and is now retired). No Status equivalent existed; mapped
//     to legacy 'Complete' since it was, and remains, published.
//   - 'Delayed/On Hold' vs the old 'On Hold/Cancelled' — THE decision David
//     specifically asked to be reasoned through, not assumed. These are
//     NOT the same real-world thing: "Delayed/On Hold" is a schedule-level
//     pause — the book is still definitely happening, just later or
//     paused for now (needs the attention ribbon exactly as before, since
//     it's still something David needs to come back to and un-stick).
//     "Cancelled" is a dead project — nothing left to schedule, chase, or
//     flag for attention on. Collapsing those into one bucket (what the old
//     'On Hold/Cancelled' value did) is exactly the kind of lost distinction
//     David's brief warned against, so this split them into two separate
//     values: 'Delayed/On Hold' (kept, attention:true, unchanged meaning)
//     and a new standalone 'Cancelled' (attention:false — a dead title
//     shouldn't keep flashing an urgency ribbon; it's settled, same
//     colour/reasoning as Out of Print). Both map to legacy status 'On
//     Hold/Cancelled' (the closest existing bucket) purely for old-code
//     compatibility — the real distinction now lives entirely in this one
//     field, which is what's actually shown/filtered on everywhere in the
//     app after this round.
// Net result (at the time of the Round 44 merge above): 8 real,
// non-overlapping states (down from 4+4 minus the genuine overlaps, plus the
// one genuinely new distinction (Cancelled) that merge surfaced) instead of
// two fields that could contradict each other.
// FLAGGED to David in the build report: 8 manual options + Auto is a full
// dropdown — if that reads as too much in practice, the honest trade is
// fewer options for less precision (e.g. re-merging Cancelled back into
// Delayed/On Hold, or dropping the rarely-used Print Ready/Out of Print
// pair) — his call, not guessed past here.
//
// Round 45 (2026-09-05), MOCKUP — David's answer to that exact flag, same
// day: "In Print & Published can just read 'In Print' — collapse those two
// into one state/label." Down from 8 manual states to 7 (plus Auto).
// 'Published' is removed as a selectable value; 'In Print' now carries both
// its own original meaning (actively at the printer) AND what 'Published'
// used to mean (already available) under one label, per David's own framing
// that the two didn't need separate wording.
//
// What this does and doesn't change underneath the single merged label:
//   - The AUTO path (no override picked, isPublished(t) true because the
//     Street Date has passed — see applyStatusAutoRules()/computeDayInfo()
//     below) is what carried 'Published''s real meaning, and is untouched
//     mechanically: it still fires exactly when it always did, off the same
//     t.status==='Complete' check. The ONLY change there is cosmetic — the
//     label computeDayInfo() hands back for that branch is now 'In Print'
//     instead of 'Published', so an auto-completed title never gets stuck
//     showing a retired label. This is the "auto-transition must still fire
//     into In Print" behaviour — confirmed still working via sample-3
//     ('Sample Auto-Complete Title') in dev preview.
//   - The MANUAL 'In Print' override keeps its pre-merge legacyStatus of
//     'In Progress', deliberately NOT changed to 'Complete' here. Reasoning:
//     this map only has one row per label now, so one choice has to serve
//     both the "still actively printing, still worth chasing" reading and
//     the "already available" reading David just merged together — and
//     Marcus's live-data check on 2026-08-12 (see the Round 14 comment
//     above) found the ONLY two real rows already using 'In Print' were
//     using it for the *first* meaning (still-active), with 'Published' not
//     even existing as an option yet at that point. Keeping legacyStatus as
//     'In Progress' preserves those two real rows' existing behaviour
//     (still counted as not-yet-published for isPublished()/the Progress
//     Report scope/exports) rather than silently reclassifying live data as
//     part of a label-only merge David didn't ask to extend that far.
//     FLAGGED, not silently assumed: if David is manually picking 'In Print'
//     specifically to mean "already published and available" for a given
//     title, that title will still show up in the Progress Report and won't
//     read as isPublished() elsewhere — worth a quick confirm with him
//     before this goes live if that distinction matters in practice; the
//     honest fix if it does is a second manual value back
//     (e.g. re-splitting 'In Print' from an explicit 'Published' pick), the
//     opposite of what was just asked for today.
//
// `legacyStatus`/`attention` per entry drive applyUnifiedStatus()'s sync
// into the old t.status field and hasAttention()/attentionLabel()'s ribbon
// respectively — see both below.
const PRINT_STATUS_OVERRIDES = {
  'Not Scheduled':    {colorClass:'neutral',   legacyStatus:'Not Scheduled',     attention:false},
  'In Progress':      {colorClass:'neutral',   legacyStatus:'In Progress',       attention:false},
  'Print Ready':      {colorClass:'due-soon',  legacyStatus:'In Progress',       attention:false},
  'In Print':         {colorClass:'ok',        legacyStatus:'In Progress',       attention:false},
  'Out of Print':     {colorClass:'neutral',   legacyStatus:'Complete',          attention:false},
  'Delayed/On Hold':  {colorClass:'notice',    legacyStatus:'On Hold/Cancelled', attention:true},
  'Cancelled':        {colorClass:'neutral',   legacyStatus:'On Hold/Cancelled', attention:false}
};
// Round 44 — single write path for the merged control (renderDates()'s
// select, and the Add Title modal's Status field, both call this now
// instead of touching t.status/t.dates.printStatusOverride directly). Keeps
// the legacy t.status field (still what's written to the real Sheet's
// `status` column, still what isPublished()/Progress Report/any future
// export read) in lockstep with whatever's picked here, so nothing that
// still reads the old field goes stale or contradicts the new one.
// value==='' (Auto) hands t.status back to applyStatusAutoRules()'s
// automatic control (statusAuto:true) exactly as it worked before this
// round — Auto was never broken, it's the manual side that used to be two
// separate controls.
function applyUnifiedStatus(t, value){
  t.dates.printStatusOverride = value || '';
  const cfg = value ? PRINT_STATUS_OVERRIDES[value] : null;
  if(cfg){
    t.status = cfg.legacyStatus;
    t.statusAuto = false;
  } else {
    t.statusAuto = true;
  }
}
function computeDayInfo(t){
  if(t.dates.printStatusOverride && PRINT_STATUS_OVERRIDES[t.dates.printStatusOverride]){
    return {kind:'manual', label:t.dates.printStatusOverride, colorClass:PRINT_STATUS_OVERRIDES[t.dates.printStatusOverride].colorClass};
  }
  // Round 45 (2026-09-05) — label changed from 'Published' to 'In Print'
  // (the In Print/Published merge, see the PRINT_STATUS_OVERRIDES comment
  // above); the check itself (t.status==='Complete', still set by
  // applyStatusAutoRules() the instant the Street Date passes) and the
  // `kind` tag are both unchanged — this remains the one and only auto path
  // into what's now shown as "In Print", so nothing here needed to be
  // rewired, just relabelled. colorClass now reuses 'ok' (already the same
  // sage colour 'published' was) rather than keeping a second colour key
  // that would otherwise now mean exactly the same thing.
  if(isPublished(t)) return {kind:'published', label:'In Print', colorClass:'ok'};
  const pd=effPrintDate(t);
  if(pd){
    const d=daysUntil(pd);
    if(d===null){
      // pd string didn't parse as a real date (dirty legacy data, e.g. the
      // literal text "Completed" found live in 3 rows) — treat as no usable
      // print date rather than showing NaN (the item-15 bug, fixed at the
      // root rather than patched per-callsite).
    } else if(d<0){
      // Round 117 (David 01-12) — not overdue once every printing the title needs has a PO.
      if(pjPrintOrdered(t)) return {kind:'ordered', days:d, label:'Print ordered', colorClass:'ok'};
      return {kind:'overdue', days:d, label:'Print date passed', colorClass:'overdue'};
    } else {
      const cls = d<=30?'due-soon':d<=90?'notice':'ok';
      return {kind:'counting', days:d, label:d+' days to print', colorClass:cls};
    }
  }
  if(t.dates.streetDate) return {kind:'nodate', label:'Street: '+formatDate(t.dates.streetDate), colorClass:'neutral', hasStreet:true};
  // Round 44 (2026-09-05), MOCKUP — Auto-branch gap that was the actual
  // mechanical cause of "Print Status and Status disagree": this function
  // used to fall straight to the generic 'Not scheduled' label the instant
  // there was no street/print date, completely blind to whether pipeline
  // work had actually started — which is exactly what the OLD, separate
  // Status field's own auto-rule (applyStatusAutoRules(), item 1 above) DID
  // check. A title with, say, Contract already moved to 'In Progress' but
  // no dates picked yet would show Status: "In Progress" right next to
  // Print Status: "Not scheduled" — a direct, visible contradiction between
  // the two fields, not just a cosmetic mismatch. Folding the same pipeline
  // check in here means the single merged Auto state now agrees with what
  // the old Status field would have said, with no manual override needed
  // for the common case.
  if(t.pipeline.stages.some(s=>s.status!=='Not Started')) return {kind:'nodate', label:'In Progress', colorClass:'neutral'};
  return {kind:'nodate', label:'Not scheduled', colorClass:'neutral'};
}
function getSectionStatus(t,key){
  switch(key){
    case 'commercial':return(t.commercial.isbnPbk&&t.commercial.isbnEbk)?'complete':'partial';
    case 'content':return(t.content.fullDescription&&t.content.jacketBlurb)?'complete':'partial';
    case 'author':return t.authorInfo.bio?'complete':'partial';
    case 'pipeline':{
      const now=new Date();now.setHours(0,0,0,0);
      if(t.pipeline.stages.some(s=>s.status==='In Progress'&&s.expectedDate&&new Date(s.expectedDate)<now))return 'overdue';
      // Round 12, item 2d — 'Not Required' counts as done here too, same
      // "nothing outstanding" equivalence as dotColor()/renderCard() above.
      return t.pipeline.stages.every(s=>s.status==='Complete'||s.status==='Not Required')?'complete':'partial';
    }
    case 'dates':{
      // 2026-08-11 (item 3 follow-up, caught in live testing) — this drives
      // the accordion header's coloured left-border stripe, and used to be a
      // second, separate "is the print date overdue" calculation living
      // completely apart from computeDayInfo() — so setting a Print Status
      // override (e.g. "In Print") updated the Print Status text itself but
      // left this stripe showing red/overdue regardless, a visible
      // contradiction confirmed live (dev-preview screenshot, same session).
      // Checked first, same override-wins priority as computeDayInfo().
      // Round 44 — reads the `attention` flag (see PRINT_STATUS_OVERRIDES)
      // rather than a hardcoded string, same reasoning as hasAttention()'s
      // equivalent fix above: the merge added override values (Not
      // Scheduled/In Progress/Published/Cancelled) that must NOT paint this
      // stripe red — only Delayed/On Hold should.
      if(t.dates.printStatusOverride){
        const cfg=PRINT_STATUS_OVERRIDES[t.dates.printStatusOverride];
        return (cfg && cfg.attention) ? 'overdue' : 'complete';
      }
      if(isPublished(t))return 'complete';
      if(!t.dates.streetDate)return 'partial';
      const pd=effPrintDate(t);
      if(pd&&!isNaN(new Date(pd))&&new Date(pd)<new Date())return pjPrintOrdered(t)?'complete':'overdue'; // Round 117
      return 'complete';
    }
    case 'print':return t.print.printEstimate?'complete':'partial';
    case 'printChecks':return (typeof pckSectionStatus==='function')?pckSectionStatus(t):'partial'; // Round 93
    case 'poTracker': return (t.commercial.isbnPbk||t.commercial.isbnHbk||t.poTrackerTitleOverride)?'complete':'partial';
    // Round 80 — the old statement box is hidden, so the visible Marketing Notes count too.
    case 'publicity':return (t.publicity.marketingUK||t.publicity.marketingUSA||t.publicity.publicityStatement)?'complete':'partial';
    case 'toc':return t.toc.tableOfContents?'complete':'partial';
    case 'productionNotes':return t.productionNotes.checklist.every(c=>c.checked)?'complete':'partial';
    case 'futureEdition':return t.futureEdition.printReadyFilesStatus==='Submitted'?'complete':'partial';
    default:return 'partial';
  }
}
// Section order — 7/26 (item 30): PO Tracker moved up from position 7 to
// position 2, right after Commercial, defaults open like Pipeline, made
// visually prominent (see .po-prominent) — "no longer buried". Files &
// Links removed entirely (item 31 — redundant with the top-of-page folder
// links row already added 2026-07-15, see renderLinksStrip()).
//
// Round 2 (items 20/21) — SUPERSEDES the 7/26 placement above: "wrong place
// for David's actual workflow" — PO Tracker moves from position 2 down to
// second-to-last (right before Info & Future Edition), with Future Edition
// bumped one further as the direct, mechanical consequence. Left its
// always-open + .po-prominent highlight behaviour untouched — the brief
// only asked for a REORDER, not a restyle, so it's still always-open and
// still gets the highlighted border, just later in the list now.
//
// NOTE on the literal numbers in the brief ("moves to position 11" /
// "becomes box 12"): with the new Key Contacts block (item 12) rendered
// as its own standalone, un-numbered block (not one of these accordion
// sections — see renderKeyContacts()), this list is still 11 keys long,
// so PO Tracker lands at 10 and Future Edition at 11, not literally
// "11"/"12". Rather than hand-forcing mismatched literal numbers (which
// would require either double-counting Key Contacts as a numbered section
// despite the brief calling it "standalone", or leaving a gap in the
// sequence), labels are now generated DYNAMICALLY from this array's actual
// order (below) so they can never go stale again regardless of future
// additions/reorders. Flagged for David in the build report as an open
// point, not silently decided.
// Item 1 (Round 3, David's live follow-up) — "Dates & Scheduling" moved from
// position 5 to position 1 (top of the list). Pure reorder of this one
// array — SECTION_LABELS below numbers itself dynamically off this order
// (round 2's fix, see the .forEach a few lines down), and the jump-nav
// sidebar/accordion both just iterate SECTION_KEYS in whatever order it's
// in — so nothing else needed touching to make this change.
// Round 42 (2026-09-03) — David's own framing of how the Hub's pipeline
// actually flows ("roughly commercial, then content, then production and
// finally PO Tracking/future edition") reordered into four soft groups
// rather than the previous ad-hoc order; Mia Chen's recommendation (shown
// in the approved mockup) on where Publicity/Dates land within that.
// SECTION_GROUPS below maps each key to its group so the sidebar can band
// them subtly (see the toc-sidenav build in renderDetail()) without adding
// a hard visual divider David didn't ask for.
const SECTION_KEYS = ['commercial','dates','publicity','content','author','toc','pipeline','print','printChecks','productionNotes','poTracker','futureEdition']; // Round 93: printChecks
const SECTION_LABEL_TEXT = {printChecks:'Print Checks',commercial:'Commercial',poTracker:'PO Tracker / Print Estimates',content:'Content',author:'Author',pipeline:'Production Pipeline',dates:'Dates & Scheduling',print:'Print & Distribution',publicity:'Publicity & Marketing',toc:'TOC / Excerpt / Insight',productionNotes:'Proofing & Production Notes',futureEdition:'Info & Future Edition'};
const SECTION_GROUPS = {printChecks:'production',commercial:'commercial',dates:'commercial',publicity:'commercial',content:'content',author:'content',toc:'content',pipeline:'production',print:'production',productionNotes:'production',poTracker:'wrapup',futureEdition:'wrapup'};
const SECTION_LABELS = {};
SECTION_KEYS.forEach((k,i)=>{ SECTION_LABELS[k] = (i+1)+'. '+SECTION_LABEL_TEXT[k]; });
// Round 6, item 4 — REVERSES the rounds 1/2 instruction that Pipeline/PO
// Tracker stay pinned open, and drops the old "open unless this section's
// own data looks complete" default for every other section too. David's
// current, plainer wording ("some menus appear to have difficulty opening
// and closing," "default to all collapsed") is being taken at face value:
// every section, no exceptions, collapsible, closed by default the moment a
// title is opened. Thomas has already flagged the Pipeline/PO Tracker
// reversal to David directly — not re-flagging here, just building it.
// accordionOpen is still keyed per titleId-key and still only ever set by an
// explicit user click (toggleAccord below) — so once David actually opens a
// section this session, it stays open/closed exactly as he left it if he
// navigates away and back, same persistence as before. It just no longer
// starts pre-opened on a fresh view.
function isOpen(titleId,key){
  const k=`${titleId}-${key}`;
  if(accordionOpen.hasOwnProperty(k))return accordionOpen[k];
  return false;
}

// ─── RENDER ROUTING ───
function render(){
  document.getElementById('tab-titles').classList.toggle('active',view==='titles');
  document.getElementById('tab-isbns').classList.toggle('active',view==='isbns');
  const qnTab=document.getElementById('tab-quicknotes'); if(qnTab) qnTab.classList.toggle('active',view==='quicknotes');
  const rptTab=document.getElementById('tab-report'); if(rptTab) rptTab.classList.toggle('active',view==='report');
  const pcTab=document.getElementById('tab-promocal'); if(pcTab) pcTab.classList.toggle('active',view==='promocal');
  const otTab=document.getElementById('tab-ordertracker'); if(otTab) otTab.classList.toggle('active',view==='ordertracker');
  const ppTab=document.getElementById('tab-prodpages'); if(ppTab) ppTab.classList.toggle('active',view==='prodpages'); // 2026-11-24 Product Pages
  const pjTab=document.getElementById('tab-printer'); if(pjTab) pjTab.classList.toggle('active',view==='printer'); // Round 91
  // Round 92 — one "Tracker" tab for the three print pages, with its own side menu.
  const isTrk = TRK_VIEWS.includes(view);
  const trkTab=document.getElementById('tab-tracker'); if(trkTab) trkTab.classList.toggle('active',isTrk);
  trkRenderSide(isTrk);
  // Round 15 (2026-08-12) — the old header search/filter row (#search-wrap)
  // moved into the new left-hand filter sidebar (see #filter-panel-wrap in
  // index.html, right after </header>). Same show-only-on-'titles' toggle
  // as before, just retargeted: 'contents' (not 'flex') because
  // #filter-panel-wrap's own two children (the drawer-toggle button + the
  // sidebar itself) need to stay true flex-siblings of #main inside
  // .layout-wrap for the flex layout/CSS sibling-selector (drawer toggle)
  // to work — display:contents makes the wrapper invisible to layout
  // without pulling it out of the DOM, so one line still shows/hides both.
  document.getElementById('filter-panel-wrap').style.display=view==='titles'?'contents':'none';
  document.getElementById('btn-add-title').style.display=view==='titles'?'inline-block':'none';
  const main=document.getElementById('main');
  // Round 50 (2026-09-07) — Calendar folded into the Report view as a mode
  // toggle rather than its own top-level view (see renderReport()/
  // setReportMode() below), but its 7-column month grid still wants the
  // same 1280px width Order Tracker uses, not the narrower 1100px table
  // width the Report side is happy with — main-report-cal layers that on
  // top of main-report when reportMode is 'calendar' (see index.html).
  main.className='main-'+view+(view==='report'&&reportMode==='calendar'?' main-report-cal':''); // item 11/2 — width split by view (titles=full width, detail=slimmer, isbns=medium)
  // Item 6 (Round 2) — muted-green page background is scoped to the
  // detail/title view only (see body[data-view="detail"] in index.html);
  // every other view keeps the existing dark chrome.
  document.body.dataset.view = view;
  if(view==='titles'){ populateBlockFilter(); renderTitles(); }
  else if(view==='detail')renderDetail();
  else if(view==='isbns')renderISBNs();
  else if(view==='quicknotes')renderQuickNotesList();
  else if(view==='report')renderReport();
  else if(view==='promocal')renderPromoCalendar();
  else if(view==='ordertracker')renderOrderTracker();
  else if(view==='printer')renderPrinterBoard(); // Round 91
  else if(view==='prodpages'&&typeof renderProductPages==='function')renderProductPages(); // 2026-11-24
  else if(view==='dist')distRender(); // Round 69
  if(typeof distReturnChipSync==='function') distReturnChipSync(); // Round 71
  populateQuickNoteTitles();
  updateQuickNotesBadge();
  // Round 20 (2026-08-19) — header dropdown lives outside #main (it's part
  // of the persistent #app-header, never touched by the innerHTML swaps
  // above), so it needs its own explicit refresh here rather than picking
  // up changes "for free" the way the per-view content does.
  renderRecentlyViewed();
  // Items 1/2 (Round 2) — header is no longer a fixed height (see
  // #app-header in index.html), so its real rendered height is re-measured
  // on every render and synced into --hh, which body padding-top and
  // everything else keyed to --hh reads from. Round 15 (2026-08-12): the
  // filter row that used to live in the header (and could wrap to extra
  // rows, changing the header's real height between views) has moved out
  // to the new sidebar — the header is now just logo+nav+actions on every
  // view, so its height is effectively constant now. Left this re-measure
  // in place regardless (harmless, still correct if the header ever wraps
  // for some other reason, e.g. a narrow window squeezing the nav tabs).
  syncHeaderHeight();
}
// 2026-08-11 — every navigation-away path flushes the CURRENTLY selected
// title's pending debounce first (see flushPendingSave() above). selectedId
// is only ever meaningfully "active" while view==='detail', so this is a
// safe no-op the rest of the time (flushPendingSave() itself no-ops if
// there's nothing pending or titleId is null).
function gotoTitles(){flushPendingSave(selectedId);view='titles';selectedId=null;render();}
function gotoISBNs(){flushPendingSave(selectedId);view='isbns';render();}
function gotoReport(){flushPendingSave(selectedId);view='report';render();}
function gotoDetail(id){if(selectedId&&selectedId!==id)flushPendingSave(selectedId);view='detail';selectedId=id;render();}
function gotoQuickNotesList(){flushPendingSave(selectedId);view='quicknotes';render();}
// Round 50 (2026-09-07) — Calendar is no longer its own top-level view/nav
// tab; it's a mode toggle inside the Progress Report page (see
// setReportMode() near renderReport()). gotoCalendar() had no other callers
// (only the removed nav button) so it's gone rather than left as dead code —
// jump straight to the Report view in Calendar mode instead, if anything
// ever needs a direct "open the calendar" entry point again.
function gotoCalendar(){flushPendingSave(selectedId);view='report';reportMode='calendar';render();}
// Round 49 (2026-09-07) — Order Tracker nav entry, same goto* pattern as
// every other top-level tab (flush any pending detail-page save first, then
// swap view and re-render).
// Round 117 — Order Tracker folded into To the Printer: old links open "All orders".
// renderOrderTracker() below is kept (unused) for rollback.
function gotoOrderTracker(){pjView='orders';gotoPrinter();}
// Round 53 (2026-09-10, David-approved mockup: _mockups/
// newsletter_promo_calendar_mockup_2026-09-10.html) — same goto* pattern.
function gotoPromoCalendar(){flushPendingSave(selectedId);view='promocal';render();}
// Item 1 (Round 2) — see render()'s comment above for why this exists.
// Measured on a rAF tick so it runs after the browser has actually laid
// out the just-injected HTML (offsetHeight would still read the PREVIOUS
// layout if measured synchronously in the same tick as the innerHTML swap
// in some edge cases, e.g. font loading reflow) — rAF is enough of a
// nudge to be reliably accurate without adding a real delay.
function syncHeaderHeight(){
  requestAnimationFrame(()=>{
    const header=document.getElementById('app-header');
    if(!header)return;
    const h=Math.round(header.getBoundingClientRect().height);
    if(h>0) document.documentElement.style.setProperty('--hh', h+'px');
  });
}
window.addEventListener('resize', syncHeaderHeight);

// Item 4 — release-Block filter. Populated from the distinct blockId values
// actually present on titles, grouping under "Unassigned" for titles with no
// block at all — deliberately surfaced rather than hidden, since that's a
// real known gap.
// Round 4 update: display labels now come from data.blocks (the live Blocks
// tab, loaded once in loadAllData()/loadDevSampleData() — see the RELEASE
// BLOCKS section above) instead of falling back to each title's own
// dates.releaseBlock text. That fallback made sense when nothing else was
// loaded client-side, but now that the dropdown writes blockId instead of
// dates.releaseBlock (this round's retarget), releaseBlock stops being kept
// current for anything edited going forward — so leaning on it here would
// have made filter labels silently drift stale/wrong. block_name from the
// Blocks tab is the actual live source of truth; dates.releaseBlock is only
// still used as a last-resort fallback for a blockId that (for whatever
// reason) isn't found in data.blocks, so nothing renders blank.
function populateBlockFilter(){
  const sel=document.getElementById('filter-block');if(!sel)return;
  const cur=filters.block;
  const blockNameById={}; (data.blocks||[]).forEach(b=>{ blockNameById[b.block_id]=b.block_name; });
  const blocks=new Map(); // blockId -> display label
  data.titles.forEach(t=>{
    if(t.blockId) blocks.set(t.blockId, blockNameById[t.blockId]||t.dates.releaseBlock||t.blockId);
  });
  const hasUnassigned = data.titles.some(t=>!t.blockId);
  // Item 2 — "All Blocks" renamed "All Books" (label text only, same
  // value="" clears-the-filter behaviour).
  let html='<option value="">All Books</option>';
  // Item 1 — real reverse-chronological order (see blockSortKey/
  // sortBlocksNewestFirst above), replacing the old Array.from(...).sort()
  // plain string sort, which only ever read oldest-first by a coincidence
  // that already broke live (see blockSortKey's comment).
  const optionBlocks = Array.from(blocks.keys()).map(bid=>({block_id:bid, block_name:blocks.get(bid), sortOrder:(data.blocks||[]).find(b=>b.block_id===bid)?.sortOrder||0}));
  sortBlocksNewestFirst(optionBlocks).forEach(b=>{ html+=`<option value="${esc(b.block_id)}" ${cur===b.block_id?'selected':''}>${esc(b.block_name)}</option>`; });
  if(hasUnassigned) html+=`<option value="__unassigned__" ${cur==='__unassigned__'?'selected':''}>Unassigned</option>`;
  sel.innerHTML=html;
}
// Item 3 — visible on-page readout of the current Block filter, live-updated
// (renderTitles() calls this on every render, including every filter
// change) since the selected text otherwise only shows inside the closed
// dropdown itself. Deliberately returns '' (renders nothing) for the "All
// Books" default — David's own call was "probably shouldn't show anything…
// or something neutral" for that state; showing nothing keeps the grid top
// clean when nothing is actually filtered, rather than a label that always
// reads e.g. "Showing: All Books".
function activeBlockFilterHtml(){
  if(!filters.block) return '';
  let label;
  if(filters.block==='__unassigned__'){
    label='Unassigned';
  }else{
    const b=(data.blocks||[]).find(x=>x.block_id===filters.block);
    label = b ? b.block_name : filters.block;
  }
  return `<div class="active-filter-label">Showing: <strong>${esc(label)}</strong></div>`;
}

// ─── TITLES VIEW ───
// Round 44 (2026-09-05), MOCKUP — Dashboard sidebar had the exact same
// two-fields-disagreeing problem as the title-block/Dates & Scheduling pair
// (filter-status filtered on the legacy t.status field, filter-printtiming
// separately filtered on computeDayInfo(t).kind — a title filtered to
// "In Print" via one could vanish/appear inconsistently under the other).
// Not explicitly asked for in the brief, but leaving two stale, overlapping
// filter dropdowns standing would undermine the whole point of the merge —
// flagged in the build report as an included extra, not silently smuggled
// in. This one function is now the single source of truth both the merged
// filter-status dropdown (index.html) and this predicate read off, mirroring
// exactly the same 8-manual-state-plus-Auto list PRINT_STATUS_OVERRIDES /
// computeDayInfo() already use everywhere else.
function unifiedStateKey(t){
  const ov=t.dates.printStatusOverride;
  // Round 45 — 'Published' dropped from OV_KEYS (no longer a
  // PRINT_STATUS_OVERRIDES value — see the In Print/Published merge
  // comment above); the Auto-branch outcome that used to map to the
  // standalone 'published' filter key now folds into 'in_print' below
  // instead, same single-label merge applied everywhere else.
  const OV_KEYS={'Not Scheduled':'not_scheduled','In Progress':'in_progress','Print Ready':'print_ready','In Print':'in_print','Out of Print':'out_of_print','Delayed/On Hold':'delayed_hold','Cancelled':'cancelled'};
  if(ov && OV_KEYS[ov]) return OV_KEYS[ov];
  const info=computeDayInfo(t); // ov is empty/unrecognised here, so this is genuinely the Auto branch
  if(info.kind==='published') return 'in_print';
  if(info.kind==='overdue') return 'overdue';
  if(info.kind==='counting') return 'duesoon';
  if(info.kind==='ordered') return 'in_progress'; // Round 117
  if(info.kind==='nodate' && info.label==='In Progress') return 'in_progress';
  return 'not_scheduled'; // covers both the plain 'Not scheduled' and 'Street: [date]' nodate variants, same grouping the old filter-printtiming's 'notscheduled' option already used
}
function renderTitles(){
  let titles=data.titles.filter(t=>{
    // Round 44 — filters.status now holds one of unifiedStateKey()'s keys
    // (or '' for All Statuses), replacing both the old t.status compare and
    // the separate filters.printTiming check that used to live further down
    // this same filter chain.
    if(filters.status&&unifiedStateKey(t)!==filters.status)return false;
    // Round 16 (2026-08-12) — BUG FIX. This used to be a raw strict-equality
    // check (t.imprint!==filters.imprint) against whatever literal text the
    // filter dropdown's selected <option value> holds. Confirmed live
    // (direct Sheets API read of Titles!imprint): 26 rows are literally
    // 'Headpress', but the one real Oil On Water Press title ("Song Over
    // the Bones", row 19) is stored as the short code 'OOWP' — NOT any
    // spelled-out variant. So selecting "Oil On Water Press"/"Oil and Water
    // Press" in the filter could never have matched that row by raw string
    // equality regardless of which spelling the dropdown used — David's
    // reported bug ("Oil On Water Press filter finds nothing") reproduces
    // with either spelling, confirmed before touching anything. The wrong
    // "and" spelling (see imprintEditSelect()/Add Title modal below, also
    // fixed this round) was a real, separate mislabeling, but fixing the
    // words alone would NOT have fixed this filter — it would still be
    // comparing full text against the raw 'OOWP' short code and still find
    // nothing. Real fix: compare through imprintKey(), the same
    // normalisation helper the card accent colour/imprint dot/edit-select
    // "selected" state already use elsewhere in this file specifically
    // because the raw Sheet data is inconsistent ('OOWP' vs a full name) —
    // this is the ONE place that was still doing a raw comparison instead.
    if(filters.imprint&&imprintKey(t.imprint)!==imprintKey(filters.imprint))return false;
    if(filters.block){
      if(filters.block==='__unassigned__'){ if(t.blockId)return false; }
      else if(t.blockId!==filters.block)return false;
    }
    if(filters.search){const q=filters.search.toLowerCase();if(!t.title.toLowerCase().includes(q)&&!t.authors.toLowerCase().includes(q))return false;}
    return true;
  });
  // Round 14 (2026-08-12), item 2 — display-order toggle (no new data
  // field). 'alpha' sorts on the title text itself (localeCompare, base
  // sensitivity so case/accents don't split otherwise-identical titles
  // apart). 'recent' uses t._row — the title's row position in the live
  // Sheet — as the "created" proxy: new titles are always appended to the
  // end of the Sheet (see confirmAddTitle/saveTitle's _row comment), so a
  // higher _row reliably means a more recently created title without
  // needing a new createdDate column. Sorted on a copy (.slice()) so the
  // underlying data.titles array — and every _row index into it — is never
  // reordered by a display choice.
  // Round 37 (2026-08-28) — David request: sort by Street/Print/Soft date,
  // on top of the existing filters (critically including the Release Block
  // filter above) — this comparator runs on `titles`, which at this point
  // is already the filtered array, so picking a Block first then one of
  // these date sorts naturally sorts just that block's titles, nothing
  // extra needed. dateSortKey() below sends missing/unparseable dates to
  // the very end (Infinity) rather than the start, so an empty Street/
  // Print/Soft date never looks like "earliest" — matches the convention
  // Progress Report's own date sort already uses (reportByTitle fallback
  // after a numeric date-days compare, see reportRows() below). Print uses
  // the same effective-date logic as everywhere else in the app
  // (autoPrintDate → calcAutoPrint(streetDate), else the manual printDate)
  // so this sorts on what the card/detail view actually displays as the
  // Print Date, not a raw possibly-blank field.
  titles = titles.slice().sort((a,b)=>{
    const tiebreak=()=>a.title.localeCompare(b.title,undefined,{sensitivity:'base'});
    if(filters.sort==='recent') return (b._row||0)-(a._row||0);
    if(filters.sort==='street') return dateSortKey(a.dates.streetDate)-dateSortKey(b.dates.streetDate)||tiebreak();
    if(filters.sort==='print'){
      const pa=effPrintDate(a);
      const pb=effPrintDate(b);
      return dateSortKey(pa)-dateSortKey(pb)||tiebreak();
    }
    if(filters.sort==='soft') return dateSortKey(a.dates.softDate)-dateSortKey(b.dates.softDate)||tiebreak();
    return tiebreak();
  });
  const main=document.getElementById('main');
  // Item 3 (2026-08-20 round) — active-Block-filter readout, above the grid.
  // Placed here (top of #main, between the header and the card grid) rather
  // than tucked inside .filter-sidebar: the sidebar collapses to a hidden,
  // toggle-opened overlay on narrow/mobile widths (see .filter-sidebar's
  // media-query transform below in index.html), so anything living inside
  // it disappears with it — this readout needs to stay visible regardless
  // of whether the filter panel itself is open.
  const filterLabel = activeBlockFilterHtml();
  if(!titles.length){main.innerHTML=filterLabel+'<div class="empty-state"><h3>No titles found</h3><p>Try changing your filters, or add a new title. If this is a fresh sheet, Fred\'s Book Bible migration may not have landed yet.</p></div>';return;}
  main.innerHTML=filterLabel+'<div class="titles-grid">'+titles.map(renderCard).join('')+'</div>';
}
// Imprint colour-code (item 6) — data attribute + tooltip-only dot, no
// visible text label anywhere on the card.
// Round 86 (2026-10-18, David): Pylon added as a third imprint (David's own fiction imprint; Diane Lives in Cockspur Rye).
function imprintKey(imprint){ const s=(imprint||'').toLowerCase(); return s.indexOf('oil')===0||s.indexOf('oowp')===0 ? 'oowp' : s.indexOf('pylon')===0 ? 'pylon' : 'headpress'; }
function imprintName(imprint){ const k=imprintKey(imprint); return k==='oowp' ? 'Oil On Water Press' : k==='pylon' ? 'Pylon' : 'Headpress'; }
// Item 3 (Round 3) — real editable imprint control for existing titles.
// Before this, imprint could only ever be set once, at title-creation time
// (new-imprint select in the Add Title modal, see index.html) — the detail
// view only ever rendered it as a plain read-only <span>. Confirmed live
// there was genuinely no edit path anywhere, so this is a new control, not
// a discoverability fix. Values match the Add Title modal's options
// exactly ("Headpress" / "Oil On Water Press" — corrected Round 16,
// 2026-08-12, was the wrong "Oil AND Water Press" before; see build report)
// so round-tripping through the Sheet's imprint column is unaffected.
function imprintEditSelect(t){
  const ik=imprintKey(t.imprint);
  // Round 10, item 5 — data-imprint drives the per-imprint accent-colour CSS
  // (see .imprint-edit-select[data-imprint=...] in index.html), same
  // attribute/pattern .book-card already uses for its own imprint accent.
  return `<select class="imprint-edit-select" id="f-${t.id}-imprint" data-imprint="${ik}" title="Change imprint" onchange="onImprintChange('${t.id}',this.value)">
    <option value="Headpress" ${ik==='headpress'?'selected':''}>Headpress</option>
    <option value="Oil On Water Press" ${ik==='oowp'?'selected':''}>Oil On Water Press</option>
    <option value="Pylon" ${ik==='pylon'?'selected':''}>Pylon</option>
  </select>`;
}
function onImprintChange(titleId,value){
  const t=getTitle(titleId);if(!t)return;
  t.imprint=value;
  debouncedSave(titleId);
  // Full re-render (same pattern used elsewhere for structural changes,
  // e.g. addPrinterContact/removePrinterContact below) so the imprint dot
  // colour next to the title and the card-grid colour-code both pick up
  // the change immediately — imprint changes are rare/deliberate edits,
  // not per-keystroke typing, so losing focus on re-render is a non-issue.
  renderDetail();
}

// Round 9, item 1 — real edit control for status. Same bug class as
// imprint/title/subtitle/author before it: status could only ever be set
// once, at title-creation (new-status select in the Add Title modal, see
// index.html), then only ever rendered afterward as a plain read-only
// .status-badge <span> — confirmed live there was genuinely no edit path,
// which is exactly what produced David's "Not Scheduled" confusion on a
// title that already had a real Street Date (status is a separate manual
// field, never derived from schedule data — that auto-derive question is
// a bigger design call flagged to David directly, out of scope here).
//
// Implementation choice: rather than bolting a second select next to the
// badge (the pattern imprintEditSelect uses, sitting alongside
// .status-badge), the badge itself BECOMES the control — same badge-*
// colour classes, same pill shape, just swapped from <span> to <select>.
// Status IS what the badge shows, so there's no reason for a separate
// control; this also means the coloured badge people already read at a
// glance keeps working exactly as before, just clickable now.
function statusEditSelect(t){
  const cls=statusBadgeClass(t.status);
  const opt=v=>`<option value="${esc(v)}" ${t.status===v?'selected':''}>${esc(v)}</option>`;
  return `<select class="status-badge ${cls}" title="Change status" onchange="onStatusChange('${t.id}',this.value)">
    ${STATUS_VALUES.map(opt).join('')}
  </select>`;
}
function onStatusChange(titleId,value){
  const t=getTitle(titleId);if(!t)return;
  t.status=value;
  // Round 10, items 1/2 — the instant David picks a value himself here,
  // auto-derivation (applyStatusAutoRules(), see above) must never touch
  // Status again for this title, permanently — even if he happens to pick
  // back to 'Not Scheduled' or 'In Progress', values the automatic rules
  // could also produce on their own.
  t.statusAuto=false;
  debouncedSave(titleId);
  // Full re-render, same reasoning as onImprintChange — status changes are
  // rare/deliberate, and the badge colour class, the card-grid progress bar
  // ("In Print" vs percentage — see renderCard's isPublished() check) and
  // the day-count badge all read off status too, so all of it needs to
  // pick up the change immediately, not just the control itself.
  renderDetail();
}
// Round 43 (2026-09-04), MOCKUP — Print Status consolidation.
// David: two status dropdowns in the detail page could disagree — this one
// (statusEditSelect, STATUS_VALUES) up in the title block, and the "Print
// Status" override select down in Dates & Scheduling (printStatusOverride /
// PRINT_STATUS_OVERRIDES — see the long comment above computeDayInfo()).
// Both ultimately feed what's shown as this title's print/production status
// elsewhere (the Dashboard card badge, renderCard's deadlineHtml, reads
// computeDayInfo(t) directly) — so David could set one here and a different
// one down there and get a visible contradiction. Fix: Dates & Scheduling's
// Print Status select stays the ONE editable control; this spot becomes a
// plain read-only mirror of the exact same computeDayInfo(t) value, so all
// three (title block, Dates & Scheduling, Dashboard card) read off one
// function and can never disagree again.
//
// FLAGGED (not silently assumed) — statusEditSelect/onStatusChange
// (STATUS_VALUES: Not Scheduled / In Progress / Complete / On
// Hold-Cancelled) was, per the Round 9 comment above, a deliberately
// SEPARATE manual field, added specifically because David wanted status
// independent of schedule data. Swapping this call site for a read-only
// mirror removes his only manual path here to flag "On Hold/Cancelled", or
// to hand-correct "Not Scheduled"/"In Progress". 'Complete' still gets set
// automatically by applyStatusAutoRules() (unchanged) once the print date
// passes; "On Hold/Cancelled" has no auto path at all and no exact
// equivalent among Print Status's options — closest is "Delayed/On Hold".
// t.status/statusEditSelect/onStatusChange/STATUS_VALUES are left fully
// intact under the hood (isPublished(), filters, exports all still read
// t.status) — only this one render call site changes. Confirm with David
// before this goes live that losing manual On Hold/Not Scheduled/In
// Progress control from the title block (in exchange for Delayed/On Hold
// covering the hold case via the single Print Status dropdown) is the
// trade he actually wants.
// Factored out so both the initial render (printStatusPill, full markup —
// title block) and the incremental live-update path (updateDaysDisplay,
// below — already the function every field that can move computeDayInfo's
// answer calls: Print Status override itself, Street Date, the
// auto-calculate toggle) agree on exactly the same label/colour, and this
// pill can never go stale the way it did in the first pass at this change
// (confirmed live in this dev preview: picking a new Print Status value
// updated Dates & Scheduling and the data model immediately, per
// onPrintStatusOverrideChange, but NOT this pill, until updateDaysDisplay
// below was taught about it too).
function printStatusPillParts(t){
  const info=computeDayInfo(t);
  // Round 45 — 'published' colour key retired (computeDayInfo() now hands
  // back 'ok' for that branch too, same colour, one key instead of two).
  const pair={ok:['--sage-bg','--sage-border'],notice:['--amber-bg','--amber-border'],'due-soon':['--amber-bg','--amber-border'],overdue:['--terra-bg','--terra-border'],neutral:['--neutral-bg','--neutral-border']}[info.colorClass]||['--neutral-bg','--neutral-border'];
  const label = info.kind==='overdue' ? 'OVERDUE — '+info.label : info.label;
  return {label,bgVar:pair[0],borderVar:pair[1]};
}
function printStatusPill(t){
  const {label,bgVar,borderVar}=printStatusPillParts(t);
  // Round 44 — tooltip text updated: this pill mirrors the merged Status
  // field (renamed from "Print Status" in Dates & Scheduling, see
  // renderDates() below), not just the print-timing half of it anymore.
  return `<span id="print-status-pill-${t.id}" class="status-badge" title="Set from Status in Dates &amp; Scheduling below" style="background:var(${bgVar});color:var(${borderVar})">${esc(label)}</span>`;
}

// ─── ROUND 5: Title/Subtitle/Author real edit controls + contributor-role
// selector ───
// Item 1 — Title, Subtitle and Author(s) had no edit path anywhere except
// the once-only Add Title modal (same bug class as the imprint gap round 3
// fixed). Rendered now as genuinely editable fields in the detail view
// (see the detail-title-row/detail-author-row markup in renderDetail()),
// styled to read as plain text until focused/hovered (see .detail-title-
// input etc. in index.html) rather than looking like a form field bolted
// onto a title, since this is prime, above-the-fold real estate.
// Item 2 — contributor-role selector (Author(s)/Editor(s)/Author(s) &
// Editor(s)), approved by David as: keep the single free-text name field
// as-is, add a small selector next to it that changes the LABEL wherever
// the name displays elsewhere (card grid, HTML/Word export) — see
// contributorLabel() below. The role itself lives in authorInfo.
// contributorRole (see rowToTitle/defTitle above) — an existing JSON blob
// column, no new Sheet column needed.
function contributorLabel(t){
  const name=(t.authors||'').trim();
  if(!name) return '';
  const role=(t.authorInfo&&t.authorInfo.contributorRole)||'Author(s)';
  if(role==='Editor(s)') return 'Edited by '+name;
  if(role==='Author(s) & Editor(s)') return name+' (Author & Editor)';
  return name; // 'Author(s)' (default) — unchanged from before this round
}
function contribRoleSelectHtml(fieldId,titleId,role){
  const r=role||'Author(s)';
  const opt=(v,label)=>`<option value="${esc(v)}" ${r===v?'selected':''}>${esc(label)}</option>`;
  return `<select id="${fieldId}" class="contrib-role-select" title="Contributor role — changes how the name below is labelled elsewhere (card, exports)" onchange="onContribRoleChange('${titleId}',this.value)">
    ${opt('Author(s)','Author(s)')}${opt('Editor(s)','Editor(s)')}${opt('Author(s) & Editor(s)','Author(s) & Editor(s)')}
  </select>`;
}
function onContribRoleChange(titleId,value){
  fc(titleId,'authorInfo.contributorRole',value);
  // Full re-render, same reasoning as onImprintChange — a rare, deliberate
  // choice, not per-keystroke, and the "Displays as" preview line + card
  // label both need to reflect it immediately.
  renderDetail();
}
// Live-save handler for the new Title/Subtitle/Author(s) inputs. Saves on
// every keystroke via fc() (debounced, same as every other text field in
// this app) WITHOUT a full renderDetail() — that would reset cursor
// position mid-typing. Anywhere else these values are mirrored on the same
// page (the cover placeholder's title text, the author "Displays as"
// preview) is patched directly here instead.
function onDetailFieldChange(titleId,field,value){
  const t=getTitle(titleId);if(!t)return;
  // 2026-09-02 incident, part 2 — David reproduced the actual trigger on his
  // own machine: an interrupted Alt-code em-dash entry (e.g. Alt+0, a
  // mistyped partial of Alt+0151) blurs the field AND clears it; a separate
  // Ctrl+0151-style combo kicks him out of the whole app (almost certainly
  // just Chrome's native Ctrl+<digit> tab-switch / Ctrl+0 zoom-reset
  // shortcuts firing — Ctrl+1..8 jump to the Nth open tab — nothing to fix
  // in this app's code for that half). Re-checked specifically for a blur/
  // focusout/focus handler this time (not just keydown as the first pass
  // covered): there is STILL none anywhere in this app, on these inputs or
  // any shared ancestor — only handler in the whole codebase is the header
  // logo's Enter/Space keydown. So whatever blurs the field and clears its
  // value is native Windows/Chrome keyboard handling, outside this app's
  // own event code — there's no handler here to remove. Can't intercept
  // the OS-level cause, so intercepting the symptom here instead: Title
  // going from a real value straight to empty in one single input event,
  // on an already-saved title, is never accepted — the on-screen input is
  // restored immediately so the user doesn't even see it go blank. Same
  // detection saveTitle() already uses (_hadTitleOnLoad) via the debounced
  // save/Sheet-write path; this is the same guard one step earlier, at
  // input time, so the field itself never visibly "loses" the title either.
  if(field==='title' && t._row && t._hadTitleOnLoad && (t.title||'').trim() && !value.trim()){
    const input=document.getElementById('f-'+titleId+'-title');
    if(input) input.value=t.title;
    console.warn('onDetailFieldChange: ignored a Title→blank edit for an existing title (likely a stray keystroke, e.g. an interrupted Alt-code entry) — value unchanged:', titleId);
    return;
  }
  fc(titleId,field,value);
  if(field==='title'){
    const ph=document.querySelector('.detail-cover .cover-ph-title');
    if(ph) ph.textContent=t.title;
  }
  if(field==='authors'){
    const prev=document.getElementById('detail-author-preview-'+titleId);
    if(prev) prev.textContent = t.authors ? 'Displays as: “'+contributorLabel(t)+'”' : '';
  }
}
function renderCard(t){
  // Round 12, item 3a (2026-08-12) — bullet dot replaced with a diagonal
  // corner ribbon (see .card-attention in index.html for the full
  // reasoning/CSS).
  // Round 13 (2026-08-12) — "!" glyph removed per David: the hover tooltip
  // already says "Needs attention", so the icon was redundant. Ribbon was a
  // plain empty coloured band from here through Round 37.
  // Round 38 (2026-08-28) — David asked for an urgency day-count on the
  // ribbon itself. Text re-added (see attentionLabel() above), tooltip now
  // carries the same label so hover and the ribbon text always agree.
  let attn='';
  if(hasAttention(t)){
    const attnLbl=attentionLabel(t);
    const attnTip=pjBannerText(t)||attnLbl; // Round 91 — tooltip names the territory + order-by date
    attn=`<div class="card-attention" title="Needs attention — ${esc(attnTip)}">${esc(attnLbl)}</div>`;
  }
  // Real thumbnails, 2026-07-15 — investigated three options (see build
  // report): (A) Microsoft Graph API OAuth integration, (B) OneDrive's
  // anonymous-share thumbnail endpoint. Both dead-ended on the same
  // problem: tested live against JACKsploitation's actual imagesFolderLink
  // (the one real title with a folder link populated) — the folder 403s to
  // an unauthenticated fetch, and Graph's /shares/{id}/driveItem endpoint
  // now requires a bearer token even for "anyone" links regardless of the
  // link's own sharing setting. Both options collapse into "stand up a
  // second Microsoft OAuth app" — the same cost as Option A, for either
  // choice, on top of today's Google OAuth saga. So: (C) coverThumbnailFile
  // is repurposed from "filename within the folder" (Graph-dependent, never
  // implemented) to a plain direct image URL David pastes in per title —
  // zero new auth, zero API dependency, renders with a plain <img>, and
  // fails safe (onerror below) straight back to the placeholder if the URL
  // ever breaks while David's away from his desk. One extra manual step per
  // title, traded for something that can't silently stop working.
  const cover = t.coverThumbnailFile
    ? `<img src="${esc(t.coverThumbnailFile)}" alt="${esc(t.title)} cover" loading="lazy" onerror="this.outerHTML=${escAttrJson(coverPhHtml(t))}">`
    : coverPhHtml(t);
  // Item 1/3 — progress bar replaces the old 20-dot pipeline strip. Green
  // fill only once actually published; otherwise a muted gold shows partial
  // completion, keeping green reserved for "done" per David's instruction.
  const totalStages=t.pipeline.stages.length;
  // Round 12, item 2d — 'Not Required' counts toward the progress bar same
  // as 'Complete' (same "nothing outstanding" equivalence, see cycleStage()
  // comment above).
  const doneStages=t.pipeline.stages.filter(s=>s.status==='Complete'||s.status==='Not Required').length;
  const pct=totalStages?Math.round(doneStages/totalStages*100):0;
  // Round 52 — was purely isPublished(t)-driven (see that Round 45 comment,
  // now stale); switched to isPublishedForDisplay(t) so a manual Print
  // Status "In Print" override fills/labels this bar the same way the
  // deadline pill above it already does, instead of the two disagreeing.
  const barDone=isPublishedForDisplay(t);
  // Round 45 — label reads 'In Print' now, not 'Published' (In Print/
  // Published merge, see PRINT_STATUS_OVERRIDES comment).
  const progressHtml=`<div class="progress-wrap"><div class="progress-track"><div class="progress-fill ${barDone?'done':''}" style="width:${barDone?100:pct}%"></div></div><div class="progress-label">${barDone?'In Print':doneStages+'/'+totalStages}</div></div>`;
  const info=computeDayInfo(t);
  const deadlineHtml=`<div class="card-deadline ${info.colorClass}">${esc(info.label)}</div>`;
  const ik=imprintKey(t.imprint);
  // Round 10, item 3 — Street Date / Soft Date, added to the card when they
  // exist (omitted entirely, not shown as an empty placeholder, when blank —
  // most titles this early only have one or neither set).
  const cardDateParts=[];
  if(t.dates.streetDate) cardDateParts.push(`<span>Street: ${esc(formatDate(t.dates.streetDate))}</span>`);
  if(t.dates.softDate) cardDateParts.push(`<span>Soft: ${esc(formatDate(t.dates.softDate))}</span>`);
  const cardDatesHtml = cardDateParts.length ? `<div class="card-dates">${cardDateParts.join('')}</div>` : '';
  // Round 13 (2026-08-12) — card-view imprint dot removed entirely per
  // David (not shrunk back down, gone). The .imprint-dot CLASS itself is
  // untouched and still used in the detail view's title row below (this was
  // scoped to the Dashboard card only, see index.html's .imprint-dot
  // comment). The 5px top-border imprint colour bar (index.html, item 6's
  // other half) is a separate element and stays.
  return `<div class="book-card" data-imprint="${ik}" onclick="gotoDetail('${t.id}')">${attn}
    <div class="book-cover">${cover}</div>
    <div class="card-info">
      <div class="card-title-row"><span class="card-title">${esc(t.title)}</span></div>
      ${t.authors?`<div class="card-author">${esc(contributorLabel(t))}</div>`:''}
      ${cardDatesHtml}
      ${deadlineHtml}
    </div>
    <div class="card-footer">${progressHtml}</div>
  </div>`;
}

// ─── DETAIL VIEW ───
function renderDetail(){
  const t=getTitle(selectedId);
  if(!t){gotoTitles();return;}
  // Round 20 (2026-08-19) — every real detail-page open re-records this
  // title at the top of Recently Viewed (see the RECENTLY VIEWED block
  // below toggleAccord() for the full feature). Deliberately unconditional
  // here (not just on first open) — renderDetail() only runs once per
  // navigation-in (gotoDetail()->render()), never on the debounced field
  // edits that happen while already viewing a title, so this can't spam the
  // list. recordRecentlyViewed() resets this title's stored section/offset
  // back to 'top' on every fresh open, which is correct for a normal open —
  // openFromRecentlyViewed() (below) overrides that back to the saved
  // position immediately afterward for the one case that needs it.
  recordRecentlyViewed(t);
  const main=document.getElementById('main');
  const pd=effPrintDate(t);
  const info=computeDayInfo(t);
  // Round 10, item 4 — computeDayInfo()'s generic no-date fallback (kind
  // 'nodate' with no hasStreet flag, literal label 'Not scheduled') is
  // suppressed here specifically: printStatusPill() just below already
  // shows the same thing via the read-only Print Status pill (was
  // statusEditSelect()'s Status badge pre-Round-43), so on a title with
  // neither dates nor pipeline activity the two used to say essentially the
  // same thing side by side. The 'Street: [date]' variant (hasStreet:true)
  // and the real day-count/overdue variants aren't duplicated by the pill,
  // so those still render exactly as before.
  // Round 43 (2026-09-04), MOCKUP — this span gets its own id now
  // (streetbox-days-<id>) so updateDaysDisplay() can keep it live too. It
  // was ALREADY a static snapshot from the last full renderDetail() before
  // this round — same latent staleness the read-only pill would otherwise
  // have shipped with (caught live in this dev preview: setting Print
  // Status left this exact text showing the old "OVERDUE" right next to
  // the pill it now visibly contradicted, a pre-existing gap this round's
  // testing surfaced rather than one it introduced — folded into the same
  // fix since both read off computeDayInfo() and sit inches apart).
  const suppressGenericNoDate = info.kind==='nodate' && !info.hasStreet;
  const daysHtml = suppressGenericNoDate ? '' : `<span id="streetbox-days-${t.id}" class="card-deadline ${info.colorClass}" style="font-size:.85rem">${esc(info.kind==='overdue'?'OVERDUE':info.label)}</span>`;
  // Badge: any legacy 'Completed'/'Released' literal is remapped to
  // 'Complete' at load (normalizeStatus(), Round 27) so this always sees the
  // single canonical value; badge-complete is the one style for "done".
  // (Round 9: factored into statusBadgeClass() so statusEditSelect() below
  // can share it.)
  // 2026-07-15: real thumbnail if a Cover Image URL is set (see renderCard()
  // for why this is a pasted direct URL rather than a Graph API fetch),
  // same onerror fallback pattern as the card grid.
  const coverPlaceholder=`<div class="cover-ph"><div class="cover-ph-h">B</div><div class="cover-ph-title">${esc(t.title)}</div></div>`;
  // Round 6, item 1 — onerror/onload now point at onCoverImgError()/
  // onCoverImgLoad() (see those for the OneDrive-vs-generic-failure
  // distinction) instead of the old silent outerHTML swap.
  const coverHtml=t.coverThumbnailFile
    ? `<img src="${esc(t.coverThumbnailFile)}" alt="${esc(t.title)} cover" onerror="onCoverImgError('${t.id}',this)" onload="onCoverImgLoad('${t.id}')">`
    : coverPlaceholder;
  const detailStrip=t.pipeline.stages.map((s,i)=>`<div class="detail-p-dot" style="background:${dotColor(s.status)}" title="${esc(s.name)}: ${esc(s.status)}" onclick="cycleStage('${t.id}',${i})"></div>`).join('');
  const accordionHtml=SECTION_KEYS.map(k=>renderAccordionSection(t,k)).join('');
  // Item 8 (Round 2) — jump-nav converted from a sticky HORIZONTAL bar
  // (needed horizontal scrolling to see every item — the whole complaint)
  // into a floating vertical sidebar to the left of the content column
  // (.toc-sidenav, see index.html; collapses back to a horizontal bar under
  // 900px via media query). Labels no longer strip a leading "N. " prefix
  // via regex — SECTION_LABELS builds its own numbering dynamically now
  // (see the SECTION_KEYS/SECTION_LABELS block above), so the label text is
  // already just the plain name.
  // Item 9b (2026-08-11) — href kept (right-click/open-in-new-tab/no-JS
  // fallback still works, native anchor scroll still fires) but the actual
  // click is intercepted by jumpToSection(), which forces the target
  // section open (if collapsed) before scrolling to it — see that
  // function's comment for why a plain href alone wasn't enough.
  // data-section-key lets the scroll-spy (item 9a, setupSectionScrollSpy())
  // find/mark the right sidebar item without re-deriving it from the DOM.
  // Round 13 (2026-08-12) — "Top" entry added as the first/topmost sidebar
  // item, per David: the top box (cover/title/author/etc) wasn't reachable
  // from the sidebar before, only the numbered sections below it. Not part
  // of SECTION_KEYS/renderAccordionSection() — it's not a collapsible
  // accordion section, just a plain scroll target — so it's a separate
  // hand-written <a> prepended to the same nav, sharing the identical
  // click-to-scroll/active-highlight mechanics via jumpToTop() and the
  // 'top' data-section-key (see jumpToTop()/updateSectionScrollSpy() below).
  // Round 42 (2026-09-03) — subtle sidebar banding by SECTION_GROUPS
  // (commercial/content/production/wrapup): the first item of a new group
  // gets a little extra top space + a faint divider line (.toc-group-start,
  // CSS in index.html) rather than a hard section break or a text label —
  // David's own word was "subtly" when he asked about this.
  let _prevGroup=SECTION_GROUPS[SECTION_KEYS[0]]; // seeded so the very first section (right under "Top") never gets a redundant divider
  const tocNavHtml=`<nav class="toc-sidenav" id="toc-nav"><a class="toc-side-item" data-section-key="top" href="#dtop-${t.id}" onclick="jumpToTop('${t.id}');return false;">Top</a><a class="toc-side-item" data-section-key="glance" href="#gl-${t.id}" onclick="jumpToGlance('${t.id}');return false;">At a glance</a>${SECTION_KEYS.map(k=>{
    const grp=SECTION_GROUPS[k];
    const isGroupStart = grp!==_prevGroup;
    _prevGroup=grp;
    return `<a class="toc-side-item${isGroupStart?' toc-group-start':''}" data-section-key="${k}" href="#asec-${t.id}-${k}" onclick="jumpToSection('${t.id}','${k}');return false;">${esc(SECTION_LABEL_TEXT[k]||k)}</a>`;
  }).join('')}</nav>`;
  // Round 42 (2026-09-03) — David's full title-block redesign, approved via
  // Mia's mockup (see feedback_bph_scope_and_mockup_first memory for the
  // standing "mockup before live" rule this followed):
  //  - imprint dot removed from the title row entirely — replaced with a
  //    corner ribbon on the cover thumbnail itself (imprintRibbonHtml below).
  //  - imprint SELECT moved out of this box into Dates & Scheduling
  //    (renderDates()) — no longer rendered here at all.
  //  - subtitle/author restyled (CSS: same font as title, no italics,
  //    author slightly smaller) — see .detail-subtitle-input/.detail-
  //    author-input in index.html.
  //  - author role pill moved to AFTER the name (was before) — David's
  //    brief asked the question, Mia's recommendation (approved) was
  //    "after": the name is the scannable part, the pill is a qualifier.
  //  - new order: Title → Subtitle → Author → Street date (own boxed,
  //    prominent line) → Progress dropdown (status select, not full-width —
  //    Round 43 (2026-09-04) replaced this with printStatusPill(t), a
  //    read-only mirror of Dates & Scheduling's Print Status; see that
  //    function's comment) → Pipeline strip (bigger, full box width).
  const imprintRibbonHtml=`<div class="detail-imprint-ribbon" data-imprint="${imprintKey(t.imprint)}">${esc(imprintName(t.imprint))}</div>`;
  const streetPrintHtml = (t.dates.streetDate || (pd&&!isPublished(t)) || daysHtml)
    ? `<div class="detail-streetbox">${t.dates.streetDate?`<span>Street: ${esc(formatDate(t.dates.streetDate))}</span>`:''}${pd&&!isPublished(t)?`<span>Print: ${esc(formatDate(pd))}</span>`:''}${daysHtml}</div>`
    : '';
  main.innerHTML=`
    <div class="detail-header-row">
      <button class="detail-back" onclick="gotoTitles()">&#8592; All Titles</button>
      <button class="btn-delete-title" onclick="openDeleteConfirm('${t.id}')" title="Permanently delete this title">Delete Title&hellip;</button>
    </div>
    <div class="detail-layout">
      ${tocNavHtml}
      <div class="detail-content">
        <div class="detail-merged-box" id="dtop-${t.id}">
          <div class="detail-top-grid">
            <div class="detail-cover" title="Set the Cover Image URL below to show a real thumbnail here">${coverHtml}${imprintRibbonHtml}</div>
            <div class="detail-info">
              <div class="detail-title-row"><input type="text" class="detail-title-input" id="f-${t.id}-title" value="${esc(t.title)}" placeholder="Title" oninput="onDetailFieldChange('${t.id}','title',this.value)"></div>
              <input type="text" class="detail-subtitle-input" id="f-${t.id}-subtitle" value="${esc(t.subtitle)}" placeholder="Subtitle (optional)" oninput="onDetailFieldChange('${t.id}','subtitle',this.value)">
              <div class="detail-author-row">
                <input type="text" class="detail-author-input" id="f-${t.id}-authors" value="${esc(t.authors)}" placeholder="Author/Editor name(s)" oninput="onDetailFieldChange('${t.id}','authors',this.value)">
                ${contribRoleSelectHtml(`f-${t.id}-contribRole`,t.id,t.authorInfo.contributorRole)}
              </div>
              ${t.authors?`<div class="detail-author-preview" id="detail-author-preview-${t.id}">Displays as: “${esc(contributorLabel(t))}”</div>`:''}
              ${productUrlRowHtml(t)}
              ${streetPrintHtml}
              <div class="detail-meta-row detail-progress-row">${printStatusPill(t)}</div>
              <div class="detail-strip-wrap">
                <div class="detail-strip-label">Production Pipeline — click to cycle status</div>
                <div class="detail-strip detail-strip-lg" id="detail-strip-${t.id}">${detailStrip}</div>
              </div>
            </div>
          </div>
          <div class="detail-dashed-divider"></div>
          ${renderLinksStrip(t)}
          ${pjInScope(t)?pjDetailHtml(t):''}
        </div>
        ${typeof glanceSectionHtml==='function'?glanceSectionHtml(t):''}
        ${renderExportButtons(t)}
        ${renderKeyContacts(t)}
        <div class="accordion" id="accordion-${t.id}">${accordionHtml}</div>
      </div>
    </div>`;
  autoGrowAll(main);
  // PO Tracker data isn't in the row payload (it lives in a different
  // spreadsheet, fetched on demand). Round 6 — PO Tracker no longer defaults
  // open (item 4), so this only fires here if the section happens to
  // already be open (accordionOpen carried over from earlier this session,
  // e.g. navigating away and back) and hasn't been fetched yet; the normal
  // first-open case is handled by toggleAccord() itself.
  if(isOpen(t.id,'poTracker') && !poTrackerLoadedFor[t.id]){ poTrackerLoadedFor[t.id]=true; loadPoTrackerFor(t.id); }
  if(isOpen(t.id,'printChecks') && typeof pckOpen==='function') pckOpen(t.id); // Round 93
  if(typeof glanceOpen==='function') glanceOpen(t.id); // r124 At a glance panel (read-only)
  if(pjInScope(t)) loadXeroPoCache().then(()=>pjFillDetail(t.id)).catch(()=>{}); // Round 91
  // Round 13 (2026-08-12) — was SECTION_KEYS[0] ('dates'); the detail view
  // actually opens scrolled to the top box, not "Dates & Scheduling", so
  // 'top' is the correct initial highlight now that it's a real sidebar
  // entry (matches what updateSectionScrollSpy()'s own fallback does).
  setActiveSideNavItem('top'); // sensible default until the first scroll tick fires
}

// New fields from brief §3: images folder link + working folder link
// (reveal helper).
//
// Cover Image URL (added 2026-07-15): a direct link to a single image file,
// separate from the Images Folder link above (which stays a plain folder
// link David opens by hand — no thumbnail rendering happens from it). See
// the long comment in renderCard() for why: a Microsoft Graph API OAuth app
// and OneDrive's "anonymous" thumbnail endpoint were both tried against a
// real title's folder link first and both require the same kind of auth
// dependency as a full Graph integration, so this deliberately trades one
// manual paste-in step per title for something that can never silently
// break.
//
// UPDATE 2026-07-15 (same day): a real David-pasted 1drv.ms link
// (JACKsploitation) turned out NOT to work — 1drv.ms short links resolve to
// OneDrive's HTML viewer page (onedrive.live.com/?qt=allmyphotos...), not
// raw image bytes, so <img src> gets HTML (or a 403 when unauthenticated)
// and silently falls back to the placeholder. Confirmed live by fetching
// the exact URL and inspecting the redirect chain/content-type. So: for the
// 26 launch titles this field is now bulk-populated with repo-relative
// paths (covers/<title_id>.jpg, committed straight into this repo's
// /covers/ folder from David's locally-synced OneDrive
// "_IMAGES & COVERS & LOGOS" folders — no OneDrive link, no auth, nothing
// that can break while David's away from his desk) rather than pasted
// OneDrive share links. type="text" (not "url") so a relative path like
// that doesn't trip native browser URL-validation styling. A plain
// publicly-hosted absolute URL still works fine in this field for any
// future title — a 1drv.ms/onedrive.live.com share link will NOT, per the
// above; use a direct file host or add the image to /covers/ instead.
//
// Round 10, item 6 — these three fields, previously loose inside the
// title/cover panel (detail-info), are now pulled into their own small
// bordered/backgrounded strip directly under it (renderLinksStrip below,
// renamed from renderFolderLinksRow) — same visual pattern as the Key
// Contacts box (.key-contacts-box), rather than fields floating inside the
// title block. David chose this over relocating them into the jump-nav
// sidebar (flagged as impractical live: too narrow/dark for real text
// inputs, and collapses under 900px).
// Round 10, item 9 — a short inline help note used to sit under the Cover
// Image URL field, documenting the GitHub-upload workflow David uses
// himself (repo's covers/ folder → Add file → Upload files → commit → paste
// the resulting covers/<filename> path back in here).
// Round 11, items 2b/2c (2026-08-11) — restyled to lead with the same
// pill-button aesthetic as .btn-export ("View HTML Output ↗" etc, David's
// explicit reference point) instead of showing the raw bold path as the
// primary visual — see the CSS comment above .link-action-row/.link-value-
// edit in index.html for the full reasoning. Functionality unchanged: same
// fc()/onCoverUrlChange() handlers, same openImagesFolder()/
// revealWorkingFolder() actions, same field ids.
// Round 23, item 1 (2026-08-20) — all three groups now share the exact same
// internal order (button/action row on top, editable link/path value below
// it) so the three-across row reads as one consistent pattern instead of
// Cover Image URL being the odd one out (it used to lead with the input,
// button underneath). Images Folder/Working Folder were already button-on-
// top; only Cover Image URL's internal order changed here — its handlers,
// ids and .folder-links-row/.folder-link-group CSS (already a 3-up flex
// row, gap:16px, wraps under 900px) are untouched.
// Round 23, item 2 — David's own words: multi-step instructions like the old
// "go to covers folder → Add file → Upload files → drag → commit → paste
// the path back in" note aren't something he'll remember/follow from a
// tooltip. Replaced with a single plain clickable link straight to this
// repo's live /covers/ folder page on github.com (build it the same way
// coverGithubUrl() builds a per-file blob link, just pointed at the folder
// itself via /tree/<branch>/covers rather than a specific file).
// Round 28 (2026-08-26), David request — three changes to this strip:
// (1) Images Folder / Working Folder each gain a root-level quick-access
// link (below the per-title input, same field-help slot pattern the Cover
// Image URL field already uses for its /covers/ link) — David's own
// reasoning: he wants a one-click way to get to the ROOT folder so he can
// find the right per-book subfolder and copy ITS link back into the field
// above, not a link to a specific book. Images Folder root points at the
// real OneDrive web URL for the root images folder (confirmed live via
// browser 2026-08-26 — see IMAGES_FOLDER_ROOT_URL below); Working Folder
// root reuses the exact same local reveal-helper mechanism
// revealWorkingFolder() already uses (book_reveal_helper.py on :8744), just
// against the fixed WORKING_FOLDER_ROOT path instead of a per-title one —
// see revealWorkingFolderRoot() below.
// (2) New fourth field, Author Bookkeeping (Google Drive) — same button +
// editable input + lock-toggle pattern as Images Folder/Working Folder,
// left blank per-title by default, no root-link (nothing to browse to by
// default, unlike the other two — it's one Sheet/Drive link per author,
// pasted in by hand same as the others originally were before root links
// existed). Data-wise this is a NEW persisted field — added as a new key
// inside the existing productionNotes_json blob (see pn.authorBookkeepingLink
// in rowToTitle() above and titleToRow() below), NOT a new raw Sheet column:
// adding a real column (the imagesFolderLink/workingFolderLink pattern) was
// tried first directly against the live "Book Production Titles" Sheet but
// got blocked by the session's own permission guard on committing the header
// cell — a live production-schema write needs a real confirm, so it was
// flagged rather than forced through. The JSON-blob route needs no Sheet
// edit at all and is the same mechanism already proven safe by
// releaseNote/pagesBreakdown in earlier rounds.
// (3) All four groups' button + input sized down specifically for this box
// (see .links-strip-box .btn-export / .links-strip-box .link-value-edit in
// index.html) — David's reasoning: these are one-time fills per book, just
// glanced at on a title card, not something that needs the same visual
// weight as View HTML Output/View Word File below (which share the base
// .btn-export class and stay full-size — scoped via the .links-strip-box
// ancestor selector rather than shrinking .btn-export itself so nothing
// else using that class anywhere in the app is affected).
const IMAGES_FOLDER_ROOT_URL='https://onedrive.live.com/my?id=%2Fpersonal%2F57fd0e54449e2748%2FDocuments%2F%5FIMAGES%20%26%20COVERS%20%26%20LOGOS';
// Round 29 (2026-08-26, David request) — static quick-access link to the
// master Author Bookkeeping sheet, same field-help pattern as Images
// Folder root / Cover Image URL's covers-folder link above: a fixed URL
// (not built per-book) so David can jump to the master sheet, find/copy the
// right reference, then paste a per-book link into the field itself.
const AUTHOR_BOOKKEEPING_MASTER_URL='https://docs.google.com/spreadsheets/d/1SeOIraiokeUiKHd5Bbrcs6OS88xjd_-bSZzaXQ5b_ms/edit?gid=622271452#gid=622271452';
function renderLinksStrip(t){
  const id=t.id;
  const imgSet=!!(t.imagesFolderLink&&t.imagesFolderLink.trim());
  const wfSet=!!(t.workingFolderLink&&t.workingFolderLink.trim());
  const coverSet=!!(t.coverThumbnailFile&&t.coverThumbnailFile.trim());
  const abSet=!!(t.authorBookkeepingLink&&t.authorBookkeepingLink.trim());
  // Round 22, item 1 — lock state for all three fields, computed per-render
  // (see linkLockRow(): defaults to locked once a value exists, unlocked
  // while genuinely empty). Round 22, item 2 — real github.com link for the
  // cover, built from whatever's actually in coverThumbnailFile right now.
  // Round 28 — same lock treatment extended to the new Author Bookkeeping field.
  const coverLocked=linkLockRow(id,'coverThumbnailFile',coverSet);
  const imgLocked=linkLockRow(id,'imagesFolderLink',imgSet);
  const wfLocked=linkLockRow(id,'workingFolderLink',wfSet);
  const abLocked=linkLockRow(id,'authorBookkeepingLink',abSet);
  const ghUrl=coverGithubUrl(t.coverThumbnailFile);
  const coversFolderUrl=`https://github.com/${GITHUB_REPO}/tree/${GITHUB_REPO_BRANCH}/covers`;
  const lockBtn=(field,locked)=>`<button class="lock-btn ${locked?'locked':'unlocked'}" title="${locked?'Locked — click to unlock and edit':'Unlocked — click to lock again'}" onclick="toggleLinkLock('${id}','${field}')">${locked?'&#128274;':'&#128275;'}</button>`;
  // Round 42 (2026-09-03) — no longer its own boxed section: David asked
  // for this merged visually into the title block above, divided by a
  // dashed line rather than a separate box. renderDetail() now supplies
  // the box chrome (.detail-merged-box) and the divider; this function
  // just returns its label + rows, unwrapped.
  return `<div class="links-strip-inner">
    <div class="links-strip-label">Cover &amp; Folder Links</div>
    <div class="folder-links-row">
      <div class="folder-link-group">
        <label class="field-label">Cover Image URL</label>
        <div class="link-action-row">
          <button class="btn btn-export ${ghUrl?'':'is-empty'}" type="button" onclick="openCoverGithubPage('${id}')">${ghUrl?'View on GitHub':'No Cover Set Yet'} &#8599;</button>
        </div>
        <div class="link-lock-row">
          <input type="text" class="link-value-edit" id="f-${id}-coverThumbnailFile" value="${esc(t.coverThumbnailFile)}" ${coverLocked?'readonly':''} placeholder="Not set — paste the filename (e.g. title-id.jpg) or a direct image URL" oninput="onCoverUrlChange('${id}',this.value)">
          ${lockBtn('coverThumbnailFile',coverLocked)}
        </div>
        <div class="cover-url-msg" id="cover-url-msg-${id}"></div>
        <div class="field-help">To add a new cover, upload it here: <a href="${coversFolderUrl}" target="_blank" rel="noopener">${coversFolderUrl}</a></div>
      </div>
      <div class="folder-link-group">
        <label class="field-label">Images Folder (OneDrive)</label>
        <div class="link-action-row">
          <button class="btn btn-export ${imgSet?'':'is-empty'}" type="button" onclick="openImagesFolder('${id}')">${imgSet?'Open Images Folder':'No Images Folder Set'} &#8599;</button>
        </div>
        <div class="link-lock-row">
          <input type="url" class="link-value-edit" id="f-${id}-imagesFolderLink" value="${esc(t.imagesFolderLink)}" ${imgLocked?'readonly':''} placeholder="Not set — paste a OneDrive folder link" oninput="fc('${id}','imagesFolderLink',this.value)">
          ${lockBtn('imagesFolderLink',imgLocked)}
        </div>
        <div class="field-help">Browse the root folder to find this title's subfolder: <a href="${IMAGES_FOLDER_ROOT_URL}" target="_blank" rel="noopener">Images Folder root &#8599;</a></div>
      </div>
      <div class="folder-link-group">
        <label class="field-label">Working Folder (local)</label>
        <div class="link-action-row">
          <button class="btn btn-export ${wfSet?'':'is-empty'}" type="button" onclick="revealWorkingFolder('${id}')">${wfSet?'Reveal in Explorer':'No Working Folder Set'} &#128269;</button>
        </div>
        <div class="link-lock-row">
          <input type="text" class="link-value-edit" id="f-${id}-workingFolderLink" value="${esc(t.workingFolderLink)}" ${wfLocked?'readonly':''} placeholder="Not set — paste D:\\PROJECTS - BOOKS\\Book_…" oninput="fc('${id}','workingFolderLink',this.value)">
          ${lockBtn('workingFolderLink',wfLocked)}
        </div>
        <div class="field-help">Browse the root folder to find this title's subfolder: <a href="#" onclick="revealWorkingFolderRoot();return false;">Working Folder root &#128269;</a></div>
      </div>
      <div class="folder-link-group">
        <label class="field-label">Author Bookkeeping (Google)</label>
        <div class="link-action-row">
          <button class="btn btn-export ${abSet?'':'is-empty'}" type="button" onclick="openAuthorBookkeeping('${id}')">${abSet?'Open Bookkeeping Link':'No Bookkeeping Link Set'} &#8599;</button>
        </div>
        <div class="link-lock-row">
          <input type="url" class="link-value-edit" id="f-${id}-authorBookkeepingLink" value="${esc(t.authorBookkeepingLink)}" ${abLocked?'readonly':''} placeholder="Not set — paste a Google Drive link" oninput="fc('${id}','authorBookkeepingLink',this.value)">
          ${lockBtn('authorBookkeepingLink',abLocked)}
        </div>
        <div class="field-help">Find this title's reference in the master sheet: <a href="${AUTHOR_BOOKKEEPING_MASTER_URL}" target="_blank" rel="noopener">Author Bookkeeping master sheet &#8599;</a></div>
      </div>
    </div>
  </div>`;
}
// Round 6, item 1 — the field used to fail completely silently: a bad URL
// (almost always a pasted 1drv.ms/onedrive.live.com SHARE link, per the
// field's own placeholder warning — those resolve to OneDrive's HTML viewer
// page, not raw image bytes, so they can never load as a plain <img src>)
// just quietly fell back to the generic placeholder with zero feedback
// either way. onCoverImgError() below now distinguishes that specific,
// very-likely cause from a genuine generic load failure (wrong URL, deleted
// file, host down, etc.) and writes a real, visible message into the
// cover-url-msg-${id} box added next to the field in renderLinksStrip().
function looksLikeOneDriveShareLink(url){
  return /(^|\/\/)(1drv\.ms|onedrive\.live\.com)(\/|$|\?)/i.test(String(url||'').trim());
}
// Round 7, item 4 — third, distinct failure case: a raw local Windows file
// path (drive-letter path like C:\Users\...\cover.jpg, a D:\... path, a UNC
// \\server\share\... path, or a file:// URI). Confirmed as David's actual
// real-world mistake — copying a path out of a OneDrive-*synced* local
// folder rather than a real web link. Distinct from both the OneDrive
// share-link case above (that's still an http(s):// URL, just the wrong
// *kind* of URL) and a generic broken-link failure: a local path is a hard
// browser boundary — it can never resolve as a web <img src>, on this
// machine or any other, no matter how it's hosted, because the browser has
// no access to another machine's (or even this machine's) local
// filesystem from a page served over https://. Checked BEFORE the OneDrive
// case since it's the more specific, more actionable diagnosis.
function looksLikeLocalFilePath(url){
  const u=String(url||'').trim();
  if(!u) return false;
  return /^[A-Za-z]:[\\/]/.test(u) || /^\\\\/.test(u) || /^file:\/\//i.test(u);
}
function normalizeCoverPath(value){
  const v=String(value||'').trim();
  if(!v) return v;
  if(/^([a-z][a-z0-9+.-]*:)?\/\//i.test(v)) return v;
  if(/^covers\//i.test(v)) return v;
  return 'covers/'+v.replace(/^\/+/, '');
}
function onCoverImgError(titleId,imgEl){
  const t=getTitle(titleId);
  const placeholder=t?`<div class="cover-ph"><div class="cover-ph-h">B</div><div class="cover-ph-title">${esc(t.title)}</div></div>`:'';
  if(imgEl) imgEl.outerHTML=placeholder;
  const msgEl=document.getElementById('cover-url-msg-'+titleId);
  if(!msgEl||!t)return;
  const url=t.coverThumbnailFile||'';
  msgEl.innerHTML = looksLikeLocalFilePath(url)
    ? '<span class="cover-url-warn">&#9888; This looks like a file path on your own computer, not a web address — browsers can\'t load images this way, on any device (not even this one). Upload the file somewhere with a real web link first (a direct-image host, or this repo\'s /covers/ folder), then paste that URL here instead.</span>'
    : looksLikeOneDriveShareLink(url)
    ? '<span class="cover-url-warn">&#9888; This looks like a OneDrive share link (1drv.ms / onedrive.live.com) — those open a web viewer page, not raw image bytes, so it can\'t load here as a direct image. Use a direct-hosted image URL instead, or add the file to this repo\'s /covers/ folder and reference it as covers/&lt;title-id&gt;.jpg.</span>'
    : '<span class="cover-url-fail">&#9888; Couldn\'t load an image from this URL — check it\'s a direct, publicly-accessible image link (not a viewer page, share link, or something requiring sign-in).</span>';
}
function onCoverImgLoad(titleId){
  const msgEl=document.getElementById('cover-url-msg-'+titleId);
  if(msgEl) msgEl.innerHTML='';
}
// Updates the field, saves, and refreshes the visible detail-cover thumbnail
// immediately (rather than waiting on the next full renderDetail()) so
// David gets instant feedback that the URL he pasted actually renders — and
// now (round 6) clears/resets the feedback message for the new attempt, with
// onCoverImgError/onCoverImgLoad above populating it for real as the browser
// actually tries (and fails or succeeds) to load the new URL.
function onCoverUrlChange(titleId,value){
  const isLocalPath=looksLikeLocalFilePath(value);
  const toSave=isLocalPath?value:normalizeCoverPath(value);
  fc(titleId,'coverThumbnailFile',toSave);
  const t=getTitle(titleId);if(!t)return;
  const msgEl=document.getElementById('cover-url-msg-'+titleId);
  const coverEl=document.querySelector('.detail-cover');
  const placeholder=`<div class="cover-ph"><div class="cover-ph-h">B</div><div class="cover-ph-title">${esc(t.title)}</div></div>`;
  // Round 7, item 4 — a local file path is a known dead end (see
  // looksLikeLocalFilePath()), so there's no point even attempting the
  // <img> load and waiting on its onerror to fire — show the specific
  // warning immediately and skip straight to the placeholder.
  if(isLocalPath){
    if(msgEl) msgEl.innerHTML='<span class="cover-url-warn">&#9888; This looks like a file path on your own computer, not a web address — browsers can\'t load images this way, on any device (not even this one). Upload the file somewhere with a real web link first (a direct-image host, or this repo\'s /covers/ folder), then paste that URL here instead.</span>';
    if(coverEl) coverEl.innerHTML=placeholder;
    return;
  }
  if(msgEl) msgEl.innerHTML='';
  if(!coverEl)return;
  coverEl.innerHTML = toSave
    ? `<img src="${esc(toSave)}" alt="${esc(t.title)} cover" onerror="onCoverImgError('${titleId}',this)" onload="onCoverImgLoad('${titleId}')">`
    : placeholder;
}
function openImagesFolder(titleId){
  const t=getTitle(titleId);if(!t||!t.imagesFolderLink){alert('No images folder link set for this title yet.');return;}
  window.open(t.imagesFolderLink,'_blank','noopener');
}
// Round 28 (2026-08-26) — same shape as openImagesFolder() above, just for
// the new Author Bookkeeping (Google Drive) field.
function openAuthorBookkeeping(titleId){
  const t=getTitle(titleId);if(!t||!t.authorBookkeepingLink){alert('No author bookkeeping link set for this title yet.');return;}
  window.open(t.authorBookkeepingLink,'_blank','noopener');
}
// Round 22, item 2 — David's own words: "a plain URL to the github page in
// question would be 100 times better" than what the Cover Image URL field
// currently gives him. Checked live first: coverThumbnailFile is already
// (per Round 10 item 9's own field-help text, and the actual live data —
// e.g. covers/Awaiting Cover - 600.jpg, covers/last-orgy-by-the-cemetery.jpg)
// almost always a path relative to THIS repo's own /covers/ folder, which
// David uploads to by hand via github.com's web UI — so the one thing
// missing was a direct link to that file's real github.com page (where he
// can actually see/replace/manage it), as opposed to only ever seeing it
// rendered as an <img> or as a raw unclickable path string. This repo (see
// `git remote -v`) is Netherleys/book-production-hub, deployed off `main`.
const GITHUB_REPO='Netherleys/book-production-hub';
const GITHUB_REPO_BRANCH='main';
function coverGithubUrl(val){
  const v=String(val||'').trim();
  if(!v) return '';
  // Already a raw.githubusercontent.com URL (the direct-bytes form of a
  // file in this same repo) — rewrite to the browsable github.com/.../blob
  // page rather than linking straight at the raw bytes.
  const raw=v.match(/^https?:\/\/raw\.githubusercontent\.com\/([^\/]+\/[^\/]+)\/([^\/]+)\/(.+)$/i);
  if(raw) return `https://github.com/${raw[1]}/blob/${raw[2]}/${raw[3]}`;
  // Any other absolute URL (an externally-hosted direct-image link, not in
  // this repo at all) — nothing to rewrite; it's already "a plain URL",
  // just not a github.com one, so open it as-is rather than guessing.
  if(/^https?:\/\//i.test(v)) return v;
  // The normal case: a repo-relative path like covers/<filename> — build
  // the real github.com blob page for it.
  return `https://github.com/${GITHUB_REPO}/blob/${GITHUB_REPO_BRANCH}/${v.replace(/^\/+/,'')}`;
}
function openCoverGithubPage(titleId){
  const t=getTitle(titleId);if(!t)return;
  const url=coverGithubUrl(t.coverThumbnailFile);
  if(!url){alert('No cover image set for this title yet.');return;}
  window.open(url,'_blank','noopener');
}
// Reveal-in-Explorer, same fetch pattern as Photo Gallery's
// revealInExplorer() in js/gallery.js (1.2s timeout, GET ?path=, treat any
// non-ok/failed fetch as "helper not running" and fall back). Book
// Production Hub has no FileSystemDirectoryHandle / "Connect Library"
// concept, so there's no Layer-2 native-picker fallback to reuse here like
// gallery.js has — on failure this instead surfaces the raw path so David
// can navigate to it by hand. Documented as a scoped-down fallback in the
// build report, not a silent gap.
// 2026-08-11 (Marcus Webb, David's batch, item 2a) — book_reveal_helper.py
// now auto-starts silently at every Windows logon (a Startup-folder shortcut
// launching it headless via pythonw.exe — see the .py file's own docstring
// and the shortcut's own Description field for the full reasoning), so "is
// it running?" should no longer be the live question most of the time.
// What this function fixes on the JS side: it used to treat EVERY non-ok
// response identically to "unreachable", even when the helper answered
// perfectly fine with a specific reason (403 = path outside the allowed
// D:\PROJECTS - BOOKS root, 404 = path doesn't exist on disk) — genuinely
// misleading David toward "is the helper running?" when the real problem
// was the PATH. (Confirmed live 2026-08-11 against David's own "Last Orgy
// By The Cemetery" example: its Working Folder field currently holds a
// C:\...\OneDrive\_IMAGES & COVERS & LOGOS\... path, NOT the real
// D:\PROJECTS - BOOKS\Book_Last Orgy By The Cemetery working folder that
// actually exists on disk — that's a second, independent reason this
// specific title's reveal was failing, flagged separately in the build
// report rather than silently corrected, since it's David's data, not a
// code bug.) Now surfaces the helper's own JSON error message when it has
// one, and only falls back to the generic "is it running" message for a
// genuine network failure/timeout.
async function revealWorkingFolder(titleId){
  const t=getTitle(titleId);if(!t)return;
  const path=t.workingFolderLink;
  if(!path){alert('No working folder path set for this title yet.');return;}
  const helperUrl=(CFG.BOOK_REVEAL_HELPER_URL||'http://127.0.0.1:8744')+'/reveal';
  let resp=null;
  try{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),1200);
    resp=await fetch(helperUrl+'?path='+encodeURIComponent(path),{signal:controller.signal});
    clearTimeout(timer);
    if(resp.ok)return; // Explorer opened by the helper — done.
    console.warn('Reveal helper responded but not OK (status '+resp.status+').');
  }catch(e){
    console.warn('Reveal helper not reachable (is book_reveal_helper.py running?):',e);
  }
  // Fallback: no live-folder-handle mechanism in this app (see note above)
  // — give David the path directly so he can navigate to it himself, plus
  // the most specific reason available.
  try{ await navigator.clipboard.writeText(path); }catch(e){}
  let reason='Could not reach the local reveal helper (is book_reveal_helper.py running on port 8744? — it should now auto-start at Windows logon; if it still isn\'t, double-click start_book_reveal_helper.bat in the Book Production Hub folder).';
  if(resp){
    try{
      const body=await resp.json();
      if(body&&body.error) reason='Reveal helper reached, but refused: '+body.error+(resp.status===403?' — check the Working Folder path for this title is really under D:\\PROJECTS - BOOKS\\.':'');
    }catch(e2){ reason='Reveal helper responded with an error (status '+resp.status+').'; }
  }
  alert(reason+'\n\nPath copied to clipboard:\n'+path);
}
// Round 28 (2026-08-26), item 2 — root-folder quick-access companion to
// revealWorkingFolder() above: same helper, same 127.0.0.1:8744/reveal
// endpoint and same fetch/timeout/fallback shape, just always the fixed
// WORKING_FOLDER_ROOT path instead of a per-title one, so David can browse
// straight to D:\PROJECTS - BOOKS and find a book's actual subfolder to
// paste back into the field above — mirrors the Images Folder root link and
// the existing Cover Image URL /covers/ link. book_reveal_helper.py's own
// WORKING_FOLDER_ROOT allow-list (see that file) explicitly accepts the
// root path itself, not just subfolders under it, so this needs no helper-
// side change. Deliberately not reusing revealWorkingFolder(titleId)
// directly — that alerts+bails when no per-title path is set, which is the
// wrong message for this always-available root action.
const WORKING_FOLDER_ROOT='D:\\PROJECTS - BOOKS';
async function revealWorkingFolderRoot(){
  const path=WORKING_FOLDER_ROOT;
  const helperUrl=(CFG.BOOK_REVEAL_HELPER_URL||'http://127.0.0.1:8744')+'/reveal';
  let resp=null;
  try{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),1200);
    resp=await fetch(helperUrl+'?path='+encodeURIComponent(path),{signal:controller.signal});
    clearTimeout(timer);
    if(resp.ok)return; // Explorer opened by the helper — done.
    console.warn('Reveal helper responded but not OK (status '+resp.status+').');
  }catch(e){
    console.warn('Reveal helper not reachable (is book_reveal_helper.py running?):',e);
  }
  try{ await navigator.clipboard.writeText(path); }catch(e){}
  let reason='Could not reach the local reveal helper (is book_reveal_helper.py running on port 8744? — it should now auto-start at Windows logon; if it still isn\'t, double-click start_book_reveal_helper.bat in the Book Production Hub folder).';
  if(resp){
    try{
      const body=await resp.json();
      if(body&&body.error) reason='Reveal helper reached, but refused: '+body.error;
    }catch(e2){ reason='Reveal helper responded with an error (status '+resp.status+').'; }
  }
  alert('Couldn\'t open the root working folder automatically.\n\n'+reason+'\n\nPath copied to clipboard:\n'+path);
}

// Item 12 (Round 2) — new standalone "Key Contacts" block, sitting directly
// beneath the title/subtitle block (detail-top), NOT inside the numbered
// accordion list. Pulls Author Liaison (previously in the Author box) and
// PR Contact (previously in Publicity & Marketing) into one shared spot —
// both still write to the exact same data paths they always did
// (authorLiaison / publicity.prContact), so nothing about the underlying
// Sheet columns changes, only where these two fields are surfaced in the UI.
// Item 4 (Round 3) — Author Liaison was already a dropdown but hardcoded
// (David/Jen/Other) in source; PR Contact was still plain free text. Both
// now render from the same shared, growable contact list (see
// contactSelectHtml()/getContacts() above) instead — Author Liaison stops
// being a special hardcoded case, PR Contact gains the dropdown David asked
// for, and either field can grow the list via "+ Add new contact…".
// Round 71 (2026-10-10, David-approved) — Product page URL, shown at the top of
// the title page. ONE value: the same t.dist.productUrl the distributor page's
// Turnaround "Product page URL" row edits (saved in productionNotes_json.distributor).
function productUrlRowHtml(t){ const u=String(distGet(t).productUrl||'');
  return `<div class="detail-produrl"><label for="f-${t.id}-productUrl">Product page</label><input type="url" id="f-${t.id}-productUrl" value="${esc(u)}" placeholder="https://headpress.com/product/…" oninput="onProductUrlInput('${t.id}',this.value)" spellcheck="false"><a id="produrl-open-${t.id}" class="detail-produrl-open${/^https?:\/\//.test(u)?'':' is-hidden'}" href="${esc(/^https?:\/\//.test(u)?u:'#')}" target="_blank" rel="noopener" title="Open the product page">Open &#8599;</a></div>`; }
function onProductUrlInput(id,v){ const t=getTitle(id); if(!t) return; v=String(v||'').trim(); distGet(t).productUrl=v; debouncedSave(id);
  const a=document.getElementById('produrl-open-'+id); if(a){ const ok=/^https?:\/\//.test(v); a.classList.toggle('is-hidden',!ok); a.href=ok?v:'#'; } }
function renderKeyContacts(t){const id=t.id;
  return `<div class="key-contacts-box">
    <div class="key-contacts-label">Key Contacts</div>
    <div class="field-grid">
      ${frow('Author Liaison',contactSelectHtml(`f-${id}-liaison`,id,'authorLiaison',t.authorLiaison))}
      ${frow('PR Contact',contactSelectHtml(`f-${id}-prContact`,id,'publicity.prContact',t.publicity.prContact))}
    </div>
  </div>`;}

// Round 6, item 3 — the HTML/Word export buttons used to sit inside the
// Content & Marketing box (position 3 in the accordion), which only made
// sense back when the export only covered Content & Marketing's 6 fields
// (round 2/4). Now that the export covers the entire title record (item 2),
// it no longer belongs tucked inside one specific section — moved up here,
// next to Key Contacts, which is the one block that always renders above
// the numbered accordion regardless of which sections are open/closed.
// Round 10, item 7 — moved again, this time to sit directly beneath the new
// Cover & Folder Links strip (renderLinksStrip(), item 6) rather than next
// to Key Contacts. Buttons made a little bigger (.btn-export, up from
// .btn-sm) and the explanatory paragraph that used to sit next to them is
// deleted outright, per the brief — just the two buttons now.
function renderExportButtons(t){
  return `<div class="export-actions-row">
    <button class="btn btn-export" onclick="openHtmlOutput('${t.id}')">View HTML Output &#8599;</button>
    <button class="btn btn-export" onclick="downloadWordFile('${t.id}')">View Word File &#8681;</button>
    <button class="btn btn-export btn-dist" onclick="gotoDist('${t.id}')">Distributor Page: SCB · Turnaround &#8594;</button>
    ${kitBtnHtml(t,'title')}
  </div>`;
}

function renderAccordionSection(t,key){
  const st=getSectionStatus(t,key);
  const open=isOpen(t.id,key);
  const akey=`${t.id}-${key}`;
  // Item 30 — PO Tracker box made visually prominent (moved to position 2
  // in SECTION_KEYS above, defaults open, and gets its own highlight border
  // here) rather than reading as identical to every other accordion box.
  const prominentCls = key==='poTracker' ? ' po-prominent' : '';
  return `<div class="accord-section${prominentCls}" id="asec-${akey}">
    <div class="accord-header stripe-${st}" data-accord-header="${akey}" onclick="toggleAccord('${t.id}','${key}')">
      <div class="accord-header-inner">
        <span class="accord-label-group">
          <span class="accord-label">${SECTION_LABELS[key]||key}</span>
          <span class="accord-title-tag">${esc(t.title||'')}</span>
        </span>
        <span class="accord-arrow ${open?'open':''}">&#8250;</span>
      </div>
    </div>
    <div class="accord-body ${open?'open':''}" data-accord="${akey}">
      ${renderSectionBody(t,key)}
    </div>
  </div>`;
}
function renderSectionBody(t,key){
  switch(key){
    case 'commercial':return renderCommercial(t);
    case 'content':return renderContent(t);
    case 'author':return renderAuthor(t);
    case 'pipeline':return renderPipeline(t);
    case 'dates':return renderDates(t);
    case 'print':return renderPrint(t);
    case 'printChecks':return (typeof pckSectionHtml==='function')?pckSectionHtml(t):''; // Round 93
    case 'poTracker':return renderPoTracker(t);
    case 'publicity':return renderPublicity(t);
    case 'toc':return renderTOC(t);
    case 'productionNotes':return renderProductionNotes(t);
    case 'futureEdition':return renderFutureEdition(t);
    default:return '';
  }
}
// Round 6, item 4 — Pipeline/PO Tracker's early-return (which made them
// permanently un-collapsible) is removed; every section, including these
// two, now toggles the same way.
let poTrackerLoadedFor = {}; // titleId -> true once its live data has been fetched this session
// 2026-08-11 — toggleAccord() and the new jumpToSection() (item 9b) both
// need to "make a section open" (one toggles, one always-opens-never-
// closes), so the actual open/close mechanics are factored out here once.
// Item 6 fix included: autoexpand textareas (Selling Points/Quotes — the
// two taAuto() fields that couldn't be converted to richTa, see item 5's
// comment on why) size themselves via scrollHeight, which reads as 0 (or
// whatever CSS min-height happens to be) for any element inside a
// display:none ancestor — exactly the state a COLLAPSED accord-body sits
// in. Previously autoGrow() only ever ran once, globally, right after
// renderDetail() — for any section that was collapsed AT THAT MOMENT, its
// textareas got measured while invisible, baking in a wrong/tiny height
// that toggleAccord() (a plain class-toggle, no re-render) never
// recalculated on a later reopen. Fixed by re-running autoGrowAll() scoped
// to just this section's body every time it actually becomes visible.
function setAccordOpen(tid,key,openState){
  const k=`${tid}-${key}`;
  accordionOpen[k]=openState;
  const body=document.querySelector(`[data-accord="${k}"]`);
  if(body){ body.classList.toggle('open',openState); if(openState) autoGrowAll(body); }
  const hdr=document.querySelector(`[data-accord-header="${k}"]`);
  if(hdr){ const arr=hdr.querySelector('.accord-arrow'); if(arr) arr.classList.toggle('open',openState); }
  // PO Tracker's live-fetched tables (print estimates / PO & Invoice pulls)
  // used to load automatically because the section was always open on
  // render — now that it starts closed like everything else, kick the fetch
  // off the first time it's actually opened instead (once per title per
  // session; the "Loading…" placeholder in renderPoTracker() is what's
  // sitting there until this fires).
  if(key==='printChecks' && openState && typeof pckOpen==='function') pckOpen(tid); // Round 93
  if(key==='poTracker' && openState && !poTrackerLoadedFor[tid]){
    poTrackerLoadedFor[tid]=true;
    loadPoTrackerFor(tid);
  }
}
function toggleAccord(tid,key){
  const opening=!isOpen(tid,key);
  setAccordOpen(tid,key,opening);
  // Round 20 (2026-08-19) — David expanding a section (without necessarily
  // scrolling any further) is itself a meaningful "this is what I'm looking
  // at" signal for Recently Viewed's position-restore — see
  // updateRecentlyViewedPosition() below. Only on OPEN, not close: closing
  // a section isn't "I want to come back here", and the scroll-spy listener
  // (updateSectionScrollSpy()) will immediately supersede this with a more
  // precise offset anyway once David actually scrolls.
  if(opening) updateRecentlyViewedPosition(tid,key,0);
}
// Item 9b (2026-08-11) — clicking a sidebar item used to be a plain <a
// href="#asec-...">, which relies on the browser's native anchor-scroll —
// it scrolls to the section's OUTER box just fine, but does nothing to open
// it if it's currently collapsed, so David would land on an empty collapsed
// header rather than the content he clicked for. Now a real function: force
// the section open first (never closes an already-open one — this is a
// "take me there" action, not a toggle) via setAccordOpen(), THEN scroll.
// .accord-section already has scroll-margin-top set (index.html) to clear
// the fixed header, so a plain scrollIntoView is enough — no manual offset
// math needed here.
function jumpToSection(tid,key){
  if(!isOpen(tid,key)) setAccordOpen(tid,key,true);
  const el=document.getElementById(`asec-${tid}-${key}`);
  if(el) el.scrollIntoView({behavior:'smooth',block:'start'});
  setActiveSideNavItem(key);
}
// Round 13 (2026-08-12) — sidebar's new "Top" entry. No accordion section to
// force open here (.detail-top isn't collapsible, it's always visible), so
// this is just the scroll+highlight half of jumpToSection() above, aimed at
// #dtop-${tid} instead of an asec-* section.
function jumpToTop(tid){
  const el=document.getElementById(`dtop-${tid}`);
  if(el) el.scrollIntoView({behavior:'smooth',block:'start'});
  setActiveSideNavItem('top');
}
// Item 9a (2026-08-11) — scroll-spy active-state highlighting for the
// floating sidebar. The .toc-side-item.active CSS rule (index.html) already
// existed — it was written for this same feature but never actually wired
// up to anything in JS, so it's been permanently dead code until now.
function setActiveSideNavItem(key){
  document.querySelectorAll('.toc-side-item').forEach(a=>{
    a.classList.toggle('active', a.dataset.sectionKey===key);
  });
}
// Recomputes which section is "current" by finding the LAST accord-header
// whose top edge has scrolled up past a marker line just below the fixed
// app header, then falling back to the very first header if none has (i.e.
// David is still above/at the top of the content). Reading getBoundingClient
// Rect() for every header on each tick is cheap (11 sections, max) — no
// IntersectionObserver bookkeeping needed for something this small. Called
// from a rAF-throttled scroll listener (see window.addEventListener
// ('scroll', ...) below) so it costs nothing while idle and never runs more
// than once per animation frame while scrolling.
// 2026-08-11 — markerY MUST be >= .accord-section's own scroll-margin-top
// (index.html: calc(var(--hh) + 46px)) — caught live in dev-preview testing:
// with a smaller marker (was +24), jumpToSection()'s own scrollIntoView()
// lands a freshly-opened section's header at top≈hh+46, which sat BELOW the
// old +24 marker line — so the very next scroll-triggered recompute
// (scrollIntoView fires real scroll events) immediately reverted the
// highlight back to whatever section was active before the jump, undoing
// jumpToSection()'s own setActiveSideNavItem() call a moment later. +50
// clears the real +46 landing position with a small rounding buffer.
function updateSectionScrollSpy(){
  if(view!=='detail') return;
  const headers=document.querySelectorAll('.accord-header[data-accord-header]');
  if(!headers.length) return;
  const markerY=(parseInt(getComputedStyle(document.documentElement).getPropertyValue('--hh'))||60)+50;
  let best=null;
  headers.forEach(h=>{ if(h.getBoundingClientRect().top<=markerY) best=h; });
  // Round 13 (2026-08-12) — used to fall back to headers[0] ("Dates &
  // Scheduling") whenever no header had scrolled past the marker yet, which
  // was ANY time David was still looking at the top box, since it had no
  // sidebar entry of its own to fall back to instead. Now that it does
  // (jumpToTop()/the 'top' entry above), that's the correct highlight for
  // this case, not a false-positive "Dates & Scheduling".
  if(!best){
    const _gl=selectedId&&document.getElementById(`gl-${selectedId}`); // r124: At a glance entry
    setActiveSideNavItem(_gl&&_gl.getBoundingClientRect().top<=markerY?'glance':'top');
    // Round 20 (2026-08-19) — same "how far past its scroll-margin-anchored
    // top edge" measurement as the section case below, aimed at the fixed
    // #dtop-<id> box instead of an .accord-header, so Recently Viewed can
    // restore David to the exact scroll depth even when he left the page
    // scrolled somewhere inside the top box (before any accordion section).
    const dtop=selectedId&&document.getElementById(`dtop-${selectedId}`);
    updateRecentlyViewedPosition(selectedId,'top', dtop?Math.max(0,markerY-dtop.getBoundingClientRect().top):0);
    return;
  }
  const akey=best.getAttribute('data-accord-header'); // `${titleId}-${key}`
  if(!selectedId||!akey.startsWith(selectedId+'-')) return;
  const key=akey.slice(selectedId.length+1);
  setActiveSideNavItem(key);
  // Round 20 (2026-08-19) — pixels scrolled PAST this section's top edge
  // (beyond the marker line), so restoring later can reproduce roughly the
  // same visual depth into the section, not just "section is open". See
  // updateRecentlyViewedPosition()/restoreDetailPosition() below.
  updateRecentlyViewedPosition(selectedId,key,Math.max(0,markerY-best.getBoundingClientRect().top));
}
let scrollSpyTicking=false;
window.addEventListener('scroll', function(){
  if(scrollSpyTicking) return;
  scrollSpyTicking=true;
  requestAnimationFrame(()=>{ updateSectionScrollSpy(); scrollSpyTicking=false; });
}, {passive:true});

// ─── RECENTLY VIEWED (Round 20, 2026-08-19) ───
// David's problem: he's deep in a title, jumps to ISBN Manager/Quick Notes
// to check something, and has no way back except re-finding it via All
// Titles. Header dropdown (#rv-wrap, index.html — sits in the persistent
// #app-header, next to the nav tabs) lists the last few titles opened on
// this device and jumps straight back to one, INCLUDING the section/scroll
// depth David was actually looking at, not just the top of the title page.
// David-approved mockup: _mockups/recently_viewed_nav_mockup_2026-08-19.html.
//
// Same localStorage-per-device pattern already established for
// Contacts/Release Blocks/Printer Request text (see CONTACTS_LS_KEY /
// PRINTER_REQ_LS_PREFIX above) — a personal nav aid, not synced
// record-of-truth data, same accepted tradeoff: won't follow David to a
// different browser/device.
//
// JUDGEMENT CALL (flagged, not silently assumed) on how "position" is
// captured: this app's title detail page (renderDetail()) is ONE long
// scrolling page made of collapsible accordion sections (SECTION_KEYS),
// not separate tabs/routes — so "where David was" is really two things
// together: (a) which section was open/current, and (b) how far scrolled
// into it. Round 13 already built a scroll-spy (updateSectionScrollSpy())
// that knows the current section on every scroll tick, and a marker-line
// measurement it uses to find it — this piggybacks on both rather than
// adding a second, competing scroll-tracking mechanism:
//   - `section`: the SECTION_KEYS key (or 'top') the scroll-spy currently
//     considers active, updated live while viewing (updateSectionScrollSpy())
//     AND the instant a section is opened by hand (toggleAccord(), opening
//     only) so an expand-without-scrolling still counts as "this is what
//     I'm looking at".
//   - `offset`: pixels scrolled PAST that section's own top edge (same
//     scroll-margin-top marker line the scroll-spy already uses), so a
//     restore can land at roughly the same depth into a long section
//     (e.g. Content & Marketing), not just its header. Deliberately
//     RELATIVE to the section's own top rather than an absolute page
//     scrollY — absolute pixel offsets aren't reliable here because the
//     accordion's layout shifts depending on which OTHER sections happen
//     to be open above it; an offset anchored to the target section itself
//     survives that.
// Restoring is therefore: force the saved section open (or scroll to the
// fixed top box for 'top'), let one frame of layout settle, scrollIntoView
// to the section's top, then scroll the extra saved offset. Not
// pixel-perfect if the underlying content has changed length since (e.g.
// David added a paragraph then came back later), but "same section,
// same-ish depth" is a solid, honest approximation — see restoreDetail
// Position() below.
const RV_LS_KEY = 'bookHub_recentlyViewed_v1';
const RV_MAX = 8; // David's ask: "last 5-8 titles" — capped at the top of that range

function getRecentlyViewed(){
  try{
    if(typeof localStorage==='undefined') return [];
    const raw = localStorage.getItem(RV_LS_KEY);
    if(raw){ const arr=JSON.parse(raw); if(Array.isArray(arr)) return arr; }
  }catch(e){}
  return [];
}
function saveRecentlyViewed(list){
  try{ if(typeof localStorage!=='undefined') localStorage.setItem(RV_LS_KEY, JSON.stringify(list)); }catch(e){}
}
// Called once per real navigation-in (renderDetail(), above). Dedupes by
// title id — re-opening a title moves it to the top rather than creating a
// second entry, per David's explicit ask — and resets THIS entry's
// section/offset back to 'top'/0, since a fresh open genuinely does start
// at the top; live viewing then updates it via updateRecentlyViewedPosition().
function recordRecentlyViewed(t){
  if(!t||!t.id) return;
  let list=getRecentlyViewed().filter(e=>e.id!==t.id);
  list.unshift({
    id:t.id, title:t.title||'(untitled)', authors:t.authors||'',
    imprint:imprintKey(t.imprint), section:'top', offset:0, viewedAt:Date.now()
  });
  if(list.length>RV_MAX) list.length=RV_MAX;
  saveRecentlyViewed(list);
  renderRecentlyViewed();
}
// Live position tracking while a title is open — see the big comment block
// above for why section+offset, not absolute scrollY. Deliberately does NOT
// call renderRecentlyViewed() (no visible dropdown content depends on
// section/offset) so this stays cheap enough to call from a scroll listener.
function updateRecentlyViewedPosition(titleId,section,offset){
  if(!titleId) return;
  const list=getRecentlyViewed();
  const idx=list.findIndex(e=>e.id===titleId);
  if(idx===-1) return; // not tracked yet (shouldn't happen — recordRecentlyViewed() runs on every open first)
  list[idx].section=section;
  list[idx].offset=Math.max(0,Math.round(offset||0));
  saveRecentlyViewed(list);
}
function rvTimeAgo(ts){
  if(!ts) return '';
  const minutes=Math.floor((Date.now()-ts)/60000);
  if(minutes<1) return 'Just now';
  if(minutes<60) return minutes+'m ago';
  const hours=Math.floor(minutes/60);
  if(hours<24) return hours+'h ago';
  const days=Math.floor(hours/24);
  if(days===1) return 'Yesterday';
  if(days<7) return days+'d ago';
  return formatDate(new Date(ts).toISOString().slice(0,10)); // same date format as the rest of the app
}
// Repopulates the header dropdown (#rv-wrap/#rvDropdown, index.html). Called
// from render() (runs on every navigation) since the dropdown lives in the
// persistent #app-header, outside the #main innerHTML swaps everything else
// re-renders through.
function renderRecentlyViewed(){
  const wrap=document.getElementById('rv-wrap'), dd=document.getElementById('rvDropdown');
  if(!wrap||!dd) return;
  let list=getRecentlyViewed();
  // Prune entries for titles that no longer exist (Delete Title, Round 9) —
  // only once real data is actually loaded (data.titles starts empty before
  // sign-in/load completes — see init()'s pre-auth render() call — so
  // pruning against an empty array here would otherwise wipe the list on
  // every cold load before it ever got a chance to populate).
  if(data.titles && data.titles.length){
    const pruned=list.filter(e=>getTitle(e.id));
    if(pruned.length!==list.length){ list=pruned; saveRecentlyViewed(list); }
  }
  if(!list.length){ wrap.style.display='none'; dd.innerHTML=''; return; }
  wrap.style.display='flex';
  dd.innerHTML = `<div class="rv-dropdown-label">Recently Viewed</div>` +
    list.map(e=>`<button class="rv-item" data-imprint="${esc(e.imprint)}" onclick="openFromRecentlyViewed('${e.id}','${e.section||'top'}',${e.offset||0})">
      <span class="rv-item-accent"></span>
      <span class="rv-item-body">
        <span class="rv-item-title">${esc(e.title)}</span>
        <span class="rv-item-meta"><span class="rv-item-author">${esc(e.authors)}</span><span class="rv-item-time">${esc(rvTimeAgo(e.viewedAt))}</span></span>
      </span>
    </button>`).join('') +
    `<div class="rv-divider"></div><div class="rv-footnote">Last ${list.length} title${list.length===1?'':'s'} opened on this device &middot; not synced, same as Contacts/Release Blocks</div>`;
}
function toggleRV(e){
  if(e) e.stopPropagation();
  const trigger=document.getElementById('rvTrigger'), dd=document.getElementById('rvDropdown');
  if(!trigger||!dd) return;
  trigger.classList.toggle('open');
  dd.classList.toggle('open');
}
document.addEventListener('click', function(e){
  const wrap=document.getElementById('rv-wrap');
  if(!wrap || wrap.contains(e.target)) return;
  const trigger=document.getElementById('rvTrigger'), dd=document.getElementById('rvDropdown');
  if(trigger) trigger.classList.remove('open');
  if(dd) dd.classList.remove('open');
});
// Clicking a Recently Viewed item: navigate there normally (gotoDetail()
// itself re-records/re-opens the title, which resets its stored
// section/offset to 'top'/0 — see recordRecentlyViewed()), then restore the
// SAVED position on top of that. gotoDetail() is fully synchronous — it
// runs render()->renderDetail(), which assigns main.innerHTML directly, so
// by the time gotoDetail() returns the new DOM is already live and
// getBoundingClientRect()/scrollIntoView() below will force-compute correct
// layout even with no paint frame yet. This deliberately mirrors the
// existing jumpToSection()/jumpToTop() pattern above (same synchronous
// open-then-scroll, no rAF) rather than introducing a second, different
// timing mechanism — and for good reason found in testing: an earlier
// version of this function used nested requestAnimationFrame() calls to
// "wait for layout to settle", which turned out to be the FLAKY choice, not
// the safe one — rAF callbacks can be throttled/delayed by the browser
// (backgrounded tab, extension-driven automation, etc.), which intermittently
// left the restore never firing at all. Plain synchronous DOM work, same as
// the rest of this app's navigation, is what's actually reliable.
function openFromRecentlyViewed(id,section,offset){
  const trigger=document.getElementById('rvTrigger'), dd=document.getElementById('rvDropdown');
  if(trigger) trigger.classList.remove('open');
  if(dd) dd.classList.remove('open');
  gotoDetail(id);
  restoreDetailPosition(id,section,offset);
}
function restoreDetailPosition(id,section,offset){
  if(selectedId!==id) return; // navigated away again before this ran — don't fight whatever's on screen now
  if(!section || section==='top'){
    // Deliberately NOT jumpToTop() here — it scrollIntoView()s with
    // behavior:'smooth', and stacking an immediate scrollBy() on top of a
    // still-animating smooth scroll fights the browser's own animation
    // (observed as a visible stutter/overshoot in testing). Instant scroll,
    // same as the section branch below, so the two calls land cleanly.
    const dtop=document.getElementById(`dtop-${id}`);
    if(dtop) dtop.scrollIntoView({behavior:'auto',block:'start'});
    if(offset>20) window.scrollBy(0,offset);
    setActiveSideNavItem('top');
    updateRecentlyViewedPosition(id,'top',offset||0);
    return;
  }
  if(!isOpen(id,section)) setAccordOpen(id,section,true);
  const el=document.getElementById(`asec-${id}-${section}`);
  if(!el){ // stale/unknown section key (shouldn't happen — fail safe to top rather than do nothing)
    const dtop=document.getElementById(`dtop-${id}`);
    if(dtop) dtop.scrollIntoView({behavior:'auto',block:'start'});
    setActiveSideNavItem('top');
    return;
  }
  el.scrollIntoView({behavior:'auto',block:'start'});
  if(offset>20) window.scrollBy(0,offset);
  setActiveSideNavItem(section);
  updateRecentlyViewedPosition(id,section,offset||0);
}

// ─── SECTION RENDERS ───
function frow(label,inputHtml,cls=''){return `<div class="field-group ${cls}"><label class="field-label">${label}</label>${inputHtml}</div>`;}
function inp(id,val,ph,handler){return `<input type="text" id="${id}" value="${esc(val)}" placeholder="${esc(ph)}" oninput="${handler}">`;}
function ta(id,val,ph,handler,tall=''){return `<textarea id="${id}" class="${tall}" placeholder="${esc(ph)}" oninput="${handler}">${esc(val)}</textarea>`;}
// Auto-expanding variant (items 20/22) — grows with content instead of
// scrolling in a fixed frame. autoGrow() is called on input (live growth)
// and once after every renderDetail() via autoGrowAll() so a field that
// already has a lot of saved text opens at its full height, not a stub.
function taAuto(id,val,ph,handler){return `<textarea id="${id}" class="autoexpand" placeholder="${esc(ph)}" oninput="${handler};autoGrow(this)">${esc(val)}</textarea>`;}
// Item 21 — real formatting restore (not just auto-expand) for the three
// main Content & Marketing fields: a contenteditable surface with a tiny
// Bold/Italic/Paragraph toolbar (document.execCommand — deliberately the
// simple, well-understood mechanism here rather than a full third-party
// rich-text library dependency for three fields) so bold/italic/paragraph
// breaks actually persist, instead of a plain <textarea> flattening
// everything to unstyled text — which is exactly what broke copy-pasting
// formatted blurbs out to distributors (flagged 2026-07-22, now fixed).
// Stored value is the div's innerHTML; existing plain-text data (no tags)
// renders identically to before, so nothing already saved is disturbed.
// Round 11, item 5 (2026-08-11) — richTa() is now used well beyond the
// original 3 Content & Marketing fields (see the SECTION RENDERS below —
// Author/Print/Publicity/TOC/Production Notes/Future Edition fields that
// used to be plain taAuto() textareas). A real number of those fields carry
// EXISTING plain-text data saved with informal "one per line" newlines
// (Socials & Societies, Previous Publications, Printer Contacts notes,
// etc.) — a bare newline character has no meaning inside HTML/contenteditable
// (browsers collapse it, same as any other whitespace), so dropping that raw
// text straight into a contenteditable div as-is would visually COLLAPSE
// every existing multi-line entry onto one run-on line the moment this
// ships — not a real data loss (the stored string is untouched) but a
// convincing-looking one the first time David opens an old title. Guarded
// against here: plainToRichHtml() detects "no real HTML tags yet" and
// wraps each existing line in its own <p>, one time, purely for display —
// nothing is written back to the Sheet until David actually edits the
// field, at which point it saves as real HTML paragraphs from then on,
// same as any other richTa field.
function plainToRichHtml(val){
  if(!val) return '';
  if(/<[a-z][\s\S]*>/i.test(val)) return val; // already real HTML — leave untouched
  return val.split(/\r?\n/).map(line=>line.trim()?`<p>${esc(line)}</p>`:'').join('');
}
// 2026-09-03 (David request) — em dash autocorrect. David's actual em-dash
// keystroke collides with Chrome's own shortcuts (Ctrl+1-8 tab-jump, Ctrl+0
// zoom-reset), which is what triggered the field-wipe incident the Title
// blank-save guard protects against. Rather than chase a collision-free OS
// keystroke, David asked for Word/Docs-style autocorrect instead: typing two
// literal hyphens converts them to a real em dash immediately, as you type —
// sidesteps the OS/browser shortcut layer entirely since it's plain text
// input. Scoped to richTa() only (every field this touches is already a
// prose/rich-text field by construction — Title/Subtitle/Author/ISBN/dates
// all use plain <input> elements elsewhere in this file, untouched by this).
// Known tradeoff, not solved: someone who genuinely wants two literal
// hyphens (rare in this app's fields) has no per-keystroke opt-out short of
// Ctrl+Z immediately after the conversion fires.
function emDashAutocorrect(el){
  const sel=window.getSelection();
  if(!sel||!sel.isCollapsed||!sel.rangeCount) return;
  const range=sel.getRangeAt(0);
  const node=range.startContainer;
  if(node.nodeType!==Node.TEXT_NODE||!el.contains(node)) return;
  const offset=range.startOffset;
  if(offset<2) return;
  const text=node.textContent;
  if(text.slice(offset-2,offset)!=='--') return;
  if(text.slice(offset-3,offset-2)==='-') return; // 3+ hyphens in a row — leave alone rather than guess
  node.textContent = text.slice(0,offset-2) + '—' + text.slice(offset);
  const newRange=document.createRange();
  newRange.setStart(node, offset-1);
  newRange.collapse(true);
  sel.removeAllRanges();
  sel.addRange(newRange);
}
// ─── Round 69 (2026-10-09, David-approved) — Distributor page: SCB section ───
// One page per title: SCB on top, Turnaround below (Round 70), sticky jump
// buttons. Everything that exists on the title page is shown READ-ONLY here
// (edit it on the title page; one click takes you there), with only two
// buttons per rich field: Copy formatted, Copy as basic HTML (SCB flavour).
// Fields that exist only for distributors are editable here, highlighted,
// and saved in productionNotes_json.distributor (no new Sheet column).
// Units: weight stored in grams, spine in mm (printer's units); SCB gets
// ounces (1 decimal) and inches as fractions to the nearest 1/8".
const DIST_DEFAULTS={
  // SCB only
  prevIsbn:'',edNum:'',edType:'',edDetail:'',series:'',seriesNum:'',
  a2pre:'',a2first:'',a2last:'',a2bio:'',a2home:'',a3pre:'',a3first:'',a3last:'',a3bio:'',a3home:'',contrib:'',
  contentInfo:'',media:'',printRun:'',ship:'',pieces:'',carton:'',ic1:'',ic2:'',ic3:'',audCode:'',bisac2:'',bisac3:'',scbComments:'',
  // shared by SCB + Turnaround (one value); bisac1 is SCB only from Round 72 (Turnaround uses BIC)
  bisac1:'',weightG:'',spineMm:'',
  // Turnaround only (Round 70)
  thema:'',bic:'',rights:'',origin:'',productUrl:'',taCover:false,taAi:false,taImages:false,taSpreads:false,taSent:'',
  // Round 84 (16-10, David): the R82 kit-click stamp (kitAskedAt/kitAskedBy) is no longer written or
  // shown. Stamps already stored in productionNotes_json.distributor stay as they are (round-tripped).
};
const DIST_INCH_STEP=8; // nearest 1/8 inch
let distOpenId=null;
function gotoDist(id){ if(selectedId&&selectedId!==id) flushPendingSave(selectedId); if(selectedId) flushPendingSave(selectedId); view='dist'; selectedId=id; render(); window.scrollTo(0,0); }
function distGet(t){ if(!t.dist) t.dist=Object.assign({},DIST_DEFAULTS); return t.dist; }
function distSet(id,k,v){ const t=getTitle(id); if(!t) return; distGet(t)[k]=v; debouncedSave(id); distRefresh(id); }
// ── helpers
function distTxt(h){ const d=document.createElement('div'); d.innerHTML=plainToRichHtml(String(h||'')).replace(/<\/(p|h3|li|div)>/gi,'</$1>\n'); return d.textContent.replace(/\n{2,}/g,'\n').trim(); }
function distIsbnDigits(v){ return String(v||'').replace(/[^\dXx]/g,'').toUpperCase(); }
function distFrac(x){
  if(!isFinite(x)||x<=0) return '';
  const n=Math.round(x*DIST_INCH_STEP); const whole=Math.floor(n/DIST_INCH_STEP); let num=n%DIST_INCH_STEP, den=DIST_INCH_STEP;
  while(num && num%2===0 && den%2===0){ num/=2; den/=2; }
  return num ? (whole?whole+' ':'')+num+'/'+den : String(whole);
}
// Trim → {wMm,hMm,wIn,hIn,src,note}. Prefers the mm figures (exact), smaller = width
// unless the text says landscape.
function distTrim(t){
  const s=String((t.commercial&&t.commercial.trimSize)||'').replace(/\[NEEDS REVIEW\]/g,'');
  const nums=(s.match(/\d+(?:\.\d+)?/g)||[]).map(Number);
  const mm=nums.filter(n=>n>=60&&n<=450);
  let w,h,src='';
  if(mm.length>=2){ w=Math.min(mm[0],mm[1]); h=Math.max(mm[0],mm[1]); src='mm'; }
  else {
    // inches, allowing "5 1/2 x 8 1/2"
    const m=s.match(/(\d+(?:\.\d+)?)(?:\s+(\d)\/(\d))?\s*["”]?\s*(?:in(?:ch(?:es)?)?)?\s*[x×]\s*(\d+(?:\.\d+)?)(?:\s+(\d)\/(\d))?/i);
    if(m){ const a=+m[1]+(m[2]?m[2]/m[3]:0), b=+m[4]+(m[5]?m[5]/m[6]:0); if(a<30&&b<30){ w=Math.min(a,b)*25.4; h=Math.max(a,b)*25.4; src='in'; } }
  }
  if(!w||!h) return null;
  if(/landscape/i.test(s)){ const x=w; w=h; h=x; }
  return {wMm:w,hMm:h,wIn:distFrac(w/25.4),hIn:distFrac(h/25.4),src,review:/\[NEEDS REVIEW\]/.test(String(t.commercial.trimSize||''))};
}
function distOz(g){ const n=parseFloat(String(g||'').replace(',','.')); return n>0?(n/28.349523125).toFixed(1):''; }
function distInFromMm(mm){ const n=parseFloat(String(mm||'').replace(',','.')); return n>0?distFrac(n/25.4):''; }
function distAuthorSplit(t){ const a=String(t.authors||'').trim(); const p=a.split(/\s+/); return {first:p.slice(0,-1).join(' '),last:p.length>1?p[p.length-1]:a,multi:/(&|,|\band\b)/i.test(a)}; }
function distPretext(t){ return /editor/i.test((t.authorInfo&&t.authorInfo.contributorRole)||'')?'Edited by':'By'; }
// Quotes: one per line in BPH; a short line starting with a dash is the
// previous quote's attribution and is joined to it (as Dean's kit does).
function distQuotes(t){
  const items=String(t.content.quotes||'').split('\n').map(x=>x.trim()).filter(Boolean); const out=[];
  items.forEach(q=>{ if(/^[—–-]\s?\S/.test(q) && q.length<100 && out.length){ out[out.length-1].v+=' '+q; out[out.length-1].joined=true; } else out.push({v:q,joined:false}); });
  return out;
}
function distFirstUrl(t){ const s=distTxt(t.authorInfo.socials||''); const m=s.match(/https?:\/\/\S+|(?:www\.)?[a-z0-9-]+\.(?:com|co\.uk|org|net|uk|io)(?:\/\S*)?/i); return m?m[0].replace(/[),.;]+$/,''):''; }
// Round 75 (2026-10-10) — SCB 54 "Author/Book URL(s)": the Product page URL (ONE value, the
// "Product page" at the top of the title page) is always the first line, then every web address
// in Socials & Societies, without repeats. Handles (@name) and e-mail addresses are left out.
function distUrlKey(u){ return String(u||'').trim().toLowerCase().replace(/^https?:\/\//,'').replace(/^www\./,'').replace(/[\/#?]+$/,''); }
function distSocialUrls(t){ const out=[];
  distTxt(t.authorInfo.socials||'').split(/[\s;,]+/).forEach(tok=>{
    tok=tok.replace(/^[(\[<"'“‘]+/,'').replace(/[\]>"'”’.,;:]+$/,'');
    if(/\)$/.test(tok) && !/\(/.test(tok)) tok=tok.replace(/\)+$/,'').replace(/[.,;:]+$/,'');
    if(!tok) return;
    if(/^https?:\/\/\S+/i.test(tok)){ out.push(tok); return; }
    const at=tok.indexOf('@'), sl=tok.indexOf('/'); if(at>=0 && (sl<0 || at<sl)) return;
    if(/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|co\.uk|org|net|uk|io|app|blog|info|tv|me)(?:\/\S*)?$/i.test(tok)) out.push(tok); });
  return out; }
function distScbUrls(t){ const p=String(distGet(t).productUrl||'').trim(), seen=new Set(), out=[];
  if(/^https?:\/\//i.test(p)){ out.push({u:p,product:true}); seen.add(distUrlKey(p)); }
  distSocialUrls(t).forEach(u=>{ const k=distUrlKey(u); if(seen.has(k)) return; seen.add(k); out.push({u,product:false}); });
  return out; }
function distUrlsHtml(t){ const id=t.id, L=distScbUrls(t), p=L.find(x=>x.product);
  const top=`distEditOnTitle('${id}','top','f-${id}-productUrl')`;
  const prod=p?`<li class="dp-url-prod"><a href="${esc(p.u)}" target="_blank" rel="noopener">${esc(p.u)}</a> <span class="dp-chip dp-chip-ro">Product page · read-only here</span> <button type="button" class="dp-go" onclick="${top}">change it at the top of the title page ✎</button></li>`
    :`<li class="dp-url-prod"><span class="dp-empty">No Product page URL yet.</span> <button type="button" class="dp-go" onclick="${top}">Add it at the top of the title page ✎</button></li>`;
  const rest=L.filter(x=>!x.product).map(x=>`<li>${esc(x.u)}</li>`).join('');
  return `<ul class="dp-urls">${prod}${rest||'<li><span class="dp-empty">No web addresses in Socials &amp; Societies</span></li>'}</ul><div class="dp-sub">Line 1 is the Product page URL (one value, kept at the top of the title page). The other lines are the web addresses in Socials &amp; Societies: <button type="button" class="dp-go" onclick="distEditOnTitle('${id}','author','f-${id}-socials')">edit them on the title page ✎</button></div>`; }
// Round 75 — Rights (AI sheet): the default wording is shown in full, not as a faint placeholder.
// "Edit for this title" opens a box pre-filled with the default; anything different is saved for this
// title only (dist.rights). Typing the default back (or "Back to the default") stores empty = default.
const distRightsEditing={};
function distRightsHtml(t,r){ const id=t.id, raw=String(distGet(t)[r.dk]||''), custom=!!raw.trim();
  if(!custom && !distRightsEditing[id]) return `<div class="dp-rights"><div class="dp-rights-text"><span class="dp-rights-k">Default:</span> ${esc(r.def)}</div><div class="dist-edit"><span class="dp-chip">Using the default</span><button type="button" class="btn btn-sm dp-rights-edit" onclick="distRightsEdit('${id}')">Edit for this title ✎</button></div><div class="dp-sub">Priya Vance’s Option 2, approved 09-10: right for most titles. Dean’s kit prints this line on the AI sheet.</div></div>`;
  return `<div class="dp-rights is-custom"><div class="dist-edit"><textarea class="autoexpand" rows="2" id="dp-rights-${id}" oninput="distRightsInput('${id}',this.value);autoGrow(this)">${esc(custom?raw:r.def)}</textarea><span class="dp-chip">${custom?'This title only':'Editing'}</span></div><div class="dist-edit"><button type="button" class="btn btn-sm dp-rights-reset" onclick="distRightsReset('${id}')">Back to the default</button></div><div class="dp-sub"><span class="dp-rights-k">Default:</span> ${esc(r.def)}</div></div>`; }
function distRightsEdit(id){ distRightsEditing[id]=true; distRenderKeep(); setTimeout(()=>{ const el=document.getElementById('dp-rights-'+id); if(el){ el.focus({preventScroll:true}); el.setSelectionRange(el.value.length,el.value.length); } },30); }
function distRightsInput(id,v){ const same=String(v||'').trim()===TA_RIGHTS_DEFAULT; distSet(id,'rights',same?'':v);
  const el=document.getElementById('dp-ta-15'), ch=el&&el.querySelector('.dist-edit .dp-chip'); if(ch) ch.textContent=same?'Same as the default':'This title only'; }
function distRightsReset(id){ distRightsEditing[id]=false; distSet(id,'rights',''); distRenderKeep(); }
function distShipSuggest(t){ const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(t.dates.streetDate||''); if(!m) return ''; const d=new Date(+m[1],+m[2]-2,+m[3]); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
function distHasStraightQuotes(s){ return /["']/.test(distTxt(s).replace(/\b\w'\w/g,'')); }
// ── SCB rows, in SCB's form order
// kind: line | rich | list | text | related | size | weight
// src: 'main' (read-only, from title page: sec/el say where), 'derived', 'dist' (editable here)
function SCB_ROWS(t){
  const c=t.content, a=t.authorInfo, d=distGet(t), AS=distAuthorSplit(t), Q=distQuotes(t);
  const pbk=distIsbnDigits(t.commercial.isbnPbk), hbk=distIsbnDigits(t.commercial.isbnHbk);
  const ed=(sec,el)=>({sec,el:`f-${t.id}-${el}`});
  const rows=[
  {h:'Title'},
  {n:'1',label:'Book Title',req:1,kind:'line',src:'main',go:ed('top','title'),get:()=>t.title},
  {n:'2',label:'Subtitle',kind:'line',src:'main',go:ed('top','subtitle'),get:()=>t.subtitle},
  {n:'3',label:'ISBN',req:1,kind:'line',src:'derived',how:pbk?'Paperback ISBN, digits only':'Hardback ISBN, digits only (no paperback ISBN)',go:ed('commercial','isbnPbk'),get:()=>pbk||hbk,chk:(v,R)=>{ if(v && ctIsbnStatus(v)!=='ok13') R.push('Not a valid ISBN-13'); }},
  {n:'4',label:'Previous ISBN',kind:'line',src:'dist',dk:'prevIsbn',chk:(v,R)=>{ if(v && ctIsbnStatus(v)==='bad') R.push('Not a valid ISBN'); }},
  {n:'5',label:'Edition Number',kind:'line',src:'dist',dk:'edNum'},
  {n:'6',label:'Edition Type',kind:'line',src:'dist',dk:'edType'},
  {n:'7',label:'Edition Detail',kind:'line',src:'dist',dk:'edDetail'},
  {n:'8',label:'Series Name',kind:'line',src:'dist',dk:'series'},
  {n:'9',label:'Series Number',kind:'line',src:'dist',dk:'seriesNum'},
  {h:'Book Info'},
  {n:'10',label:'Full Description',req:1,cap:2500,key:1,kind:'rich',src:'main',how:'Jacket Blurb',path:'content.jacketBlurb',go:ed('content','jacketBlurb'),get:()=>c.jacketBlurb},
  {n:'11',label:'Sales Handle',req:1,cap:120,kind:'line',src:'main',path:'content.salesHandle',go:ed('content','salesHandle'),get:()=>c.salesHandle},
  {n:'12',label:'Selling Points',req:1,cap:300,kind:'list',src:'main',how:'Selling Points USA',path:'content.sellingPointsUSA',go:ed('content','sellingPointsUSA'),get:()=>c.sellingPointsUSA}];
  const nq=Math.max(1,Q.length);
  for(let i=0;i<nq;i++){ const q=Q[i];
    rows.push({n:i?'13'+String.fromCharCode(96+i):'13',label:i?`Quote #${i+1} (“ADD Additional Quote (+)”)`:'Quote #1',cap:1000,key:i===0,kind:'line',src:'main',go:ed('content','quotes'),get:()=>q?q.v:'',
      chk:(v,R,A)=>{ if(q&&q.joined) A.push('Joined with its attribution line (stored as a separate line in BPH).'); }});
  }
  rows.push(
  {n:'14',label:'Marketing, Advertising, Publicity',req:1,cap:1200,key:1,kind:'rich',src:'main',how:'Marketing Notes USA',path:'publicity.marketingUSA',go:ed('publicity','marketingUSA'),get:()=>t.publicity.marketingUSA},
  {n:'15',label:'Target Audience',cap:120,kind:'line',src:'main',path:'content.targetAudience',go:ed('content','targetAud'),get:()=>c.targetAudience},
  {n:'16',label:'Related Titles 1–9',req:1,kind:'related',src:'main',how:'Competing Titles',go:ed('content','ct-title-0'),get:()=>(c.competingTitles||[]).filter(r=>r.title||r.isbn)},
  {h:'Authors Info'},
  {n:'17',label:'Author #1 Pretext',req:1,kind:'line',src:'derived',how:'from the contributor role (Editor → “Edited by”)',go:ed('top','contribRole'),get:()=>distPretext(t)},
  {n:'18',label:'Author #1 First Name',req:1,kind:'line',src:'derived',how:'Author, split',go:ed('top','authors'),get:()=>AS.first,chk:(v,R,A)=>{ if(AS.multi) A.push('More than one name in Author. Put the others in Author #2/#3 below.'); }},
  {n:'19',label:'Author #1 Last Name',req:1,kind:'line',src:'derived',how:'Author, split',go:ed('top','authors'),get:()=>AS.last},
  {n:'20',label:'Author #1 Biography',req:1,cap:600,key:1,kind:'rich',src:'main',path:'authorInfo.bio',go:ed('author','bio'),get:()=>a.bio},
  {n:'21',label:'Author #1 Current Hometown',req:1,cap:120,kind:'line',src:'main',path:'authorInfo.hometown',go:ed('author','hometown'),get:()=>a.hometown},
  {n:'22',label:'Author #2 Pretext',kind:'line',src:'dist',dk:'a2pre',ph:'e.g. Foreword by'},
  {n:'23',label:'Author #2 First Name',kind:'line',src:'dist',dk:'a2first'},
  {n:'24',label:'Author #2 Last Name',kind:'line',src:'dist',dk:'a2last'},
  {n:'25',label:'Author #2 Biography',cap:600,kind:'text',src:'dist',dk:'a2bio'},
  {n:'26',label:'Author #2 Current Hometown',cap:120,kind:'line',src:'dist',dk:'a2home'},
  {n:'27',label:'Author #3 Pretext',kind:'line',src:'dist',dk:'a3pre'},
  {n:'28',label:'Author #3 First Name',kind:'line',src:'dist',dk:'a3first'},
  {n:'29',label:'Author #3 Last Name',kind:'line',src:'dist',dk:'a3last'},
  {n:'30',label:'Author #3 Biography',cap:600,kind:'text',src:'dist',dk:'a3bio'},
  {n:'31',label:'Author #3 Current Hometown',cap:120,kind:'line',src:'dist',dk:'a3home'},
  {n:'32',label:'Contributors',cap:500,kind:'text',src:'dist',dk:'contrib'},
  {h:'Book Specs'},
  {n:'33',label:'Price $',req:1,kind:'line',src:'derived',how:'Cover Price PBK (US $), number only',go:ed('commercial','pbkUSD'),get:()=>{ const m=String(t.price.pbkUSD||'').match(/\d+(?:\.\d{1,2})?/); return m?m[0]:''; },chk:(v,R,A)=>{ if(/£|\//.test(t.price.pbkUSD||'')) A.push('The US price field holds “'+t.price.pbkUSD+'”. Check it on the title page.'); }},
  {n:'34',label:'Binding',req:1,kind:'line',src:'derived',how:pbk?'paperback ISBN':'no paperback ISBN, so hardback',get:()=>pbk?'Paperback':(hbk?'Hardback':'')},
  {n:'35',label:'Number of Pages',req:1,kind:'line',src:'main',go:ed('commercial','pages'),get:()=>String(t.commercial.pages||''),chk:(v,R,A)=>{ if(v && !/^\d+$/.test(v.trim())) R.push('Number only'); if(t.commercial.pagesTbc) A.push(TBC_CHECK_PAGES); }},
  {n:'36',label:'Size (inches): Width / Height / Thickness',req:1,kind:'size',src:'mixed',dk:'spineMm',go:ed('commercial','trimSize')},
  {n:'37',label:'Weight (ounces)',req:1,kind:'weight',src:'dist',dk:'weightG',shared:1},
  {n:'38',label:'Content Information',kind:'line',src:'dist',dk:'contentInfo',ph:'e.g. Introduction, Foreword, Afterword, Index'},
  {n:'39',label:'Illustration/Graphics Information',kind:'line',src:'main',go:ed('commercial','illustrationsText'),get:()=>illusOut(t),chk:(v,R,A)=>{ if(t.commercial.illustrationsTbc) A.push(TBC_CHECK_ILLUS); }},
  {n:'40',label:'Media/packaging Information',kind:'line',src:'dist',dk:'media'},
  {n:'41',label:'Print Run',kind:'line',src:'dist',dk:'printRun'},
  {n:'42',label:'Ship Date (YYYY-MM-DD)',req:1,kind:'line',src:'dist',dk:'ship',ship:1,ph:'YYYY-MM-DD',chk:(v,R)=>{ if(v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) R.push('Must be YYYY-MM-DD'); }},
  {n:'43',label:'Publishing Date (YYYY-MM-DD)',req:1,kind:'line',src:'main',how:'Street Date',go:ed('dates','streetDate'),get:()=>String(t.dates.streetDate||'').slice(0,10)},
  {n:'44',label:'Number Of Pieces',kind:'line',src:'dist',dk:'pieces'},
  {n:'45',label:'Carton Quantity',kind:'line',src:'dist',dk:'carton'},
  {n:'46',label:'Industry Category 1',req:1,kind:'line',src:'dist',dk:'ic1',hint:'Category USA on the title page: '+(t.commercial.categoryUSA||'—'),hintGo:ed('commercial','categoryUSA')},
  {n:'47',label:'Industry Category 2',kind:'line',src:'dist',dk:'ic2'},
  {n:'48',label:'Industry Category 3',kind:'line',src:'dist',dk:'ic3'},
  {n:'49',label:'Audience Code',req:1,kind:'line',src:'dist',dk:'audCode',def:'General/Trade',defShow:1}, // Round 76 — default (David 14-10)
  {n:'50',label:'Bisac Category 1',req:1,kind:'code',codes:'BISAC',src:'dist',dk:'bisac1'},
  {n:'51',label:'Bisac Category 2',req:1,kind:'code',codes:'BISAC',src:'dist',dk:'bisac2'},
  {n:'52',label:'Bisac Category 3',kind:'code',codes:'BISAC',src:'dist',dk:'bisac3'},
  {n:'53',label:'Keywords',req:1,cap:500,kind:'line',src:'main',path:'content.keywords',go:ed('content','keywords'),get:()=>c.keywords},
  {n:'54',label:'Author/Book URL(s)',kind:'urls',src:'derived',how:'Product page URL, then the web addresses in Socials & Societies',go:ed('author','socials'),get:()=>distScbUrls(t).map(x=>x.u).join('\n')},
  {h:'Additional Information'},
  {n:'55',label:'Table of Contents',cap:2500,kind:'text',src:'main',path:'toc.tableOfContents',go:ed('toc','toc'),get:()=>scbTocText(t.toc.tableOfContents)},
  {n:'56',label:'Excerpt',cap:2500,kind:'rich',src:'main',path:'toc.excerpt',go:ed('toc','excerpt'),get:()=>t.toc.excerpt},
  {h:'Comments'},
  {n:'57',label:'Comments to SCB',kind:'text',src:'dist',dk:'scbComments'},
  {h:'Submission (BPH only, not on SCB’s form)'},
  distStageRow(t,'S1','Info sent to SCB on','Info SCB'));
  return rows;
}
function distRowValue(t,r){ if(r.src==='dist'){ const x=distGet(t)[r.dk]; return ((x===''||x==null) && r.def) ? r.def : x; } return r.get?r.get():''; }
function distOutHtml(r,v){ return r.kind==='rich'?scbHtml(v):(r.kind==='list'?scbListHtml(v):bphEscText(String(v||''))); }
function distLen(r,v){
  if(r.path && SCB_CAPS[r.path]){ const x=scbCount(r.path,v); return x?x.n:0; }
  if(r.kind==='rich') return scbHtml(v).length;
  return String(v||'').length;
}
function distEval(t,r){
  const R=[],A=[]; const v=distRowValue(t,r);
  if(r.kind==='related'){
    const rows=v||[];
    const need=r.soft?0:5;
    for(let i=0;i<Math.max(need,rows.length);i++){ const x=rows[i]||{title:'',isbn:''};
      if(i<need && !String(x.title||'').trim()) R.push('Row '+(i+1)+': title required (SCB wants at least 5)');
      if(x.title && !x.isbn) (i<need?R:A).push('Row '+(i+1)+' ('+String(x.title).slice(0,30)+'): no ISBN in BPH');
      if(x.isbn && ctIsbnStatus(x.isbn)==='bad') R.push('Row '+(i+1)+': ISBN not valid'); }
    return {R,A,level:R.length?'red':A.length?'amber':'ok'};
  }
  if(r.kind==='size'){ const tr=distTrim(t), sp=distGet(t).spineMm;
    if(!tr) R.push('Width/height: no trim size BPH can read. Fix Trim Size on the title page.');
    else if(tr.review) A.push('Trim Size is still marked [NEEDS REVIEW] on the title page.');
    if(!String(sp||'').trim()) R.push('Thickness: fill Spine (mm) here.');
    return {R,A,level:R.length?'red':A.length?'amber':'ok'}; }
  if(r.kind==='weight'){ if(!String(v||'').trim()) R.push('Required, empty: fill Weight (g) here.'); else if(!distOz(v)) R.push('Grams, number only'); return {R,A,level:R.length?'red':'ok'}; }
  if(r.kind==='check'){ if(!v && !r.opt) A.push('Not done yet'); return {R,A,level:A.length?'amber':(v?'ok':'none')}; }
  if(r.kind==='stage'){ const st=r.stage(); if(!st) return {R,A,level:'none'};
    if(st.s.expectedDate && st.s.status!=='Complete' && st.s.status!=='Not Required') A.push('Pipeline status is “'+st.s.status+'”, so this may be the date it’s due, not the date it went.');
    if(!st.s.expectedDate && distGet(t)[r.legacy]) A.push('An earlier date was typed on this page ('+distUkDate(distGet(t)[r.legacy])+'). Put it in the pipeline to keep one date.');
    return {R,A,level:A.length?'amber':(st.s.expectedDate?'ok':'none')}; }
  if(r.kind==='code' && v && codeLookup(r.codes,v) && !codeLookup(r.codes,v).desc) A.push('No description yet for '+v+'. Use “Edit description” to add one.');
  if(r.kind==='code' && v && !codeLookup(r.codes,v)) A.push('“'+v+'” isn’t in the '+codeListName(r.codes)+' list yet. Pick it again from the dropdown, or add it.');
  if(r.kind==='date'){ return {R,A,level:v?'ok':'none'}; }
  if(r.mirror && !r.jump && !String(v||'').trim()) A.push('Empty: fill it in the SCB section above.');
  if(r.words && distWords(v)>r.words) A.push(distWords(v)+' words: over ~'+r.words+', so selling points move to page 2 of the AI sheet (Dean’s layout). Fine, just longer.');
  const s=String(v||''); const empty=!distTxt(s).trim();
  if(empty){ if(r.req) R.push('Required, empty'+(r.src==='dist'?'':' in BPH. Fill it on the title page.')); }
  else {
    if(r.cap){ const n=distLen(r,s); if(n>r.cap) R.push('Over the limit by '+(n-r.cap)+': SCB cuts the end off without warning.'); }
    if(/\[TRUNCATED\]/.test(s)) A.push('Holds a literal “[TRUNCATED]” marker (left out when copied). Check the cut on the title page.');
    if(/\[NEEDS REVIEW\]/.test(s)) A.push('Still marked [NEEDS REVIEW] on the title page.');
    if((r.kind==='rich'||r.kind==='list'||/^13/.test(r.n)) && distHasStraightQuotes(s)) A.push('Straight quotes: try Tidy on the title page.');
  }
  if(r.chk) r.chk(s,R,A);
  return {R,A,level:R.length?'red':A.length?'amber':(empty?'none':'ok')};
}
function distCopyBtns(t,sec,r,i){
  const id=t.id;
  if(r.kind==='check'||r.kind==='date'||r.kind==='stage') return '';
  if(r.kind==='related') return `<button type="button" class="btn btn-sm btn-copy" onclick="distCopyRelated('${id}',this)">Copy all</button>`;
  if(r.kind==='size'||r.kind==='weight') return `<button type="button" class="btn btn-sm btn-copy" onclick="distCopy('${id}','${sec}',${i},'text',this)">Copy</button>`;
  if(r.kind==='rich'||r.kind==='list') return `<button type="button" class="btn btn-sm btn-copy" onclick="distCopy('${id}','${sec}',${i},'fmt',this)">Copy formatted</button><button type="button" class="btn btn-sm btn-copy" onclick="distCopy('${id}','${sec}',${i},'html',this)">Copy as basic HTML</button>`;
  return `<button type="button" class="btn btn-sm btn-copy" onclick="distCopy('${id}','${sec}',${i},'text',this)">Copy</button>`;
}
function distSizeOut(t){ const tr=distTrim(t), sp=distInFromMm(distGet(t).spineMm); return {w:tr?tr.wIn:'',h:tr?tr.hIn:'',th:sp}; }
function distValueHtml(t,sec,r){
  const v=distRowValue(t,r), d=distGet(t), id=t.id;
  if(r.kind==='related'){ const rows=v||[]; if(!rows.length) return '<span class="dp-empty">empty in BPH</span>';
    return `<ol class="dp-rel">${rows.map(x=>`<li>${esc(x.title||'')}${x.isbn?` <span class="dp-isbn">${esc(x.isbn)}</span>`:' <span class="dp-miss">no ISBN</span>'}</li>`).join('')}</ol>`; }
  if(r.kind==='size'){ const tr=distTrim(t), o=distSizeOut(t);
    return `<div class="dp-size"><span>W <b>${esc(o.w||'?')}</b></span><span>H <b>${esc(o.h||'?')}</b></span><span>T <b data-conv="spine">${esc(o.th||'?')}</b></span> <span class="dp-unit">inches, nearest 1/${DIST_INCH_STEP}"</span></div>
      <div class="dp-sub">Trim on the title page: ${esc(t.commercial.trimSize||'empty')}${tr?` → ${Math.round(tr.wMm)} × ${Math.round(tr.hMm)} mm`:''}</div>
      <label class="dp-inline dist-edit">Spine (mm) <input type="text" inputmode="decimal" value="${esc(d.spineMm)}" oninput="distSet('${id}','spineMm',this.value.trim())" placeholder="from the printer's spec"> <span class="dp-chip">SCB + Turnaround</span></label>`; }
  if(r.kind==='weight'){ return `<label class="dp-inline dist-edit">Weight (g) <input type="text" inputmode="decimal" value="${esc(d.weightG)}" oninput="distSet('${id}','weightG',this.value.trim())" placeholder="from the printer's spec"> <span class="dp-chip">SCB + Turnaround</span></label> <span class="dp-conv">= <b data-conv="oz">${esc(distOz(d.weightG)||'?')}</b> oz</span>`; }
  if(r.mirror){ return `<span class="dp-line" data-mirror>${esc(v)}</span> <button type="button" class="dp-go" onclick="distJump('dp-scb-${r.jump||(r.n==='16'?'36':'37')}')">Go to it in SCB ↑</button>`; }
  if(r.kind==='stage') return distStageValueHtml(t,r);
  if(r.kind==='urls') return distUrlsHtml(t);
  if(r.kind==='rights') return distRightsHtml(t,r);
  if(r.src==='dist' && r.kind==='code') return distCodeValueHtml(t,r);
  if(r.src==='dist' && r.kind==='check'){ return `<label class="dp-check dist-edit"><input type="checkbox" ${d[r.dk]?'checked':''} onchange="distSet('${id}','${r.dk}',this.checked)"> Done <span class="dp-chip">${esc(r.chip||'Turnaround only')}</span>${r.opt?' <span class="dp-sub">if the title has them</span>':''}</label>${r.dk==='taAi'?kitK2Html(t):''}`; }
  if(r.src==='dist' && r.kind==='date'){ return `<div class="dist-edit"><input type="date" value="${esc(d[r.dk]||'')}" onchange="distSet('${id}','${r.dk}',this.value)" style="flex:0 1 180px"><span class="dp-chip">${esc(r.chip||'Turnaround only')}</span></div>`; }
  if(r.src==='dist'){
    const chip=`<span class="dp-chip">${esc(r.chip||(r.shared?'SCB + Turnaround':'SCB only'))}</span>`;
    const raw=d[r.dk]==null?'':d[r.dk];
    const ship=r.ship&&distShipSuggest(t)?` <button type="button" class="btn btn-sm" onclick="distSet('${id}','ship','${distShipSuggest(t)}');distRender()">Use ${distShipSuggest(t)} (pub date − 1 month)</button>`:'';
    const hint=r.hint?`<div class="dp-sub">${esc(r.hint)}${r.hintGo?` <button type="button" class="dp-go" onclick="distEditOnTitle('${id}','${r.hintGo.sec}','${r.hintGo.el}')">Open on title page ✎</button>`:''}</div>`:'';
    if(r.kind==='text') return `<div class="dist-edit"><textarea class="autoexpand" rows="2" oninput="distSet('${id}','${r.dk}',this.value);autoGrow(this)" placeholder="${esc(r.def||r.ph||'')}">${esc(raw)}</textarea>${chip}</div>${hint}`;
    // Round 76 — a shown default (Audience Code): the default sits in the box as real text, with a
    // "default" chip; it's stored as '' until someone types something else.
    if(r.defShow){ const isDef=(raw===''||raw===r.def);
      return `<div class="dist-edit"><input type="text" value="${esc(isDef?r.def:raw)}" oninput="distSet('${id}','${r.dk}',this.value.trim()===${esc(JSON.stringify(r.def))}?'':this.value);distDefChip(this,${esc(JSON.stringify(r.def))})" placeholder="${esc(r.def)}">${chip}<span class="dp-chip dp-def"${isDef?'':' hidden'}>default</span></div>${hint}`; }
    return `<div class="dist-edit"><input type="text" value="${esc(raw)}" oninput="distSet('${id}','${r.dk}',this.value)" placeholder="${esc(r.def||r.ph||'')}">${chip}${ship}</div>${hint}`;
  }
  if(!distTxt(v).trim() && !String(v||'').trim()) return '<span class="dp-empty">empty in BPH</span>';
  if(r.kind==='rich') return `<div class="dp-rich">${truncShow(scbHtml(truncHide(v)))}</div>`;
  if(r.kind==='list') return `<div class="dp-rich">${truncShow(scbListHtml(truncHide(v)))}</div>`;
  if(r.kind==='text') return `<div class="dp-pre">${truncShow(esc(truncHide(v)))}</div>`;
  return `<span class="dp-line">${truncShow(esc(truncHide(v)))}</span>`;
}
// Round 76 (2026-10-15, David-approved) — the "[TRUNCATED]" marker is SHOWN (highlighted) on the
// distributor page so you can see where the cut is. Display only: every Copy still leaves it out.
const TRUNC_TOKEN='BPHTRUNCMARKERX';
function truncHide(v){ return typeof v==='string'?v.replace(/\[TRUNCATED\]/g,TRUNC_TOKEN):v; }
function truncShow(html){ return String(html).split(TRUNC_TOKEN).join('<mark class="trunc" title="Where the text was cut. Left out when copied.">[TRUNCATED]</mark>'); }
// Round 71 — where a row's title-page field is (for links). Mirrors point at their SCB row instead.
function distDefChip(inp,def){ const c=inp.parentNode.querySelector('.dp-def'); if(c) c.hidden=!(inp.value.trim()===''||inp.value.trim()===def); }
function distGoFor(t,r){ return (r && r.go && r.src!=='dist') ? r.go : null; }
function distSrcHtml(t,r){
  if(r.src==='dist') return '';
  const where=r.how?(r.go?`<a href="#" class="dp-ref" onclick="event.preventDefault();distEditOnTitle('${t.id}','${r.go.sec}','${r.go.el}')" title="Open the title page at this field">${esc(r.how)}</a>`:esc(r.how)):'';
  const link=r.go?`<button type="button" class="dp-go" onclick="distEditOnTitle('${t.id}','${r.go.sec}','${r.go.el}')" title="Edit this on the title page">Edit on title page ✎</button>`:'';
  return `<span class="dp-src">${r.src==='derived'?'Worked out from the title page':'From the title page'}${where?': '+where:''}</span>${link}`;
}
function distRowHtml(t,sec,r,i){
  if(r.h) return `<div class="dp-h">${esc(r.h)}</div>`;
  const ev=distEval(t,r); const v=distRowValue(t,r);
  const cnt=(sec==='ta' && (r.kind==='rich'||r.kind==='list') && distTxt(v)) ? `<span class="scb-count ${r.words&&distWords(v)>r.words?'amber':'ok'}">${distWords(v).toLocaleString('en-GB')} words</span>` : (r.cap && !['related','size','weight'].includes(r.kind)) ? `<span class="scb-count ${(()=>{ const n=distLen(r,v); return n>r.cap?'red':'ok'; })()}">${distLen(r,v).toLocaleString('en-GB')} / ${r.cap.toLocaleString('en-GB')}</span>`:'';
  return `<div class="dp-row lvl-${ev.level}${r.src==='dist'||r.kind==='size'||r.kind==='weight'?' is-dist':''}" id="dp-${sec}-${r.n}" data-i="${i}">
    <div class="dp-n">${esc(r.n)}</div>
    <div class="dp-main">
      <div class="dp-label">${esc(r.label)}${r.req?' <span class="dp-req" title="Required by SCB">*</span>':''} ${distSrcHtml(t,r)}</div>
      <div class="dp-val">${distValueHtml(t,sec,r)}</div>
      <div class="dp-msgs">${distMsgs(ev)}</div>
    </div>
    <div class="dp-act">${cnt}${distCopyBtns(t,sec,r,i)}</div>
  </div>`;
}
function distMsgs(ev){ return ev.R.map(m=>`<div class="dp-msg red">✕ ${esc(m)}</div>`).join('')+ev.A.map(m=>`<div class="dp-msg amber">⚠ ${esc(m)}</div>`).join(''); }
// Round 77 (2026-10-15, David-approved) — one LINE per problem (a field with two problems
// gives two lines); the badges count lines, so they always match the issue table.
function distSummary(t,sec,rows){
  const fix=[],chk=[];
  rows.forEach(r=>{ if(r.h) return; const e=distEval(t,r); e.R.forEach(m=>fix.push({r,lvl:'red',m})); e.A.forEach(m=>chk.push({r,lvl:'amber',m})); });
  return {red:fix.length,amber:chk.length,items:fix.concat(chk)};
}
// Where to fix one line: the exact title-page field, the SCB row a Turnaround mirror reads, or this row.
function distIssueGo(t,sec,r,m){
  // A message that says "…here" (e.g. Spine on row 36) is fixed on this page, even on a mixed row.
  const go=/\bhere\.?$/.test(String(m||''))?null:distGoFor(t,r);
  if(go) return {lab:'Title page: '+(r.how||r.label)+' ✎',js:`distEditOnTitle('${t.id}','${go.sec}','${go.el}')`,title:'Open the title page at this field'};
  if(r.mirror){ const n=r.jump||(r.n==='16'?'36':'37'); return {lab:'In SCB: row '+n+' ↑',js:`distJump('dp-scb-${n}')`,here:1,title:'Fill it in the SCB section'}; }
  return {lab:'Here: row '+r.n+' ↓',js:`distJump('dp-${sec}-${r.n}')`,here:1,title:'Show this row on the distributor page'};
}
const DIST_TABLE_KEY='bph_dist_table_hidden_';
function distTableHidden(sec){ try{ return localStorage.getItem(DIST_TABLE_KEY+sec)==='1'; }catch(e){ return false; } }
function distTableToggle(id,sec){ try{ localStorage.setItem(DIST_TABLE_KEY+sec,distTableHidden(sec)?'0':'1'); }catch(e){} distRefresh(id); }
function distIssueTableHtml(t,sec,s){
  if(!s.items.length) return '<div class="dp-it"><div class="dp-it-ok">Nothing to fix or check ✓</div></div>';
  const hid=distTableHidden(sec);
  const head=`<div class="dp-it-head"><b>${s.items.length} to sort</b><span class="dp-it-sub">${s.red?s.red+' to fix · ':''}${s.amber} to check · click a line to go to it</span><button type="button" class="dp-it-tog" onclick="distTableToggle('${t.id}','${sec}')">${hid?'Show table':'Hide table'}</button></div>`;
  if(hid) return `<div class="dp-it">${head}</div>`;
  const rows=s.items.map(x=>{ const g=distIssueGo(t,sec,x.r,x.m); const lvl=x.lvl==='red'?'fix':'check';
    return `<tr class="${lvl}" onclick="${g.js}" title="${esc(g.title)}"><td class="dp-it-n">${esc(x.r.n)}</td><td class="dp-it-f">${esc(x.r.label)}</td><td><span class="dp-lvl ${lvl}">${lvl==='fix'?'Fix':'Check'}</span></td><td class="dp-it-m">${truncShow(esc(truncHide(x.m||'')))}</td><td><button type="button" class="dp-it-go${g.here?' here':''}" onclick="event.stopPropagation();${g.js}">${esc(g.lab)}</button></td></tr>`; }).join('');
  return `<div class="dp-it">${head}<table class="dp-it-t"><thead><tr><th>Row</th><th>Field</th><th></th><th>What's wrong</th><th>Where to fix it</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
// Round 76 (2026-10-15, David-approved) — show both numbers, so the badge matches
// the list underneath ("3 to fix · 3 to check", not just "3 to fix").
function distBadgeHtml(s){ const b=[]; if(s.red) b.push(`<span class="dp-badge red">${s.red} to fix</span>`); if(s.amber) b.push(`<span class="dp-badge amber">${s.amber} to check</span>`); if(!b.length) b.push('<span class="dp-badge ok">ready</span>'); return b.join(' '); }
function distKeyTotal(t,rows){ return rows.filter(r=>r.key).reduce((s,r)=>s+distLen(r,distRowValue(t,r)),0); }
function distSectionHeadHtml(t,sec,rows){
  const s=distSummary(t,sec,rows);
  const badge=`<div class="dp-badges">${distBadgeHtml(s)}</div>`;
  let extra='';
  if(sec==='scb'){ const kt=distKeyTotal(t,rows); extra=`<div class="dp-keytotal ${kt>=800?'ok':'red'}">Key fields (Full Description, Quote #1, Marketing, Author #1 Bio) together: <b>${kt.toLocaleString('en-GB')}</b> characters. SCB needs 800+ ${kt>=800?'✓':'✕'}</div>`; }
  // Round 77 — the issue table replaces the Round 71 two-column list (each line links to its field).
  const list=distIssueTableHtml(t,sec,s);
  return `<div class="dp-sechead-status" id="dp-status-${sec}">${badge}${extra}${list}</div>`;
}
function distRender(){
  const t=getTitle(selectedId); if(!t){ gotoTitles(); return; }
  distOpenId=t.id;
  const y=window.scrollY;
  const scb=SCB_ROWS(t);
  const main=document.getElementById('main');
  main.innerHTML=`<div class="dp-page">
    <div class="dp-top">
      <button type="button" class="btn" onclick="gotoDetail('${t.id}')">← Back to title</button>
      <div class="dp-title"><div class="dp-title-main">${esc(t.title||'Untitled')}</div><div class="dp-title-sub">${esc(t.subtitle||'')}${t.authors?' · '+esc(distPretext(t))+' '+esc(t.authors):''}</div></div>
      <span class="dp-legend"><span class="dp-key-dist"></span> editable here (distributor-only) · everything else comes from the title page</span>
    </div>
    <div class="dp-jump" role="navigation" aria-label="Distributor page: ${esc(t.title||'Untitled')}">
      <div class="dp-bar-title" title="You are on the distributor page for ${esc(t.title||'Untitled')}">${t.coverThumbnailFile?`<img class="dp-bar-cover" src="${esc(t.coverThumbnailFile)}" alt="" onerror="this.remove()">`:''}<div class="dp-bar-text"><div class="dp-bar-name">${esc(t.title||'Untitled')}</div><div class="dp-bar-meta">${esc(distBarMeta(t))}</div></div></div>
      <div class="dp-bar-btns">
        <button type="button" class="dp-bar-goto" onclick="gotoDetail('${t.id}')">Go to title page</button>
        <button type="button" onclick="distJump('dp-sec-scb')">SCB <span id="dp-jb-scb"></span></button>
        <button type="button" onclick="distJump('dp-sec-ta')">Turnaround <span id="dp-jb-ta"></span></button>
        <button type="button" onclick="distJump('dp-ta-15')">Rights</button>
      </div>
    </div>
    <section class="dp-sec" id="dp-sec-scb">
      <div class="dp-sechead"><h2>SCB Distributors <span class="dp-h2-title">· ${esc(t.title||'Untitled')}</span></h2><span class="dp-secnote">In SCB's form order. Character counts include HTML tags, as SCB counts them.</span></div>
      ${distSectionHeadHtml(t,'scb',scb)}
      <div class="dp-rows">${scb.map((r,i)=>distRowHtml(t,'scb',r,i)).join('')}</div>
    </section>
    <section class="dp-sec" id="dp-sec-ta">${typeof distTaSectionHtml==='function'?distTaSectionHtml(t):'<div class="dp-sechead"><h2>Turnaround</h2></div><p class="dp-sub">Coming in the next round.</p>'}</section>
  </div>`;
  distJumpBadges(t);
  if(typeof autoGrowAll==='function') autoGrowAll(main);
  window.scrollTo(0,y);
}
// Round 75 — the sticky bar says which title this is: ISBN · binding · pages.
function distBarMeta(t){ const c=t.commercial||{}; const isbn=c.isbnPbk||c.isbnHbk||'';
  return [isbn?'ISBN '+isbn:'No ISBN yet', c.isbnPbk?'Paperback':(c.isbnHbk?'Hardback':''), pagesOut(t,'pp')].filter(Boolean).join(' · '); }
function distJumpBadges(t){
  const s=distSummary(t,'scb',SCB_ROWS(t)); const el=document.getElementById('dp-jb-scb'); if(el){ el.className='dp-jb'; el.innerHTML=distBadgeHtml(s); }
  if(typeof TA_ROWS==='function'){ const s2=distSummary(t,'ta',TA_ROWS(t)); const e2=document.getElementById('dp-jb-ta'); if(e2){ e2.className='dp-jb'; e2.innerHTML=distBadgeHtml(s2); } }
}
// After typing in a distributor-only field: refresh flags, counts, conversions — never the input itself.
function distRefresh(id){
  const t=getTitle(id); if(!t || view!=='dist') return;
  [['scb',SCB_ROWS(t)]].concat(typeof TA_ROWS==='function'?[['ta',TA_ROWS(t)]]:[]).forEach(([sec,rows])=>{
    rows.forEach(r=>{ if(r.h) return; const el=document.getElementById(`dp-${sec}-${r.n}`); if(!el) return;
      const ev=distEval(t,r); el.className=el.className.replace(/lvl-\w+/,'lvl-'+ev.level);
      const m=el.querySelector('.dp-msgs'); if(m) m.innerHTML=distMsgs(ev);
      if(r.kind==='weight'){ const o=el.querySelector('[data-conv="oz"]'); if(o) o.textContent=distOz(distGet(t).weightG)||'?'; }
      if(r.kind==='size'){ const o=el.querySelector('[data-conv="spine"]'); if(o) o.textContent=distInFromMm(distGet(t).spineMm)||'?'; }
      if(r.src==='dist' && r.cap){ const c=el.querySelector('.scb-count'); if(c){ const n=distLen(r,distRowValue(t,r)); c.className='scb-count '+(n>r.cap?'red':'ok'); c.textContent=n.toLocaleString('en-GB')+' / '+r.cap.toLocaleString('en-GB'); } }
      if(r.mirror){ const mv=el.querySelector('[data-mirror]'); if(mv) mv.textContent=r.get(); }
      if(r.kind==='urls'){ const vv=el.querySelector('.dp-val'); if(vv) vv.innerHTML=distUrlsHtml(t); }
    });
    const st=document.getElementById('dp-status-'+sec); if(st){ const open=!!(st.querySelector('details')||{}).open; st.outerHTML=distSectionHeadHtml(t,sec,rows); if(open){ const d=document.querySelector('#dp-status-'+sec+' details'); if(d) d.open=true; } }
  });
  distJumpBadges(t);
}
function distJump(elId){ const el=document.getElementById(elId); if(!el) return; const bar=document.querySelector('.dp-jump'); const hh=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hh'))||64; const off=bar?hh+4+bar.offsetHeight+10:120; const top=el.getBoundingClientRect().top+window.scrollY-off; window.scrollTo({top,behavior:'smooth'}); el.classList.add('dp-flash'); setTimeout(()=>el.classList.remove('dp-flash'),1400); }
// Round 71 — remember the distributor page + scroll position, so the floating
// "← Back to distributor page" chip on the title page returns to the same spot.
let distReturn=null;
function distEditOnTitle(id,sec,elId){
  if(view==='dist') distReturn={id,y:window.scrollY};
  gotoDetail(id);
  setTimeout(()=>{ if(sec && sec!=='top' && typeof setAccordOpen==='function') setAccordOpen(id,sec,true);
    setTimeout(()=>{ const el=document.getElementById(elId); if(el){ el.scrollIntoView({block:'center'}); try{ el.focus({preventScroll:true}); }catch(e){} el.classList.add('dp-flash'); setTimeout(()=>el.classList.remove('dp-flash'),1400); } },60); },30);
}
// ─── Round 72 (2026-10-10, David-approved) — code dropdowns (BIC / BISAC / Thema) ───
// One shared list per kind, in the Sheet's "Codes" tab (list | code | description |
// addedBy | addedOn), so a code David adds once is there for every title, on every
// device. A title stores the CODE only (e.g. "AP"); the description is looked up.
// Seeded with nothing but BIC "AP / Film, TV & Radio" (David's own example).
const CODE_LISTS={BIC:'BIC',BISAC:'BISAC',THEMA:'Thema'};
const THEMA_URL='https://ns.editeur.org/thema';
const BIC_PDF_PATH='D:\\PRODUCTION & PUBLICITY\\101201 bic2.1 complete rev.pdf';
function codeListName(k){ return CODE_LISTS[k]||k; }
function codeRowsToObjs(rows){ return (rows||[]).map((r,i)=>({list:String(r[0]||'').trim().toUpperCase(),code:String(r[1]||'').trim(),desc:String(r[2]||'').trim(),addedBy:r[3]||'',addedOn:r[4]||'',_row:i+2})).filter(c=>c.list&&c.code); }
function codesFor(k){ return (data.codes||[]).filter(c=>c.list===k).slice().sort((x,y)=>x.code.localeCompare(y.code,'en',{numeric:true})); }
function codeLookup(k,code){ const c=String(code||'').trim().toUpperCase(); return codesFor(k).find(x=>x.code.toUpperCase()===c)||null; }
function codeLabel(c){ return c.desc?c.code+' / '+c.desc:c.code; }
function distCodeValueHtml(t,r){
  const d=distGet(t), id=t.id, cur=String(d[r.dk]||'');
  const opts=codesFor(r.codes).map(c=>({value:c.code,label:codeLabel(c)}));
  const sel=growableListSelectHtml(`dp-code-${id}-${r.dk}`,cur,opts,`distCodeSelect('${id}','${r.dk}','${r.codes}',this)`,codeListName(r.codes)+' code');
  const chip=`<span class="dp-chip">${esc(r.chip||(r.shared?'SCB + Turnaround':'SCB only'))}</span>`;
  let help='';
  if(r.help==='thema') help=`<div class="dp-sub">Find Thema codes: <a href="${THEMA_URL}" target="_blank" rel="noopener">ns.editeur.org/thema</a></div>`;
  if(r.help==='bic') help=`<div class="dp-sub">BIC reference (David’s PDF): <span class="dp-path">${esc(BIC_PDF_PATH)}</span></div>`;
  const curC=cur?codeLookup(r.codes,cur):null;
  const editDesc=curC?` <button type="button" class="dp-go" onclick="distCodeEditDesc('${id}','${r.codes}','${esc(curC.code)}')">Edit description ✎</button>`:'';
  return `<div class="dist-edit dist-code">${sel}${chip}</div><div class="dp-sub">Codes you add here are kept for every title (BPH Sheet, “Codes” tab).${editDesc}</div>${help}`;
}
async function distCodeSelect(id,dk,list,sel){
  if(sel.value!=='__add_new__'){ distSet(id,dk,sel.value); return; }
  const name=codeListName(list);
  const ex=list==='BIC'?'AP':(list==='BISAC'?'PER004030':'ATF');
  const code=(window.prompt('New '+name+' code (e.g. '+ex+'):')||'').trim().toUpperCase();
  if(!code){ distRenderKeep(); return; }
  let c=codeLookup(list,code);
  if(!c){
    const desc=(window.prompt('Description for '+code+' (e.g. '+(list==='BIC'?'Film, TV & Radio':'what the code means')+'):')||'').trim();
    c={list,code,desc,addedBy:(typeof getUserIdentity==='function'&&getUserIdentity())||'',addedOn:new Date().toISOString().slice(0,10),_row:null};
    data.codes.push(c);
    if(!devMode){
      try{ c._row=await sheetsAppend(CFG.TITLES_SHEET_ID,'Codes',[c.list,c.code,c.desc,c.addedBy,c.addedOn]); }
      catch(e){ const auth=isAuthFailure(e); showReconnect(auth?'Code not saved to the shared list: signed out / token expired. Reconnect, then add it again.':'Code not saved to the shared list ('+e.message+'). Is there a “Codes” tab in the BPH Sheet?',auth); console.error(e); }
    }
  }
  distSet(id,dk,c.code); distRenderKeep();
}
// Round 76 (2026-10-15, David-approved) — fix a code's description (blank or misspelt) in place.
// One shared list, so the change shows on every title. Writes only that one cell (Codes!C<row>).
async function distCodeEditDesc(id,list,code){
  const c=codeLookup(list,code); if(!c) return;
  const v=window.prompt('Description for '+c.code+' ('+codeListName(list)+'). It changes for every title:',c.desc||'');
  if(v===null) return; const desc=v.trim(); if(desc===c.desc) return;
  const old=c.desc; c.desc=desc; distRenderKeep();
  if(devMode) return;
  if(!c._row){ ctToast('Description changed on this screen only: reload BPH, then edit it again to save it.'); return; }
  try{
    // Round 118 — check the row still holds this code and the description we read.
    const rows = await bphCheckRead('Codes!A2:C2000');
    const i = rows.findIndex(r=>String(r[0]||'').trim().toUpperCase()===c.list && String(r[1]||'').trim()===c.code);
    if(i<0) throw new Error('that code is no longer in the shared list; reload BPH first');
    const there = String(rows[i][2]||'').trim();
    if(there!==old && there!==desc) throw new Error('it has changed elsewhere to "'+there+'"; reload BPH first. You typed: "'+desc+'"');
    c._row = i+2;
    await sheetsPut(CFG.TITLES_SHEET_ID,'Codes!C'+c._row,[desc]); ctToast('Description saved for '+c.code+'.'); }
  catch(e){ c.desc=old; distRenderKeep(); const auth=isAuthFailure(e); showReconnect(auth?'Description not saved: signed out / token expired. Reconnect, then try again.':'Description not saved ('+e.message+').',auth); console.error(e); }
}
function distRenderKeep(){ if(view==='dist') distRender(); }
// Round 72 — "sent on" dates come from the Production Pipeline (Marketing Detail),
// one source of truth: Info Turnaround → "Kit sent to Turnaround on", Info SCB → "Info sent to SCB on".
function distStageOf(t,name){ const i=t.pipeline.stages.findIndex(s=>s.name===name); return i<0?null:{s:t.pipeline.stages[i],i}; }
function distStageRow(t,n,label,stageName){ const st=distStageOf(t,stageName);
  return {n,label,kind:'stage',src:'derived',how:'Production Pipeline → Marketing Detail → '+stageName,stage:()=>distStageOf(t,stageName),legacy:stageName==='Info Turnaround'?'taSent':'',
    go:st?{sec:'pipeline',el:`f-${t.id}-stage-${st.i}`}:null,get:()=>{ const x=distStageOf(t,stageName); return x?x.s.expectedDate:''; }}; }
function distStageValueHtml(t,r){ const st=r.stage(); if(!st) return '<span class="dp-empty">no such pipeline stage</span>';
  const dt=st.s.expectedDate;
  return `<span class="dp-line">${dt?esc(distUkDate(dt)):'<span class="dp-empty">no date in the pipeline yet</span>'}</span> <span class="dp-stage-pill">${esc(st.s.status)}</span>`; }
function distReturnChipSync(){
  let el=document.getElementById('dist-return-chip');
  const show=view==='detail' && distReturn && distReturn.id===selectedId;
  if(!show){ if(el) el.remove(); if(view!=='detail' && view!=='dist') distReturn=null; return; }
  if(!el){ el=document.createElement('button'); el.type='button'; el.id='dist-return-chip'; el.className='dist-return-chip'; el.onclick=distBack; document.body.appendChild(el); }
  el.innerHTML='&#8592; Back to distributor page';
}
function distBack(){ const r=distReturn; if(!r) return; distReturn=null; gotoDist(r.id); const y=r.y; requestAnimationFrame(()=>{ window.scrollTo(0,y); setTimeout(()=>window.scrollTo(0,y),60); }); }
function distRowsFor(t,sec){ return sec==='ta'?TA_ROWS(t):SCB_ROWS(t); }
function distCopy(id,sec,i,mode,btn){
  const t=getTitle(id); if(!t) return; const r=distRowsFor(t,sec)[i]; if(!r) return;
  let v=distRowValue(t,r);
  if(r.kind==='size'){ const o=distSizeOut(t); ctCopyText([o.w,o.h,o.th].join(' / '),btn,'Size copied'); return; }
  if(r.kind==='weight'){ ctCopyText(distOz(distGet(t).weightG),btn,'Ounces copied'); return; }
  if(sec==='ta' && r.out) v=r.out();
  if(mode==='html'){ ctCopyText(sec==='ta'?distTaHtml(r,v):distOutHtml(r,v),btn,'Basic HTML copied'); return; }
  if(mode==='fmt'){ scbCopyRich(sec==='ta'?distTaHtml(r,v):distOutHtml(r,v),btn,'Copied with formatting'); return; }
  ctCopyText(String(v||'').replace(/\s?\[TRUNCATED\]/g,''),btn,'Copied');
}
function distCopyRelated(id,btn){ const t=getTitle(id); if(!t) return; const rows=(t.content.competingTitles||[]).filter(r=>r.title||r.isbn); if(!rows.length){ ctToast('Nothing to copy'); return; } ctCopyText(rows.map(r=>r.isbn?`${r.title} — ${r.isbn}`:r.title).join('\n'),btn,rows.length+' titles copied'); }
function distTaHtml(r,v){ return r.kind==='rich'?bphCleanHtml(plainToRichHtml(String(v||''))).html.replace(/\s?\[TRUNCATED\]/g,''):(r.kind==='list'?scbListHtml(v):bphEscText(String(v||''))); }

// ─── Round 70 (2026-10-09, David-approved) — Distributor page: Turnaround section ───
// Fields in the Turnaround AI-sheet order (Dean Thorn's kit builder), then
// Turnaround's sales-kit checklist. Same rules as SCB: title-page text is
// read-only here; Turnaround-only fields are editable and highlighted.
// Turnaround has no character limits, so counts are words (for the AI
// sheet's layout), not characters.
const TA_RIGHTS_DEFAULT='Headpress controls world rights. All translation rights available. Enquiries: headoffice@headpress.com'; // Priya Vance's Option 2, approved 09-10 (same text as Dean's kit)
const TA_ORIGIN_DEFAULT='United Kingdom';
function distWords(h){ const s=distTxt(h); return s?s.split(/\s+/).length:0; }
function distUkDate(iso){ const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(iso||''); if(!m) return ''; return (+m[3])+' '+['January','February','March','April','May','June','July','August','September','October','November','December'][+m[2]-1]+' '+m[1]; }
function distPrice(v,cur){ const m=String(v||'').match(/\d+(?:\.\d{1,2})?/); return m?cur+m[0]:''; }
function TA_ROWS(t){
  const c=t.content, a=t.authorInfo, d=distGet(t), Q=distQuotes(t), tr=distTrim(t);
  const ed=(sec,el)=>({sec,el:`f-${t.id}-${el}`});
  const editor=/editor/i.test(a.contributorRole||'');
  return [
  {h:'Key data (AI sheet, page 1)'},
  {n:'1',label:'Title',req:1,kind:'line',src:'main',go:ed('top','title'),get:()=>t.title},
  {n:'2',label:'Subtitle',kind:'line',src:'main',go:ed('top','subtitle'),get:()=>t.subtitle},
  {n:'3',label:'Author line',req:1,kind:'line',src:'derived',how:'contributor role + Author',go:ed('top','authors'),get:()=>t.authors?(editor?'Edited by '+t.authors:t.authors):''},
  {n:'4',label:'Sales handle',req:1,kind:'line',src:'main',go:ed('content','salesHandle'),get:()=>c.salesHandle},
  {n:'5',label:'Publication',req:1,kind:'line',src:'derived',how:'Street Date',go:ed('dates','streetDate'),get:()=>distUkDate(t.dates.streetDate)},
  {n:'6',label:'Price UK',req:1,kind:'line',src:'derived',how:'Cover Price PBK (UK £)',go:ed('commercial','pbkGBP'),get:()=>{ const p=distPrice(t.price.pbkGBP,'£'); return p?'UK '+p:''; },chk:(v,R,A)=>{ if(/\$|\//.test(t.price.pbkGBP||'')) A.push('The UK price field holds “'+t.price.pbkGBP+'”. Check it on the title page.'); }},
  {n:'7',label:'Price US',req:1,kind:'line',src:'derived',how:'Cover Price PBK (US $)',go:ed('commercial','pbkUSD'),get:()=>{ const p=distPrice(t.price.pbkUSD,'$'); return p?'US '+p:''; }},
  {n:'8',label:'ISBN (paperback)',req:1,kind:'line',src:'main',go:ed('commercial','isbnPbk'),get:()=>t.commercial.isbnPbk,chk:(v,R)=>{ if(v && ctIsbnStatus(v)!=='ok13') R.push('Not a valid ISBN-13'); }},
  {n:'9',label:'eBook ISBN + price (Digital version only)',kind:'line',src:'derived',how:'never on the Turnaround print version',go:ed('commercial','isbnEbk'),get:()=>t.commercial.isbnEbk?(t.commercial.isbnEbk+(t.price.ebkUSD?' · US '+distPrice(t.price.ebkUSD,'$'):'')):'',chk:(v,R,A)=>{ if(v && !t.price.ebkUSD) A.push('No eBook price in BPH'); if(/£/.test(t.price.ebkUSD||'')) A.push('eBook price “'+t.price.ebkUSD+'” is in £ but the field is US $.'); }},
  {n:'10',label:'Format',req:1,kind:'line',src:'derived',how:'trim · binding · pages',go:ed('commercial','trimSize'),get:()=>[tr?Math.round(tr.hMm)+' × '+Math.round(tr.wMm)+' mm':'',t.commercial.isbnPbk?'Paperback':(t.commercial.isbnHbk?'Hardback':''),pagesOut(t,'pages')].filter(Boolean).join(' · '),chk:(v,R,A)=>{ if(!t.commercial.pages) R.push('No page count in BPH'); if(!tr) R.push('No trim size BPH can read'); if(t.commercial.pages && t.commercial.pagesTbc) A.push(TBC_CHECK_PAGES); }},
  {n:'11',label:'Illustrations',req:1,kind:'line',src:'main',how:'buyers want this stated, even “None”',go:ed('commercial','illustrationsText'),get:()=>illusOut(t),chk:(v,R,A)=>{ if(v && t.commercial.illustrationsTbc) A.push(TBC_CHECK_ILLUS); }},
  // Round 74 — Dean's kit now prints SCB's Content Information as a "Contents" row under Illustrations.
  {n:'11a',label:'Contents (Content Information)',kind:'line',src:'derived',mirror:1,jump:'38',how:'set in the SCB section; left off the sheet if empty',get:()=>d.contentInfo||''},
  {n:'12',label:'Subject / category',kind:'line',src:'main',how:'Category UK',go:ed('commercial','categoryUK'),get:()=>t.commercial.categoryUK||''},
  {n:'13',label:'Thema code',kind:'code',codes:'THEMA',src:'dist',dk:'thema',chip:'Turnaround only',help:'thema'},
  {n:'14',label:'BIC code',kind:'code',codes:'BIC',src:'dist',dk:'bic',chip:'Turnaround only',help:'bic'},
  {n:'15',label:'Rights (AI sheet)',kind:'rights',src:'dist',dk:'rights',chip:'Turnaround only',def:TA_RIGHTS_DEFAULT},
  {n:'16',label:'Spine (mm)',kind:'line',src:'derived',mirror:1,how:'set in the SCB section',get:()=>d.spineMm||''},
  {n:'17',label:'Weight (g)',kind:'line',src:'derived',mirror:1,how:'set in the SCB section',get:()=>d.weightG||''},
  {n:'18',label:'Country of origin',kind:'line',src:'dist',dk:'origin',chip:'Turnaround only',def:TA_ORIGIN_DEFAULT},
  {n:'19',label:'Product page URL',kind:'line',src:'dist',dk:'productUrl',chip:'Turnaround only',ph:'https://headpress.com/product/…',hint:'Same value as “Product page” at the top of the title page. Left off the sheet until the page is live (Dean).',hintGo:ed('top','productUrl'),chk:(v,R)=>{ if(v && !/^https:\/\//.test(v)) R.push('Must start https://'); }},
  {n:'20',label:'Publisher',req:1,kind:'line',src:'main',how:'imprint only, never Turnaround or SCB',go:ed('dates','imprint'),get:()=>t.imprint},
  {h:'Copy (AI sheet, pages 1–2)'},
  {n:'21',label:'Description',req:1,kind:'rich',src:'main',how:'Jacket Blurb',words:430,go:ed('content','jacketBlurb'),get:()=>c.jacketBlurb},
  {n:'22',label:'Selling points',kind:'list',src:'main',how:'Selling Points UK',go:ed('content','sellingPointsUK'),get:()=>c.sellingPointsUK},
  {n:'23',label:'Target audience',kind:'line',src:'main',go:ed('content','targetAud'),get:()=>c.targetAudience},
  {n:'24',label:'Keywords',kind:'line',src:'main',go:ed('content','keywords'),get:()=>c.keywords},
  {n:'25',label:editor?'About the editor':'About the author',req:1,kind:'rich',src:'main',how:'Author Bio',go:ed('author','bio'),get:()=>a.bio},
  {n:'26',label:'Bibliography',kind:'rich',src:'main',how:'Previous Publications',go:ed('author','prevPubs'),get:()=>a.previousPublications},
  {n:'27',label:'Marketing & promotion',kind:'rich',src:'main',how:'Marketing Notes UK',go:ed('publicity','marketingUK'),get:()=>t.publicity.marketingUK,chk:(v,R,A)=>{ if(distTxt(v)) A.push('Printed as written: read it before sending (Dean).'); }},
  {n:'28',label:'Praise',kind:'rich',src:'main',how:'Quotes, one per paragraph',go:ed('content','quotes'),get:()=>Q.map(q=>'<p>'+bphEscText(q.v)+'</p>').join(''),chk:(v,R,A)=>{ if(Q.some(q=>q.joined)) A.push('A quote’s attribution is stored as its own line in BPH; joined here.'); }},
  {n:'29',label:'Competing titles',kind:'related',src:'main',soft:1,go:ed('content','ct-title-0'),get:()=>(c.competingTitles||[]).filter(r=>r.title||r.isbn)},
  {n:'30',label:'Publicity contact',kind:'line',src:'derived',how:'PR contact (Key Contacts)',get:()=>/jen/i.test(t.publicity.prContact||'')?'jen@headpress.com':(t.publicity.prContact||'')},
  {h:'Sales kit checklist (Turnaround)'},
  {n:'K1',label:'Cover JPG named with the ISBN-13 (e.g. 9781915316585.jpg)',kind:'check',src:'dist',dk:'taCover',chip:'Turnaround only'},
  {n:'K2',label:'AI sheet (Print PDF) built and checked',kind:'check',src:'dist',dk:'taAi',chip:'Turnaround only'},
  {n:'K3',label:'Interior images',kind:'check',src:'dist',dk:'taImages',chip:'Turnaround only',opt:1},
  {n:'K4',label:'Sample spreads',kind:'check',src:'dist',dk:'taSpreads',chip:'Turnaround only',opt:1},
  distStageRow(t,'K5','Kit sent to Turnaround on','Info Turnaround')
  ];
}
// ─── Round 82 (2026-10-16, David GO) — "Build sales kit" button ───
// Calls Marcus Webb's launcher job: pka-run://turnaround-kit/<title_id>. It runs
// Dean's builder on David's PC (next version number, never overwrites, never sends);
// results show there in the PKA Run window + a toast. BPH gets nothing back.
// Shown only on a device flagged "can build kits" (localStorage, per browser):
// David's PC has the launcher; the laptop, Chromebook and Jen's machine don't.
const KIT_URL_RE=/^pka-run:\/\/turnaround-kit\/[a-z0-9]+(-[a-z0-9]+)*\/?$/; // Marcus's contract (case-sensitive)
const KIT_DEVICE_KEY='bph_kit_device';
// Round 84 (16-10, David): one label everywhere, "Build Sales Kit" (no "first" variant).
function kitDeviceOn(){ try{ return localStorage.getItem(KIT_DEVICE_KEY)==='1'; }catch(e){ return false; } }
function kitDeviceSet(on){ try{ if(on) localStorage.setItem(KIT_DEVICE_KEY,'1'); else localStorage.removeItem(KIT_DEVICE_KEY); }catch(e){}
  const cb=document.getElementById('kit-device-cb'); if(cb) cb.checked=kitDeviceOn();
  ctToast(kitDeviceOn()?'This device can now build sales kits.':'Sales kit button turned off on this device.');
  if(view==='dist') distRender(); else if(view==='detail') render(); }
function kitUrl(id){ return 'pka-run://turnaround-kit/'+String(id||''); }
const KIT_LABEL='Build Sales Kit';
// Round 100 (2026-11-11, David): hover text on all three Build Sales Kit buttons (text only; same button, same pka-run link).
const KIT_TIP='Builds a fresh sales kit for this title, with a QR code to its product page if that page is live. Then tick “Show sales kit” on the product page in WordPress to make it downloadable. Saves your edits first.';
// Round 84 (16-10, David): mode false = Turnaround head, true = K2 link, 'title' = title page.
// All three say "Build Sales Kit" and run kitBuild(). No "asked for" text or hover.
function kitBtnHtml(t,small){ if(!kitDeviceOn()) return '';
  const onTitle=small==='title', link=small===true;
  const cls=link?'dp-go kit-link':(onTitle?'btn btn-export kit-btn kit-btn-title':'btn btn-sm kit-btn');
  return `<button type="button" class="${cls}"${onTitle?` id="kit-title-btn-${t.id}"`:''} onclick="kitBuild('${t.id}')" title="${KIT_TIP}">${KIT_LABEL}</button>`; }
function kitK2Html(t){ const b=kitBtnHtml(t,true); return b?`<div class="dp-sub kit-k2">${b}</div>`:''; }
function kitLaunch(url){ window.location.href=url; } // opens the pka-run handler (Chrome asks once: tick "Always allow")
async function kitSaveNow(id){
  if(devMode) return true;
  if(saveTimers[id]){ clearTimeout(saveTimers[id]); delete saveTimers[id]; }
  if(pendingSaveTitleIds.has(id)) await saveTitle(id);
  return !pendingSaveTitleIds.has(id);
}
function kitDialog(html,okLabel,cancelLabel){ return new Promise(res=>{
  const o=document.createElement('div'); o.className='modal-overlay kit-modal'; o.setAttribute('role','dialog'); o.setAttribute('aria-modal','true');
  o.innerHTML=`<div class="modal" style="max-width:520px">${html}<div class="kit-acts"><button type="button" class="btn kit-cancel">${esc(cancelLabel)}</button><button type="button" class="btn btn-primary kit-ok">${esc(okLabel)}</button></div></div>`;
  const done=v=>{ o.remove(); document.removeEventListener('keydown',key); res(v); };
  const key=e=>{ if(e.key==='Escape') done(false); };
  o.querySelector('.kit-ok').onclick=()=>done(true); o.querySelector('.kit-cancel').onclick=()=>done(false);
  o.addEventListener('click',e=>{ if(e.target===o) done(false); });
  document.addEventListener('keydown',key); document.body.appendChild(o); o.querySelector('.kit-cancel').focus(); }); }
let kitBusy=false;
async function kitBuild(id){
  const t=getTitle(id); if(!t||kitBusy) return;
  const url=kitUrl(t.id);
  if(!KIT_URL_RE.test(url)){ ctToast('This title’s key (“'+t.id+'”) can’t be sent to the kit builder. Ask Mia/Marcus.'); return; }
  kitBusy=true;
  try{
    // 1. Save edits still waiting: the kit reads the Sheet, not this page.
    if(!(await kitSaveNow(id))){
      if(!(await kitDialog('<h3 class="kit-h">Your latest edits haven’t saved</h3><p class="kit-p">The kit is built from the Sheet, so it won’t include them. Check you’re signed in (the sync light), or build from what the Sheet has now.</p>','Build anyway','Cancel'))) return;
    }
    // 2. "To fix" lines: warn, but allow (David 16-10). "To check" (incl. TBC) never stops a build.
    const s=distSummary(t,'ta',TA_ROWS(t)); const fix=s.items.filter(x=>x.lvl==='red');
    if(fix.length){
      const li=fix.slice(0,8).map(x=>`<li><b>${esc(x.r.n)}</b> ${esc(x.r.label)}: ${esc(x.m)}</li>`).join('')+(fix.length>8?`<li>…and ${fix.length-8} more</li>`:'');
      if(!(await kitDialog(`<h3 class="kit-h">Build the sales kit anyway?</h3><p class="kit-p">Turnaround still has <b>${fix.length} to fix</b>. The kit will show yellow “[… not in BPH]” chips for these:</p><ul class="kit-ul">${li}</ul><p class="kit-p kit-small">“To check” lines, including TBC, never stop a build.</p>`,'Build a draft anyway','Fix first'))) return;
    }
    // 3. Call the launcher. (Round 84: no stamp is recorded any more; nothing read it once K2 stopped showing it.)
    kitLaunch(url);
    ctToast('Building… results will pop up on your PC.');
  } finally { kitBusy=false; }
}
// One-time device setup: open BPH with #kit-device-on (or tick the box in "Who's posting?").
function kitHashCheck(){ const h=(location.hash||'').toLowerCase();
  if(h==='#kit-device-on'||h==='#kit-device-off'){ kitDeviceSet(h==='#kit-device-on'); try{ history.replaceState(null,'',location.pathname+location.search); }catch(e){} } }
window.addEventListener('hashchange',kitHashCheck);
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',kitHashCheck); else kitHashCheck();
// ─── Round 94 (04-11-2026, Mia Chen) — deep link ───
// #title=<title_id> opens that title's page; add &section=print-checks to open
// and scroll to section 9 (any SECTION_KEYS key also works, e.g. section=poTracker).
// Fallback: title= may also be a 13-digit ISBN (pbk or hbk). Read at page load and
// held until the titles are in (loadAllData / sample data), or applied at once on a
// later hashchange. The hash is then cleared so a reload doesn't jump again.
let bphDeepLink=null;
const BPH_DL_SECTIONS={'print-checks':'printChecks','printchecks':'printChecks','9':'printChecks'};
function bphParseDeepLink(){ const h=(location.hash||'').replace(/^#/,''); if(!/^title=/i.test(h)) return null;
  const p=new URLSearchParams(h), id=(p.get('title')||'').trim(); return id?{id,section:(p.get('section')||'').trim()}:null; }
function bphDeepSectionKey(s){ if(!s) return ''; const k=s.toLowerCase(); return BPH_DL_SECTIONS[k]||SECTION_KEYS.find(x=>x.toLowerCase()===k.replace(/[-_ ]/g,''))||''; }
function bphApplyDeepLink(){
  if(!bphDeepLink || !data.titles.length) return false;
  const dl=bphDeepLink; bphDeepLink=null;
  try{ history.replaceState(null,'',location.pathname+location.search); }catch(e){}
  const lc=dl.id.toLowerCase(), dig=dl.id.replace(/[^0-9Xx]/g,'');
  const t=getTitle(dl.id) || data.titles.find(x=>String(x.id).toLowerCase()===lc)
    || (dig.length>=10 && data.titles.find(x=>{ const c=x.commercial||{}; return [c.isbnPbk,c.isbnHbk].some(v=>v && String(v).replace(/[^0-9Xx]/g,'')===dig); }));
  if(!t){ ctToast('BPH has no title "'+dl.id+'"'); return true; }
  gotoDetail(t.id);
  const key=bphDeepSectionKey(dl.section);
  if(key) restoreDetailPosition(t.id,key,0); else window.scrollTo(0,0);
  // Print Checks fills in after its Sheet read; until then the page may be too short to
  // bring section 9 to the top. Scroll again once it has loaded, unless David has moved.
  // (Scroll anchoring nudges scrollY by itself, so "moved" = a real wheel/key/touch/click.)
  if(key==='printChecks' && typeof pckOpen==='function'){ let moved=false; const ev=['wheel','keydown','touchstart','mousedown'], mv=()=>{ moved=true; };
    ev.forEach(n=>window.addEventListener(n,mv,{once:true,passive:true}));
    pckOpen(t.id).then(()=>{ ev.forEach(n=>window.removeEventListener(n,mv)); if(!moved && view==='detail' && selectedId===t.id){ const el=document.getElementById(`asec-${t.id}-${key}`); if(el) el.scrollIntoView({behavior:'auto',block:'start'}); } }).catch(()=>{}); }
  return true;
}
function bphDeepLinkCheck(){ const dl=bphParseDeepLink(); if(dl){ bphDeepLink=dl; bphApplyDeepLink(); } }
window.addEventListener('hashchange',bphDeepLinkCheck);
bphDeepLinkCheck();
function distTaSectionHtml(t){
  const rows=TA_ROWS(t);
  return `<div class="dp-sechead"><h2>Turnaround <span class="dp-h2-title">· ${esc(t.title||'Untitled')}</span></h2>${kitBtnHtml(t,false)}<span class="dp-secnote">In the AI-sheet order (Dean’s kit builder). Turnaround has no character limits; word counts are for the sheet’s layout.${kitDeviceOn()?' “Build Sales Kit” runs Dean’s builder on this PC.':''}</span></div>
    ${distSectionHeadHtml(t,'ta',rows)}
    <div class="dp-rows">${rows.map((r,i)=>distRowHtml(t,'ta',r,i)).join('')}</div>`;
}

// ─── Round 65 (2026-10-09) — "Original" snapshot per field ───
// The first time text is pasted into an EMPTY field, BPH keeps a copy of
// it, dated. Later edits and cuts never touch it. "Replace original" saves
// the current text as the new original on purpose (e.g. a fresh author file).
// Which JSON cell each field's original lives in (the cell the field itself
// is saved in):
const ORIG_BLOB={
  'content.fullDescription':'editorial_json','content.jacketBlurb':'editorial_json','content.briefDescription':'editorial_json','content.salesHandle':'editorial_json',
  'toc.tableOfContents':'editorial_json','toc.excerpt':'editorial_json','toc.howICameToWriteThis':'editorial_json',
  'publicity.publicityStatement':'publicity_json','publicity.marketing':'publicity_json','publicity.marketingUK':'publicity_json','publicity.marketingUSA':'publicity_json',
  'content.sellingPoints':'publicity_json','content.sellingPointsUK':'publicity_json','content.sellingPointsUSA':'publicity_json','content.quotes':'publicity_json','content.targetAudience':'publicity_json',
  'authorInfo.bio':'authorInfo_json','authorInfo.otherContributors':'authorInfo_json','authorInfo.socials':'authorInfo_json','authorInfo.previousPublications':'authorInfo_json',
  // Round 81 — Pages: the old TEXT a number replaced (see pagesBoxHtml). Kept in the production-notes cell.
  'commercial.pages':'productionNotes_json'
  // Internal notes fields (print, PO, production, future edition) have no
  // original: they're David's own notes, not copy that gets cut for SCB.
};
const ORIG_CELL_MAX=45000; // Google Sheets cell limit is 50,000 characters; keep headroom
function origFrom(blob){ const o=blob&&blob._orig; if(!o||typeof o!=='object') return {}; const r={}; Object.keys(o).forEach(k=>{ const e=o[k]; if(e&&typeof e==='object'&&typeof e.v==='string'){ r[k]={v:e.v,d:e.d||''}; if(typeof e.pv==='string'&&e.pv){ r[k].pv=e.pv; r[k].pd=e.pd||''; } } }); return r; }
let origCapWarned={};
function origJson(t,blobName,obj){
  delete obj._orig;
  const all=t.originals||{};
  const mine=Object.keys(all).filter(k=>ORIG_BLOB[k]===blobName && all[k] && all[k].v);
  if(!mine.length) return JSON.stringify(obj);
  const o={}; mine.forEach(k=>{ o[k]={v:all[k].v,d:all[k].d||''}; if(all[k].pv){ o[k].pv=all[k].pv; o[k].pd=all[k].pd||''; } });
  let out=JSON.stringify(Object.assign({},obj,{_orig:o}));
  if(out.length<=ORIG_CELL_MAX) return out;
  // Too big for one Sheet cell: drop the largest originals from the SAVE
  // (the field text itself is always saved in full) and warn once.
  const dropped=[];
  mine.slice().sort((a,b)=>o[b].v.length-o[a].v.length).some(k=>{ delete o[k]; dropped.push(k); out=JSON.stringify(Object.keys(o).length?Object.assign({},obj,{_orig:o}):obj); return out.length<=ORIG_CELL_MAX; });
  const key=t.id+'|'+dropped.join(',');
  if(!origCapWarned[key]){ origCapWarned[key]=1; console.warn('BPH: originals not saved (Sheet cell size limit)',t.id,dropped); try{ ctToast('Original not saved for '+dropped.length+' field(s): the Sheet cell would be too big. The field text itself is saved.'); }catch(e){} }
  return out;
}
function origDate(d){ const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(d||''); return m?m[3]+'-'+m[2]+'-'+m[1].slice(2):''; }
function origToday(){ const n=new Date(); return n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0')+'-'+String(n.getDate()).padStart(2,'0'); }
function origIsRich(path){ return !/^content\.(salesHandle|sellingPoints|sellingPointsUK|sellingPointsUSA|quotes|targetAudience)$/.test(path); }
function origSet(titleId,path,value){
  const t=getTitle(titleId); if(!t) return;
  if(!t.originals) t.originals={};
  t.originals[path]={v:String(value||''),d:origToday()};
  debouncedSave(titleId); origRefresh(titleId,path);
}
function origCaptureIfFirst(titleId,path,value){
  const t=getTitle(titleId); if(!t||!ORIG_BLOB[path]) return;
  if(t.originals && t.originals[path] && t.originals[path].v) return;
  if(!String(value||'').replace(/<[^>]+>/g,'').trim()) return;
  origSet(titleId,path,value);
}
function origElId(titleId,path){ return 'orig-'+titleId+'-'+path.replace(/\./g,'-'); }
function origBlock(titleId,path){ return `<div class="orig" id="${origElId(titleId,path)}">${origInner(titleId,path)}</div>`; }
function origInner(titleId,path){
  const t=getTitle(titleId); const o=t&&t.originals&&t.originals[path];
  if(!o||!o.v) return `<button type="button" class="orig-link" title="Keep a copy of the text as it is now. Later edits and cuts won't touch it." onclick="origReplace('${titleId}','${path}',true)">Save current text as original</button>`;
  const body = origIsRich(path) ? plainToRichHtml(o.v) : o.v.split('\n').map(l=>`<div>${esc(l)||'&nbsp;'}</div>`).join('');
  return `<details class="orig-d"><summary>View original (${esc(origDate(o.d))})</summary>
    <div class="orig-body">${body}</div>
    <div class="orig-actions"><button type="button" class="btn btn-sm btn-copy" onclick="origCopy('${titleId}','${path}',this)">Copy</button>
    <button type="button" class="orig-link" title="Save the field's current text as the new original" onclick="origReplace('${titleId}','${path}',false)">Replace original</button></div>
    ${o.pv?`<details class="orig-d orig-prev"><summary>Previous original (${esc(origDate(o.pd))})</summary><div class="orig-body">${origIsRich(path)?plainToRichHtml(o.pv):o.pv.split('\n').map(l=>`<div>${esc(l)||'&nbsp;'}</div>`).join('')}</div></details>`:''}
  </details>`;
}
function origRefresh(titleId,path){ const el=document.getElementById(origElId(titleId,path)); if(el){ const open=!!el.querySelector('details[open]'); el.innerHTML=origInner(titleId,path); if(open){ const d=el.querySelector('details'); if(d) d.open=true; } } }
function origCurrentValue(titleId,path){ const t=getTitle(titleId); if(!t) return ''; return path.split('.').reduce((o,k)=>o?o[k]:'',t)||''; }
// Round 76 (2026-10-15, David-approved) — safeguard. Both "Save current text as original" and
// "Replace original" first re-read this field's original from the Sheet (so one saved by Jen or
// another tab since the page loaded is caught), then, if an original exists, show it next to the
// new text with "Keep the existing original" as the default. Overwriting keeps the old one as the
// "previous original" (one step back), per David 15-10.
let origPending={};
async function origReplace(titleId,path,isNew){
  const t=getTitle(titleId); if(!t) return;
  const cur=origCurrentValue(titleId,path);
  if(!String(cur).replace(/<[^>]+>/g,'').trim()){ ctToast('The field is empty: nothing to save as the original.'); return; }
  let ex=(t.originals&&t.originals[path]&&t.originals[path].v)?Object.assign({},t.originals[path]):null, elsewhere=false;
  if(!devMode && t._row){
    try{
      const rows=await sheetsGet(CFG.TITLES_SHEET_ID,'Titles!A'+t._row+':'+TITLE_RANGE_LAST_COL+t._row);
      const row=rows[0]||[];
      if(row[0]===t.id){ const ci=TITLE_COLS.indexOf(ORIG_BLOB[path]); const fresh=origFrom(safeJson(row[ci],{})||{})[path];
        if(fresh && fresh.v && (!ex || fresh.v!==ex.v)){ ex=fresh; elsewhere=true; } }
    }catch(e){ console.warn('BPH: could not re-read the original from the Sheet; using this page’s copy',e); }
  }
  if(!ex){ origSet(titleId,path,cur); ctToast('Saved as the original.'); return; }
  origPending[titleId+'|'+path]={ex,cur};
  const el=document.getElementById(origElId(titleId,path)); if(!el) return;
  const show=v=>origIsRich(path)?truncShow(plainToRichHtml(truncHide(v))):truncShow(esc(truncHide(v))).replace(/\n/g,'<br>');
  const label=(ORIG_LABELS[path]||'This field');
  el.innerHTML=`<div class="orig-guard" role="alertdialog" aria-label="Overwrite the original?">
    <div class="og-h">${esc(label)} already has an original</div>
    <div class="og-sub">${elsewhere?'Saved on another device or tab since you opened this page':'Saved original'} · ${esc(origDate(ex.d))}. Saving now replaces it; the old one is kept as the “previous original”.</div>
    <div class="og-cmp"><div><b>Existing original (${esc(origDate(ex.d))})</b>${show(ex.v)}</div><div><b>Would replace it with (the field now)</b>${show(cur)}</div></div>
    <div class="og-acts"><button type="button" class="btn btn-primary btn-sm og-keep" onclick="origGuardKeep('${titleId}','${path}')">Keep the existing original</button>
    <button type="button" class="btn btn-sm og-over" onclick="origGuardOverwrite('${titleId}','${path}')">Overwrite original</button></div></div>`;
  const k=el.querySelector('.og-keep'); if(k) k.focus();
}
function origGuardKeep(titleId,path){
  const p=origPending[titleId+'|'+path]; delete origPending[titleId+'|'+path]; const t=getTitle(titleId);
  // Adopt an original saved elsewhere, so this tab's next save doesn't wipe it.
  if(p && t){ if(!t.originals) t.originals={}; const mine=t.originals[path]; if(!mine || mine.v!==p.ex.v){ t.originals[path]=Object.assign({},p.ex); debouncedSave(titleId); } }
  origRefresh(titleId,path); ctToast('Kept the existing original.');
}
function origGuardOverwrite(titleId,path){
  const p=origPending[titleId+'|'+path]; delete origPending[titleId+'|'+path]; const t=getTitle(titleId); if(!p||!t) return;
  if(!t.originals) t.originals={};
  t.originals[path]={v:String(p.cur||''),d:origToday(),pv:p.ex.v,pd:p.ex.d||''};
  debouncedSave(titleId); origRefresh(titleId,path); ctToast('Original replaced. The old one is kept as the previous original.');
}
const ORIG_LABELS={'content.jacketBlurb':'Jacket Blurb','content.fullDescription':'Full Description','content.briefDescription':'Brief Description','content.salesHandle':'Sales Handle',
  'toc.tableOfContents':'Table of Contents','toc.excerpt':'Excerpt','toc.howICameToWriteThis':'How I came to write this','publicity.publicityStatement':'Publicity Statement',
  'publicity.marketing':'Marketing','publicity.marketingUK':'Marketing Notes UK','publicity.marketingUSA':'Marketing Notes USA','content.sellingPoints':'Selling Points',
  'content.sellingPointsUK':'Selling Points UK','content.sellingPointsUSA':'Selling Points USA','content.quotes':'Quotes','content.targetAudience':'Target Audience',
  'authorInfo.bio':'Author Bio','authorInfo.otherContributors':'Other Contributors','authorInfo.socials':'Socials & Societies','authorInfo.previousPublications':'Previous Publications','commercial.pages':'Pages'};
function origCopy(titleId,path,btn){
  const t=getTitle(titleId); const o=t&&t.originals&&t.originals[path]; if(!o) return;
  if(!origIsRich(path)){ ctCopyText(o.v,btn,'Original copied'); return; }
  scbCopyRich(plainToRichHtml(o.v),btn,'Original copied');
}
// Copy rich text so it pastes WITH its italics/bold (text/html) and as
// plain text where formatting isn't accepted (text/plain).
function scbCopyRich(html,btn,msg){
  const plain=(()=>{ const d=document.createElement('div'); d.innerHTML=html.replace(/<\/(p|h3|li)>/gi,'</$1>\n'); return d.textContent.replace(/\n{2,}/g,'\n').trim(); })();
  const done=()=>{ ctToast(msg||'Copied'); if(btn){ const o=btn.textContent; btn.classList.add('copied'); btn.textContent='Copied'; setTimeout(()=>{btn.classList.remove('copied');btn.textContent=o;},1200); } };
  try{
    if(navigator.clipboard && window.ClipboardItem && window.isSecureContext){
      navigator.clipboard.write([new ClipboardItem({'text/html':new Blob([html],{type:'text/html'}),'text/plain':new Blob([plain],{type:'text/plain'})})]).then(done,()=>ctCopyText(plain,btn,msg));
      return;
    }
  }catch(e){}
  ctCopyText(plain,btn,msg);
}

// ─── Round 65 — live SCB counts on the title page ───
// SCB counts characters of the HTML it stores, tags included (Evelyn
// Cross's method, 08-10). Green up to the limit, red over (Round 76: no amber "close").
// Turnaround has no limits.
const SCB_CAPS={
  'content.jacketBlurb':{cap:2500,label:'Full Description'},
  'content.salesHandle':{cap:120,label:'Sales Handle'},
  'content.sellingPoints':{cap:300,label:'Selling Points'},
  'content.sellingPointsUSA':{cap:300,label:'Selling Points'}, // Round 73 — SCB = USA
  'content.quotes':{cap:1000,label:'each Quote',each:1},
  'publicity.marketing':{cap:1200,label:'Marketing'},
  'publicity.marketingUSA':{cap:1200,label:'Marketing'},
  'content.targetAudience':{cap:120,label:'Target Audience'},
  'authorInfo.bio':{cap:600,label:'Author #1 Biography'},
  'authorInfo.hometown':{cap:120,label:'Author #1 Hometown'},
  'content.keywords':{cap:500,label:'Keywords'},
  'toc.tableOfContents':{cap:2500,label:'Table of Contents'},
  'toc.excerpt':{cap:2500,label:'Excerpt'}
};
const SCB_PLAIN_PATHS={'content.salesHandle':1,'content.targetAudience':1,'authorInfo.hometown':1,'content.keywords':1};
// HTML exactly as it goes into SCB's form: <i> <b> <p> <ul>/<ol> <li>.
// Headers become bold paragraphs, links become their text, a literal
// "[TRUNCATED]" marker is dropped, and a single paragraph goes in bare.
function scbHtml(v){
  let s=bphCleanHtml(plainToRichHtml(String(v||''))).html;
  s=s.replace(/<h3>([\s\S]*?)<\/h3>/g,'<p><b>$1</b></p>').replace(/<a [^>]*>([\s\S]*?)<\/a>/g,'$1').replace(/\s?\[TRUNCATED\]/g,'').replace(/<p>\s*<\/p>/g,'');
  const one=/^<p>((?:(?!<\/?p>)[\s\S])*)<\/p>$/.exec(s); if(one) s=one[1];
  // A bare "&" as typed in SCB's form (and as Evelyn counts it), not &amp;
  return s.replace(/&amp;/g,'&');
}
function scbListHtml(text){ const items=String(text||'').split('\n').map(x=>x.replace(/\s?\[TRUNCATED\]/g,'').trim()).filter(Boolean); return items.length?'<ul>'+items.map(x=>'<li>'+bphEscText(x)+'</li>').join('')+'</ul>':''; }
function scbTocText(v){ const d=document.createElement('div'); d.innerHTML=plainToRichHtml(String(v||'')).replace(/<\/(p|h3|li|div)>/gi,'</$1>\n'); return d.textContent.replace(/\u00a0/g,' ').replace(/[ \t]+\n/g,'\n').replace(/\n{2,}/g,'\n').trim(); }
// {n, cap, level, text}
function scbCount(path,value){
  const c=SCB_CAPS[path]; if(!c) return null;
  let n;
  if(c.each){ const items=String(value||'').split('\n').map(x=>x.trim()).filter(Boolean); n=items.length?Math.max(...items.map(x=>x.length)):0; }
  else if(path==='content.sellingPoints'||path==='content.sellingPointsUSA') n=scbListHtml(value).length;
  else if(path==='toc.tableOfContents') n=scbTocText(value).length;
  else if(SCB_PLAIN_PATHS[path]) n=String(value||'').replace(/\s?\[TRUNCATED\]/g,'').trim().length;
  else n=scbHtml(value).length;
  const level = n>c.cap?'red':'ok'; // Round 76 — no "close to the limit" (David 14-10)
  const fmt=x=>x.toLocaleString('en-GB');
  return {n,cap:c.cap,level,text:(c.each?'longest ':'')+fmt(n)+' / '+fmt(c.cap)+' SCB'+(n>c.cap?' · '+fmt(n-c.cap)+' over':'')};
}
function scbCountElId(titleId,path){ return 'scbc-'+titleId+'-'+path.replace(/\./g,'-'); }
function scbCountBadge(titleId,path,value){
  const r=scbCount(path,value); if(!r) return '';
  return `<span class="scb-count ${r.level}" id="${scbCountElId(titleId,path)}" title="SCB counts the characters of the HTML it stores, tags included. SCB cuts anything over the limit without warning.">${esc(r.text)}</span>`;
}
function updateScbCount(titleId,path,value){
  const el=document.getElementById(scbCountElId(titleId,path)); if(!el) return;
  const r=scbCount(path,value); if(!r) return;
  el.className='scb-count '+r.level; el.textContent=r.text;
}

// ─── Round 64 (2026-10-09, David-approved) — auto-clean + Tidy ───
// Every rich field (richTa) is cleaned automatically on paste and on save.
// KEPT: bold, italic, ONE header level (<h3>), paragraphs, bullet + numbered
// lists, web/email links, curly quotes, en/em dashes (the text itself).
// STRIPPED: fonts, colours, sizes, spans, classes, styles, Word/Docs junk,
// comments, images, &nbsp;, hidden marks — and mid-line breaks (a single
// <br> becomes a space; two or more in a row become a paragraph break),
// per David 09-10: "only para breaks required".
// The stored value is always the cleaned HTML (cleaned on every keystroke
// for the save, without touching what's on screen); the on-screen field is
// re-cleaned on paste and when you leave the field after editing.
// Merely clicking into an old, never-cleaned field changes nothing.
// Tidy (toolbar button) is separate and never automatic: house style for
// quotes/dashes/spaces, with a before/after preview and Apply/Cancel.
const BPH_ZW_RE=/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/g;
const BPH_CARET='\ue000'; // private-use char: marks the caret through a clean, then removed
const BPH_BLOCK=new Set(['P','DIV','BLOCKQUOTE','PRE','SECTION','ARTICLE','HEADER','FOOTER','ASIDE','ADDRESS','FIGURE','FIGCAPTION','TABLE','TBODY','THEAD','TFOOT','TR','TD','TH','DL','DT','DD','CENTER','MAIN','NAV','FORM','FIELDSET','HR','CAPTION']);
const BPH_SKIP=new Set(['STYLE','SCRIPT','HEAD','META','LINK','TITLE','XML','TEMPLATE','NOSCRIPT','IMG','SVG','IFRAME','OBJECT','EMBED','BUTTON','INPUT','SELECT','TEXTAREA','VIDEO','AUDIO','CANVAS','PICTURE','SOURCE','V:SHAPE','V:IMAGEDATA','W:SDT']);
function bphEscText(t){ return String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function bphTextOnly(h){ return String(h||'').replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&').replace(/\s+/g,' ').trim(); }
function bphSerialiseRuns(runs){
  const m=[];
  runs.forEach(r=>{ const last=m[m.length-1];
    if(!r.br && last && !last.br && last.b===r.b && last.i===r.i && (last.href||'')===(r.href||'')) last.text+=r.text; else m.push(Object.assign({},r)); });
  let s='';
  m.forEach(r=>{
    if(r.br){ s+='<br>'; return; }
    const t=bphEscText(r.text);
    if(!r.b && !r.i && !r.href){ s+=t; return; }
    const lead=(t.match(/^\s+/)||[''])[0], trail=(t.match(/\s+$/)||[''])[0], core=t.trim();
    if(!core){ s+=t; return; }
    let w=core; if(r.i) w='<i>'+w+'</i>'; if(r.b) w='<b>'+w+'</b>'; if(r.href) w='<a href="'+esc(r.href)+'">'+w+'</a>';
    s+=lead+w+trail;
  });
  // Round 66 — join same-format runs split only by a space, e.g.
  // "<b>a</b> <b><i>b</i></b>" → "<b>a <i>b</i></b>" (renders the same,
  // fewer tags for SCB's counter).
  let prev; do{ prev=s; s=s.replace(/<\/(b|i)>(\s*)<\1>/g,'$2'); }while(s!==prev);
  return s.replace(/ {2,}/g,' ');
}
function bphTrimInline(s){ return s.replace(/^(?:\s|<br>)+/,'').replace(/(?:\s|<br>)+$/,''); }
// Returns {html, stats}. html is always block-wrapped (<p>/<h3>/<ul>/<ol>).
function bphCleanHtml(src){
  const st={spans:0,styles:0,classes:0,fonts:0,linksOut:0,comments:0,dropped:0,nbsp:0,zw:0,brJoined:0,wordBullets:0,headings:0};
  src=String(src||'');
  if(!src.trim()) return {html:'',stats:st};
  st.nbsp=(src.match(/&nbsp;|&#160;|&#xa0;|\u00a0/gi)||[]).length;
  const doc=new DOMParser().parseFromString('<!doctype html><body>'+src+'</body>','text/html');
  const blocks=[]; let cur=[]; let curType='p'; let curList='ul'; const lists=[];
  const joinBr=s=>{ const n=(s.match(/<br>/g)||[]).length; st.brJoined+=n; return s.replace(/\s*<br>\s*/g,' '); };
  function flush(){
    if(!cur.length) return;
    const s=bphSerialiseRuns(cur); cur=[];
    if(curType==='li'){ const t=bphTrimInline(joinBr(bphTrimInline(s))).trim(); if(bphTextOnly(t)) blocks.push({t:'li',list:curList,h:t}); return; }
    if(curType==='h'){ const t=bphTrimInline(joinBr(bphTrimInline(s))).replace(/<\/?b>/g,'').trim(); if(bphTextOnly(t)) blocks.push({t:'h',h:t}); return; }
    s.split(/(?:\s*<br>\s*){2,}/).forEach(part=>{ const t=joinBr(bphTrimInline(part)).replace(/ {2,}/g,' ').trim(); if(bphTextOnly(t)) blocks.push({t:'p',h:t}); });
  }
  function walk(node,fmt,inLi){
    for(const ch of Array.from(node.childNodes)){
      if(ch.nodeType===8){ st.comments++; continue; }
      if(ch.nodeType===3){
        let t=ch.nodeValue; const z=t.match(BPH_ZW_RE); if(z) st.zw+=z.length;
        t=t.replace(BPH_ZW_RE,'').replace(/\u00a0/g,' ').replace(/[\t\n\r\f ]+/g,' ');
        if(t) cur.push({text:t,b:fmt.b,i:fmt.i,href:fmt.href}); continue;
      }
      if(ch.nodeType!==1) continue;
      const tag=ch.tagName.toUpperCase();
      if(BPH_SKIP.has(tag)){ st.dropped++; continue; }
      const style=(ch.getAttribute('style')||'').toLowerCase().replace(/\s+/g,'');
      if(/mso-list:ignore/.test(style)){ st.wordBullets++; continue; }
      if(style) st.styles++;
      if(ch.getAttribute('class')) st.classes++;
      const f={b:fmt.b,i:fmt.i,href:fmt.href};
      const fw=style.match(/(?:^|;)font-weight:(bold|bolder|normal|lighter|\d00)/), fs=style.match(/(?:^|;)font-style:(italic|oblique|normal)/);
      if(tag==='B'||tag==='STRONG'){ f.b=!(fw&&/normal|lighter|[1-4]00/.test(fw[1])); }
      else if(tag==='I'||tag==='EM'||tag==='CITE'||tag==='DFN'||tag==='VAR'){ f.i=!(fs&&fs[1]==='normal'); }
      else { if(fw) f.b=/bold|bolder|[5-9]00/.test(fw[1]); if(fs) f.i=fs[1]!=='normal'; }
      if(tag==='SPAN') st.spans++; if(tag==='FONT') st.fonts++;
      if(tag==='A'){ const h=(ch.getAttribute('href')||'').trim(); if(/^(https?:|mailto:)/i.test(h)) f.href=h; else if(h) st.linksOut++; }
      if(tag==='BR'){ cur.push({br:true}); continue; }
      if(/^H[1-6]$/.test(tag)){
        if(inLi){ walk(ch,f,true); continue; }
        flush(); st.headings++; const p=curType; curType='h'; walk(ch,f,false); flush(); curType=p; continue;
      }
      if(tag==='UL'||tag==='OL'){ if(!inLi) flush(); lists.push(tag==='OL'?'ol':'ul'); walk(ch,f,inLi); lists.pop(); continue; }
      if(tag==='LI'){ flush(); const p=curType, pl=curList; curType='li'; curList=lists[lists.length-1]||'ul'; walk(ch,f,true); flush(); curType=p; curList=pl; continue; }
      const wordLi = tag==='P' && (/^msolistparagraph/i.test(ch.getAttribute('class')||'') || /mso-list:l\d/.test(style));
      if(wordLi){ flush(); curType='li'; curList='ul'; walk(ch,f,true); flush(); curType='p'; continue; }
      if(BPH_BLOCK.has(tag)){
        if(inLi){ cur.push({text:' ',b:false,i:false}); walk(ch,f,true); continue; }
        flush(); walk(ch,f,false); flush(); continue;
      }
      walk(ch,f,inLi);
    }
  }
  walk(doc.body,{b:false,i:false,href:''},false); flush();
  let out='', open='';
  blocks.forEach(bk=>{
    if(bk.t==='li'){ if(open!==bk.list){ if(open) out+='</'+open+'>'; out+='<'+bk.list+'>'; open=bk.list; } out+='<li>'+bk.h+'</li>'; }
    else { if(open){ out+='</'+open+'>'; open=''; } out+= bk.t==='h' ? '<h3>'+bk.h+'</h3>' : '<p>'+bk.h+'</p>'; }
  });
  if(open) out+='</'+open+'>';
  return {html:out,stats:st};
}
// Plain-text paste (no HTML on the clipboard). Blank lines = paragraph
// breaks. If the text HAS blank lines, single line breaks inside a paragraph
// are mid-line wraps (e.g. a hard-wrapped email) and become spaces. If it has
// NO blank lines at all, each line is treated as its own paragraph (one-per-
// line sources: a list of socials, an old BPH field). Lines that all start
// with •/-/* become a bullet list; 1. / 1) a numbered list.
function bphPlainToHtml(text){
  text=String(text||'').replace(/\r\n?/g,'\n').replace(BPH_ZW_RE,'').replace(/\u00a0/g,' ');
  const e=s=>bphEscText(s).replace(/[ \t]+/g,' ').trim();
  const hasBlank=/\n[ \t]*\n/.test(text);
  const paras=text.split(/\n[ \t]*\n/).map(p=>p.split('\n').filter(l=>l.trim()));
  let out=''; const bul=/^\s*[•·▪◦‣\-\*–]\s+/, num=/^\s*\d+[.)]\s+/;
  paras.forEach(lines=>{ if(!lines.length) return;
    if(lines.length>1 && lines.every(l=>bul.test(l))) out+='<ul>'+lines.map(l=>'<li>'+e(l.replace(bul,''))+'</li>').join('')+'</ul>';
    else if(lines.length>1 && lines.every(l=>num.test(l))) out+='<ol>'+lines.map(l=>'<li>'+e(l.replace(num,''))+'</li>').join('')+'</ol>';
    else if(hasBlank) out+='<p>'+lines.map(e).join(' ')+'</p>';
    else out+=lines.map(l=>'<p>'+e(l)+'</p>').join('');
  });
  return out;
}
function bphStatsLine(st){
  const p=[]; const add=(n,l)=>{ if(n) p.push(n+' '+l); };
  add(st.spans,'span'+(st.spans>1?'s':'')); add(st.styles,'style'+(st.styles>1?'s':'')); add(st.classes,'class'+(st.classes>1?'es':'')); add(st.fonts,'font tag'+(st.fonts>1?'s':'')); add(st.comments,'Word comment'+(st.comments>1?'s':'')); add(st.dropped,'other tag'+(st.dropped>1?'s':'')); add(st.nbsp,'non-breaking space'+(st.nbsp>1?'s':'')); add(st.zw,'hidden mark'+(st.zw>1?'s':'')); add(st.linksOut,'non-web link'+(st.linksOut>1?'s':''));
  const c=[]; if(st.brJoined) c.push(st.brJoined+' line break'+(st.brJoined>1?'s':'')+' joined'); if(st.wordBullets) c.push('Word bullets → list'); if(st.headings) c.push(st.headings+' heading'+(st.headings>1?'s':'')+' → H');
  return (p.length?'stripped '+p.join(', '):'nothing to strip')+(c.length?'; '+c.join(', '):'');
}
const bphNorm=s=>String(s||'').replace(/\s+/g,' ').trim();
// Re-clean a field on screen, keeping the caret where it was.
function richTaNormalise(el){
  const sel=window.getSelection(); let marked=false;
  if(sel && sel.rangeCount && el.contains(sel.anchorNode)){
    const r=sel.getRangeAt(0).cloneRange(); r.collapse(false);
    r.insertNode(document.createTextNode(BPH_CARET)); marked=true;
  }
  const res=bphCleanHtml(el.innerHTML);
  el.innerHTML=res.html;
  if(marked){
    const tw=document.createTreeWalker(el,NodeFilter.SHOW_TEXT); let n;
    while((n=tw.nextNode())){ const i=n.nodeValue.indexOf(BPH_CARET); if(i<0) continue;
      n.nodeValue=n.nodeValue.replace(BPH_CARET,'');
      const r=document.createRange(); r.setStart(n,i); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); break; }
    el.innerHTML.indexOf(BPH_CARET)>=0 && (el.innerHTML=el.innerHTML.split(BPH_CARET).join(''));
  }
  return res;
}
function richTaStoredValue(el){ return bphCleanHtml(el.innerHTML.split(BPH_CARET).join('')).html; }
function richTaStatus(editId,msg){
  const s=document.getElementById('rts-'+editId); if(!s) return;
  s.textContent=msg; s.classList.add('show'); clearTimeout(s._t); s._t=setTimeout(()=>s.classList.remove('show'),6000);
}
function richTaOnInput(el,titleId,path){
  emDashAutocorrect(el);
  el.dataset.dirty='1';
  fc(titleId,path,richTaStoredValue(el));
  el.dataset.empty = el.innerText.trim()?'0':'1';
}
function richTaPaste(e,el,titleId,path){
  const cd=e.clipboardData; if(!cd) return;
  e.preventDefault();
  const h=cd.getData('text/html'), t=cd.getData('text/plain');
  const r = h ? bphCleanHtml(h) : {html:bphPlainToHtml(t),stats:null};
  if(!r.html){ richTaStatus(el.id,'Nothing to paste after cleaning.'); return; }
  const wasEmpty=!bphTextOnly(el.innerHTML);
  if(!h && !/[\r\n]/.test(t)){ // one line of plain text: insert as typed, spaces and all
    document.execCommand('insertText',false,t.replace(BPH_ZW_RE,'').replace(/\u00a0/g,' '));
  } else {
    const one=/^<p>((?:(?!<\/?p>)[\s\S])*)<\/p>$/.exec(r.html); // a single paragraph pastes inline, mid-sentence
    if(!document.execCommand('insertHTML',false, one?one[1]:r.html)) el.innerHTML+=r.html;
  }
  richTaNormalise(el);
  el.dataset.dirty='1';
  fc(titleId,path,richTaStoredValue(el));
  el.dataset.empty = el.innerText.trim()?'0':'1';
  richTaStatus(el.id,'✓ Pasted and auto-cleaned: '+(r.stats?bphStatsLine(r.stats):'plain text')+'.');
  if(wasEmpty) origCaptureIfFirst(titleId,path,richTaStoredValue(el)); // Round 65
}
function richTaBlur(el,titleId,path){
  el.dataset.empty=el.innerText.trim()?'0':'1';
  if(el.dataset.dirty!=='1') return; // just clicked in and out: leave old data exactly as it is
  el.dataset.dirty='0';
  const before=el.innerHTML, res=bphCleanHtml(before);
  if(bphNorm(res.html)!==bphNorm(before)) el.innerHTML=res.html;
  fc(titleId,path,res.html);
}
function richCmd(editId,c){
  const el=document.getElementById(editId); if(!el) return; el.focus();
  if(c==='h'){ const b=String(document.queryCommandValue('formatBlock')||''); document.execCommand('formatBlock',false,/h\d/i.test(b)?'p':'h3'); }
  else if(c==='link'){
    const u=prompt('Link address (https://… or mailto:…)','https://');
    if(u && /^(https?:\/\/\S+|mailto:\S+)$/i.test(u.trim())) document.execCommand('createLink',false,u.trim());
    else if(u && u!=='https://') ctToast('Only web (https://) and email (mailto:) links are kept.');
  }
  else document.execCommand(c,false,null);
}

// ── Tidy (house style) ──
// Closed em dash (word—word), per David 09-10. Ranges 7-9 → 7–9 (en dash).
const TIDY_RULES=[['dq','“ ” quotes'],['sq','‘ ’ apostrophes/quotes'],['dash','hyphen → em dash'],['range','7-9 → 7–9'],['ell','… ellipsis'],['sp','double space'],['spp','space before punctuation']];
const tidyZero=()=>Object.fromEntries(TIDY_RULES.map(r=>[r[0],0]));
function tidyText(s,prev,c,next){
  s=s.replace(/\.{3}/g,()=>{c.ell++;return '…';});
  s=s.replace(/ ?-{2,3} ?/g,()=>{c.dash++;return '—';});
  s=s.replace(/(\S) - (?=\S)/g,(m,a)=>{c.dash++;return a+'—';});
  // a spaced hyphen split across formatting, e.g. 'said - <b>then</b>'
  if(next && /\S/.test(next)) s=s.replace(/(\S) [-–] $/,(m,a)=>{c.dash++;return a+'—';});
  if(prev && /\S/.test(prev)) s=s.replace(/^ [-–] (?=\S)/,()=>{c.dash++;return '—';});
  s=s.replace(/(\D) – (?=\D)/g,(m,a)=>{c.dash++;return a+'—';}); // spaced en dash used as a dash → closed em (ranges like 7–9 untouched)
  s=s.replace(/(^|[^\d\-–\/.])(\d{1,4})-(\d{1,4})(?![\d\-\/.])/g,(m,a,x,y)=>{c.range++;return a+x+'–'+y;});
  let o='';
  for(let i=0;i<s.length;i++){
    const ch=s[i], p=i?s[i-1]:prev, nx=s[i+1]||'';
    if(ch==='"'){ c.dq++; o+=(!p||/[\s(\[{—–\/-]/.test(p))?'“':'”'; }
    else if(ch==="'"){ c.sq++;
      const elision=/^'(em|tis|twas|cause|til|round|n'|n )/i.test(s.slice(i,i+6));
      o+=((!p||/[\s(\[{—–“]/.test(p)) && /[A-Za-z]/.test(nx) && !elision)?'‘':'’'; }
    else o+=ch;
  }
  s=o;
  s=s.replace(/ {2,}/g,()=>{c.sp++;return ' ';});
  s=s.replace(/(\S) +([,.;:!?])(?=\s|$)/g,(m,a,b)=>{c.spp++;return a+b;});
  return s;
}
function tidyTok(s){ return s.match(/\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu)||[]; }
function tidyDiff(a,b){
  const n=a.length,m=b.length; if(n*m>600000) return null;
  const dp=[]; for(let i=0;i<=n;i++) dp.push(new Uint16Array(m+1));
  for(let i=n-1;i>=0;i--) for(let j=m-1;j>=0;j--) dp[i][j]=a[i]===b[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1]);
  const A=[],B=[]; let i=0,j=0;
  while(i<n&&j<m){ if(a[i]===b[j]){A.push([a[i],0]);B.push([b[j],0]);i++;j++;} else if(dp[i+1][j]>=dp[i][j+1]){A.push([a[i],1]);i++;} else {B.push([b[j],1]);j++;} }
  while(i<n) A.push([a[i++],1]); while(j<m) B.push([b[j++],1]);
  return {A,B};
}
function tidyMarked(list,cls){
  const f=document.createDocumentFragment(); let buf='', on=false;
  const put=()=>{ if(!buf) return; if(on){ const mk=document.createElement('mark'); mk.className=cls; mk.textContent=buf; f.appendChild(mk);} else f.appendChild(document.createTextNode(buf)); buf=''; };
  list.forEach(([t,ch])=>{ if(!!ch!==on){ put(); on=!!ch; } buf+=t; }); put(); return f;
}
function tidyBlockOf(n){ let e=n.parentNode; while(e && !/^(P|LI|H3|DIV)$/.test(e.tagName)) e=e.parentNode; return e; }
function tidyTextPass(root,c,side){
  const tw=document.createTreeWalker(root,NodeFilter.SHOW_TEXT); const nodes=[]; while(tw.nextNode()) nodes.push(tw.currentNode);
  let lastBlock=null, prev='';
  const blocks=nodes.map(tidyBlockOf);
  nodes.forEach((nd,ix)=>{
    const bl=blocks[ix]; if(bl!==lastBlock){ prev=''; lastBlock=bl; }
    const next=(ix+1<nodes.length && blocks[ix+1]===bl) ? nodes[ix+1].nodeValue.charAt(0) : '';
    const before=nd.nodeValue, after=tidyText(before,prev,c,next);
    prev=after.slice(-1)||prev;
    if(!side){ nd.nodeValue=after; return; }
    if(before===after) return;
    const d=tidyDiff(tidyTok(before),tidyTok(after)); if(!d) return;
    nd.parentNode.replaceChild(tidyMarked(side==='before'?d.A:d.B, side==='before'?'d':'a'), nd);
  });
}
// Rich HTML → {html, beforeView, afterView, counts, total}
function tidyHtml(html){
  const c=tidyZero(), dummy=tidyZero();
  const base=bphCleanHtml(html).html;
  const mk=()=>{ const d=document.createElement('div'); d.innerHTML=base; return d; };
  const A=mk(), Bv=mk(), Av=mk();
  tidyTextPass(A,c,false); tidyTextPass(Bv,dummy,'before'); tidyTextPass(Av,dummy,'after');
  const out=bphCleanHtml(A.innerHTML).html;
  return {html:out,beforeView:Bv.innerHTML,afterView:Av.innerHTML,counts:c,total:Object.values(c).reduce((a,b)=>a+b,0)};
}
// Plain textarea (one item per line) → same shape; newlines kept as they are.
function tidyPlain(text){
  const c=tidyZero(), dummy=tidyZero();
  const lines=String(text||'').split('\n');
  const outLines=lines.map(l=>tidyText(l,'',c));
  const view=(side)=>lines.map((l,i)=>{ const d=document.createElement('div'); d.className='tidy-line';
      if(l===outLines[i]){ d.textContent=l||'\u00a0'; return d.outerHTML; }
      const df=tidyDiff(tidyTok(l),tidyTok(outLines[i])); if(!df){ d.textContent=side==='before'?l:outLines[i]; return d.outerHTML; }
      d.appendChild(tidyMarked(side==='before'?df.A:df.B, side==='before'?'d':'a')); return d.outerHTML; }).join('');
  return {text:outLines.join('\n'),beforeView:view('before'),afterView:view('after'),counts:c,total:Object.values(c).reduce((a,b)=>a+b,0)};
}
const tidyUndo={}; // editId -> {prev, titleId, path, kind}
function openTidy(editId,titleId,path,kind){
  const box=document.getElementById('tp-'+editId); if(!box) return;
  if(box.innerHTML){ box.innerHTML=''; return; } // second click closes
  const el=document.getElementById(editId); if(!el) return;
  const r = kind==='plain' ? tidyPlain(el.value) : tidyHtml(el.innerHTML);
  if(!r.total){ ctToast('Already in house style: nothing for Tidy to change.'); return; }
  const chips=TIDY_RULES.filter(x=>r.counts[x[0]]).map(x=>`<span class="tidy-chip">${r.counts[x[0]]} × ${esc(x[1])}</span>`).join('');
  box.innerHTML=`<div class="tidy-panel" role="region" aria-label="Tidy preview">
    <div class="tidy-h"><b>Tidy: ${r.total} change${r.total>1?'s':''}</b><div class="tidy-chips">${chips}</div></div>
    <div class="tidy-ba"><div><div class="tidy-pane-h">Before</div><div class="tidy-rendered">${r.beforeView}</div></div><div><div class="tidy-pane-h">After</div><div class="tidy-rendered">${r.afterView}</div></div></div>
    <div class="tidy-actions"><button type="button" class="btn btn-primary btn-sm" onclick="applyTidy('${editId}','${titleId}','${path}','${kind}')">Apply</button><button type="button" class="btn btn-sm" onclick="document.getElementById('tp-${editId}').innerHTML=''">Cancel</button><span class="tidy-key"><mark class="d">red</mark> goes, <mark class="a">green</mark> comes in. Nothing changes until you press Apply.</span></div>
  </div>`;
  tidyShow(box);
}
// Round 79 (2026-10-16) — the preview used to open BELOW a rich field's text, so on a long field
// (BBT Marketing Notes UK/USA: ~900px) it opened off-screen and Tidy looked dead. The rich slot now
// sits right under the toolbar, and the page scrolls the preview into view if it is still off-screen.
function tidyShow(box){ try{ const r=box.getBoundingClientRect(); if(r.top<70 || r.top>innerHeight-160) window.scrollBy({top:r.top-160,behavior:'smooth'}); }catch(e){} }
function applyTidy(editId,titleId,path,kind){
  const el=document.getElementById(editId); if(!el) return;
  if(kind==='plain'){
    const r=tidyPlain(el.value); tidyUndo[editId]={prev:el.value,titleId,path,kind};
    el.value=r.text; fc(titleId,path,r.text); if(typeof autoGrow==='function') autoGrow(el);
    richTaStatus(editId,'✓ Tidied: '+r.total+' change'+(r.total>1?'s':'')+'.');
  } else {
    const r=tidyHtml(el.innerHTML); tidyUndo[editId]={prev:el.innerHTML,titleId,path,kind};
    el.innerHTML=r.html; fc(titleId,path,r.html); el.dataset.empty=el.innerText.trim()?'0':'1';
    richTaStatus(editId,'✓ Tidied: '+r.total+' change'+(r.total>1?'s':'')+'.');
  }
  document.getElementById('tp-'+editId).innerHTML='';
  const s=document.getElementById('rts-'+editId);
  if(s){ const u=document.createElement('button'); u.type='button'; u.className='rt-undo'; u.textContent='Undo'; u.onclick=()=>undoTidy(editId); s.appendChild(document.createTextNode(' ')); s.appendChild(u); clearTimeout(s._t); s._t=setTimeout(()=>s.classList.remove('show'),15000); }
}
function undoTidy(editId){
  const u=tidyUndo[editId]; const el=document.getElementById(editId); if(!u||!el) return;
  if(u.kind==='plain'){ el.value=u.prev; if(typeof autoGrow==='function') autoGrow(el); fc(u.titleId,u.path,u.prev); }
  else { el.innerHTML=u.prev; fc(u.titleId,u.path,bphCleanHtml(u.prev).html); el.dataset.empty=el.innerText.trim()?'0':'1'; }
  delete tidyUndo[editId]; richTaStatus(editId,'Tidy undone.');
}
// Tidy button + preview slot for a plain textarea (Sales Handle, Selling
// Points, Quotes, Target Audience). Line breaks there are kept: one item per line.
// Round 73 — Turnaround has no limit: a plain word count under Selling Points UK.
function spWordsText(v){ const items=String(v||'').split('\n').map(x=>x.trim()).filter(Boolean); const w=items.join(' ').split(/\s+/).filter(Boolean).length; return items.length?`${items.length} point${items.length>1?'s':''} · ${w.toLocaleString('en-GB')} words (Turnaround has no limit)`:''; }
function spWordsUpdate(id){ const t=getTitle(id), el=document.getElementById('spw-'+id); if(t&&el) el.textContent=spWordsText(t.content.sellingPointsUK); }
// Round 76 (2026-10-15, David-approved) — "[TRUNCATED]" highlighted on the title page.
// Rich fields: Chrome's CSS Custom Highlight API paints the marker on screen without adding
// any markup, so the stored text and auto-clean are untouched. Plain text boxes can't be
// painted inside, so they get a yellow "[TRUNCATED] in this field" chip instead.
let truncMarkQueued=false;
function truncMarkSoon(){ if(truncMarkQueued) return; truncMarkQueued=true; requestAnimationFrame(()=>{ truncMarkQueued=false; truncMark(); }); }
function truncMark(){
  try{
    if(window.CSS && CSS.highlights && window.Highlight){
      const ranges=[];
      document.querySelectorAll('.richtext[contenteditable]').forEach(ed=>{ const w=document.createTreeWalker(ed,NodeFilter.SHOW_TEXT); let n;
        while((n=w.nextNode())){ const re=/\[TRUNCATED\]/g; let m; while((m=re.exec(n.data))){ const r=new Range(); r.setStart(n,m.index); r.setEnd(n,m.index+m[0].length); ranges.push(r); } } });
      if(ranges.length) CSS.highlights.set('bph-trunc',new Highlight(...ranges)); else CSS.highlights.delete('bph-trunc');
    }
    document.querySelectorAll('.trunc-chip[data-for]').forEach(c=>{ const ta=document.getElementById(c.dataset.for); c.hidden=!(ta && /\[TRUNCATED\]/.test(ta.value||'')); });
  }catch(e){ console.warn('truncMark',e); }
}
(function(){ try{
  const start=()=>{ const m=document.getElementById('main'); if(m) new MutationObserver(truncMarkSoon).observe(m,{childList:true,subtree:true,characterData:true}); document.addEventListener('input',truncMarkSoon,true); truncMarkSoon(); };
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',start); else start();
}catch(e){} })();
function tidyBar(editId,titleId,path){
  setTimeout(()=>{ const ta=document.getElementById(editId); if(ta){ ta.dataset.origPath=path; ta.dataset.origTitle=titleId; } },0);
  return `<div class="tidy-plain-bar"><button type="button" class="rt-btn rt-tidy" title="House style: curly quotes, dashes, spaces. Shows a before/after first." onclick="openTidy('${editId}','${titleId}','${path}','plain')">Tidy</button><span class="rt-status" id="rts-${editId}" role="status"></span><span class="trunc-chip" data-for="${editId}" hidden>[TRUNCATED] in this field</span><span class="rt-under-r">${ORIG_BLOB[path]?origBlock(titleId,path):''}${scbCountBadge(titleId,path,origCurrentValue(titleId,path))}</span></div><div id="tp-${editId}"></div>`;
}
function richTa(titleId,fieldKey,path,val,ph){
  const editId=`f-${titleId}-${fieldKey}`;
  const isEmpty = !val || !val.replace(/<[^>]+>/g,'').trim();
  const displayHtml = plainToRichHtml(val);
  const B=(c,label,title)=>`<button type="button" class="rt-btn" title="${title}" onmousedown="event.preventDefault()" onclick="richCmd('${editId}','${c}')">${label}</button>`;
  return `<div class="richtext-wrap">
    <div class="richtext-toolbar">
      ${B('bold','<b>B</b>','Bold')}${B('italic','<i>I</i>','Italic')}${B('h','H','Header (one level). Click again to make it a paragraph')}
      <button type="button" class="rt-btn" title="Paragraph" onmousedown="event.preventDefault()" onclick="document.getElementById('${editId}').focus();document.execCommand('formatBlock',false,'p')">¶</button>
      ${B('insertUnorderedList','• List','Bullet list')}${B('insertOrderedList','1. List','Numbered list')}${B('link','Link','Link (web or email address)')}
      <span class="rt-sep"></span>
      <button type="button" class="rt-btn rt-tidy" title="House style: curly quotes, closed em dashes, spaces. Shows a before/after first." onclick="openTidy('${editId}','${titleId}','${path}','rich')">Tidy</button>
      <span class="rt-status" id="rts-${editId}" role="status"></span>
    </div>
    <div id="tp-${editId}"></div>
    <div id="${editId}" class="richtext" contenteditable="true" data-placeholder="${esc(ph)}" data-empty="${isEmpty?'1':'0'}" data-dirty="0"
      oninput="richTaOnInput(this,'${titleId}','${path}')"
      onpaste="richTaPaste(event,this,'${titleId}','${path}')"
      onfocus="this.dataset.wasEmpty=this.dataset.empty;try{document.execCommand('defaultParagraphSeparator',false,'p')}catch(e){}" onblur="richTaBlur(this,'${titleId}','${path}')"
      >${displayHtml}</div>
    <div class="rt-under">${ORIG_BLOB[path]?origBlock(titleId,path):''}${scbCountBadge(titleId,path,val)}</div>
  </div>`;
}

// Round 67 — gentle check on the split price fields: one price, right currency.
function priceWarn(v,which){
  v=String(v||'').trim(); if(!v || /^\[NEEDS REVIEW\]/.test(v)) return '';
  const hasGBP=/£/.test(v), hasUSD=/\$/.test(v), prices=(v.match(/\d+(?:\.\d{1,2})?/g)||[]).length;
  if(prices>1) return '&#9888; Holds more than one price. Keep one price here.';
  if(which==='uk' && hasUSD) return '&#9888; Looks like a US price ($). The US price has its own field.';
  if(which==='us' && hasGBP) return '&#9888; Looks like a UK price (£). The UK price has its own field.';
  return '';
}
function priceWarnUpdate(id){
  const t=getTitle(id); if(!t) return;
  [['pbkGBP','uk'],['pbkUSD','us']].forEach(([k,w])=>{ const el=document.getElementById('pw-'+id+'-'+k); if(el) el.innerHTML=priceWarn(t.price[k],w); });
}
function renderCommercial(t){const id=t.id;const c=t.commercial;const p=t.price;
  // Item 18 design decision (see build report for full reasoning): Backup
  // ISBN fields removed entirely from the UI (data preserved untouched on
  // the Sheet, see _backupIsbnPbkRaw/_backupIsbnEbkRaw in rowToTitle/
  // titleToRow). In their place, the three LIVE ISBN fields are locked
  // read-only by default — each has its own explicit "Unlock to edit"
  // toggle that requires a confirm() before it opens the field up, so an
  // accidental overwrite needs a deliberate two-step action instead of one
  // stray keystroke. Locks reset to locked every time the detail view is
  // re-rendered (session-only state, by design — see isbnLockRow()).
  const isbnField=(field,label)=>{
    const locked = isbnLockRow(id,field);
    const val = c[field];
    // Round 7, item 3a — the pool-picker (openPool()/pickISBN() above)
    // already keeps its own list to unassigned-only ISBNs, but these three
    // free-text fields write straight to the title via fc() with zero
    // validation against data.isbns, completely bypassing that protection.
    // findIsbnConflict() checks whether the typed value already matches an
    // ISBN assigned to a *different* title; conflicts show inline instantly
    // (onIsbnFieldInput) and are confirm()-gated on blur (onIsbnFieldBlur)
    // so a duplicate needs a deliberate "yes, really" rather than a stray
    // keystroke — same "warn, don't silently allow" posture as the
    // OneDrive/local-path cover-URL detection above.
    const conflict = findIsbnConflict(id, val);
    return frow(label, `<div class="isbn-row">
      <input type="text" id="f-${id}-${field}" value="${esc(val)}" ${locked?'readonly':''} oninput="onIsbnFieldInput('${id}','${field}',this.value)" onblur="onIsbnFieldBlur('${id}','${field}',this)">
      <button class="lock-btn ${locked?'locked':'unlocked'}" title="${locked?'Locked — click to unlock and edit':'Unlocked — click to lock again'}" onclick="toggleIsbnLock('${id}','${field}')">${locked?'&#128274;':'&#128275;'}</button>
      <button class="btn btn-sm" onclick="openPool('${id}','commercial.${field}','${esc(label)}')">Assign</button>
    </div>
    <div class="isbn-dup-warn" id="isbn-dup-warn-${id}-${field}">${conflict?'<span class="cover-url-warn">&#9888; Already assigned to “'+esc(conflict.assignedToTitleName||conflict.assignedToTitleId)+'” — check this isn\'t a duplicate.</span>':''}</div>`);
  };
  return `<div class="field-tint"><div class="field-grid-3">
    ${isbnField('isbnPbk','ISBN (PBK)')}
    ${isbnField('isbnHbk','ISBN (HBK)')}
    ${isbnField('isbnEbk','ISBN (EBK)')}
    ${/* Round 11, item 4a (2026-08-11) — simplified from 4 currency-specific
        fields to 1 field per format, reordered PBK/EBK/HBK per David's ask.
        "Cover Price PBK ($)" (price.pbkUSD) is removed from the UI entirely
        — but NOT from the data model/Sheet: 9 of 26 live titles carry real
        $-price data in that exact key (checked live against the actual
        Sheet before touching this, not assumed empty), so it's preserved
        untouched in price_json (see defTitle()/rowToTitle's price object) —
        same non-destructive precedent as the Backup ISBN fields' removal
        (item 18, an earlier round). Flagged to David in the build report:
        that USD PBK figure is now archived/inaccessible in the UI, not
        merged anywhere — his call whether it needs to resurface. */''}
    ${/* Round 67 (2026-10-09, David-approved) — paperback price split into
        separate UK and US fields. US uses the existing price.pbkUSD key
        (kept in the data since Round 11, hidden until now). Combined
        "£ / $" values were split in the Sheet; anything that didn't parse
        cleanly was left as it was and is flagged here. */''}
    ${frow('<span class="flag-uk">UK</span>Cover Price PBK (UK £)',inp(`f-${id}-pbkGBP`,p.pbkGBP,'e.g. £14.99','fc(\''+id+'\',\'price.pbkGBP\',this.value);priceWarnUpdate(\''+id+'\')')+`<div class="price-warn" id="pw-${id}-pbkGBP">${priceWarn(p.pbkGBP,'uk')}</div>`)}
    ${frow('<span class="flag-usa">USA</span>Cover Price PBK (US $)',inp(`f-${id}-pbkUSD`,p.pbkUSD,'e.g. $19.95','fc(\''+id+'\',\'price.pbkUSD\',this.value);priceWarnUpdate(\''+id+'\')')+`<div class="price-warn" id="pw-${id}-pbkUSD">${priceWarn(p.pbkUSD,'us')}</div>`,'usa')}
    ${frow('Cover Price EBK',inp(`f-${id}-ebkUSD`,p.ebkUSD,'','fc(\''+id+'\',\'price.ebkUSD\',this.value)'))}
    ${frow('Cover Price HBK',inp(`f-${id}-hbkGBP`,p.hbkGBP,'','fc(\''+id+'\',\'price.hbkGBP\',this.value)'))}
    ${frow('Trim Size',inp(`f-${id}-trimSize`,c.trimSize,'e.g. 198x129mm','fc(\''+id+'\',\'commercial.trimSize\',this.value)'))}
    ${frow('Pages',pagesBoxHtml(t))}
    ${/* Round 11, item 4c — free-text reference field, purely for David's
        own notes (e.g. "front matter i-iv; body of book 1-172"), sat next
        to Pages. Stored as productionNotes_json.pagesBreakdown, same
        no-new-Sheet-column pattern as illustrationsText just below. */''}
    ${frow('Pages Breakdown',inp(`f-${id}-pagesBreakdown`,c.pagesBreakdown,'e.g. front matter i-iv; body of book 1-172','fc(\''+id+'\',\'commercial.pagesBreakdown\',this.value)'))}
    ${frow('<span class="flag-uk">UK</span>Category UK',inp(`f-${id}-categoryUK`,c.categoryUK,'','fc(\''+id+'\',\'commercial.categoryUK\',this.value)'))}
    ${frow('<span class="flag-usa">USA</span>Category USA',inp(`f-${id}-categoryUSA`,c.categoryUSA,'','fc(\''+id+'\',\'commercial.categoryUSA\',this.value)'),'usa')}
    ${frow('Nielsen Notified',`<label class="field-row"><input type="checkbox" ${c.nielsenNotified?'checked':''} onchange="fc('${id}','commercial.nielsenNotified',this.checked)"> Notified</label>`)}
    ${frow('Illustrations',`<div class="tbc-wrap${c.illustrationsTbc?' tbc-on':''}" id="tbcw-${id}-illustrations">`+inp(`f-${id}-illustrationsText`,c.illustrationsText,'e.g. black and white images: 10, colour images: 20, posters and photographs','fc(\''+id+'\',\'commercial.illustrationsText\',this.value);tbcNoteRefresh(\''+id+'\')')+tbcTickHtml(t,'illustrations')+`</div><div class="tbc-note" id="tbcn-${id}-illustrations">${tbcNoteText(t,'illustrations')}</div>`,'full')}
    ${/* Round 93 — Illos number, Interior, Human Authored (print check). Pages + Trim Size above are the check's page count + trim. */''}
    ${typeof pckCommercialHtml==='function'?pckCommercialHtml(t):''}
  </div></div>`;}

// ─── Round 81 (2026-10-16, David-approved hotfix) — Pages guard ───
// 51 of 84 titles hold TEXT in Pages (mostly back-catalogue notes such as
// "[NEEDS REVIEW] i-vi + 1-390 (Total = 396)"). The number-only box showed
// them blank, and typing replaced the text with no warning. Now: the stored
// text is shown under the box; typing a number asks first; "Replace" keeps
// the old text as the field's original (productionNotes_json._orig), shown
// under the box with Copy. Nothing is migrated: the text stays until David
// replaces it himself.
function pagesIsNum(v){ return /^\s*\d+\s*$/.test(String(v==null?'':v)); }
function pagesStoredText(t){ const v=String((t&&t.commercial&&t.commercial.pages)||''); return (v.trim()&&!pagesIsNum(v))?v:''; }
function pagesBoxHtml(t){ const id=t.id, c=t.commercial, txt=pagesStoredText(t);
  return `<div class="tbc-wrap${c.pagesTbc?' tbc-on':''}" id="tbcw-${id}-pages"><input type="number" id="f-${id}-pages" value="${txt?'':esc(c.pages)}" min="0" oninput="pagesInput('${id}',this)"${txt?` aria-describedby="pages-note-${id}"`:''}>${tbcTickHtml(t,'pages')}</div>`
    +`<div class="tbc-note" id="tbcn-${id}-pages">${tbcNoteText(t,'pages')}</div><div id="pages-guard-${id}"></div><div class="pages-note-wrap" id="pages-note-${id}">${pagesNoteInner(t)}</div>`; }
function pagesNoteInner(t){
  const txt=pagesStoredText(t), o=t.originals&&t.originals['commercial.pages']; let h='';
  if(txt) h+=`<div class="pages-note"><b>The Sheet has text here:</b> <span class="pages-raw">${esc(txt)}</span><div class="pages-note-sub">This box takes numbers only, so it looks empty. Typing a number asks first, and the text is kept as the original.</div></div>`;
  if(o&&o.v) h+=`<details class="orig-d pages-orig"><summary>Old Pages text (${esc(origDate(o.d))})</summary><div class="orig-body">${esc(o.v)}</div><div class="orig-actions"><button type="button" class="btn btn-sm btn-copy" onclick="pagesOrigCopy('${t.id}',this)">Copy</button></div></details>`;
  return h; }
// ─── Round 82 (2026-10-16, David-approved option A) — TBC ticks on Pages + Illustrations ───
// The number/text stays as typed; the tick marks it as an estimate. Distributor
// page: a "to check" line (never "to fix"). Kit / exports: "c. 320 pp (TBC)".
// "c." only when the value starts with a number. Nothing migrated: David's own
// typed "TBC" words stay where he put them.
function tbcTickHtml(t,k){ const id=t.id, on=!!t.commercial[k+'Tbc'];
  return `<label class="tbc-tick" title="Estimate: tick until the real figure is in"><input type="checkbox" id="f-${id}-${k}Tbc" ${on?'checked':''} onchange="tbcSet('${id}','${k}',this.checked)"> TBC</label>`; }
function tbcNoteText(t,k){ if(!t.commercial[k+'Tbc']) return '';
  const out=k==='pages'?pagesOut(t,'pp'):illusOut(t);
  return out?`Estimate. Prints as “${esc(out)}”.`:'Estimate (TBC). Fill in your best guess.'; }
function tbcNoteRefresh(id){ const t=getTitle(id); if(!t) return; ['pages','illustrations'].forEach(k=>{ const n=document.getElementById('tbcn-'+id+'-'+k); if(n) n.innerHTML=tbcNoteText(t,k); const w=document.getElementById('tbcw-'+id+'-'+k); if(w) w.classList.toggle('tbc-on',!!t.commercial[k+'Tbc']); }); }
function pagesTbcRefresh(id){ tbcNoteRefresh(id); }
function tbcSet(id,k,on){ fc(id,'commercial.'+k+'Tbc',!!on); tbcNoteRefresh(id); }
function tbcC(v){ return /^\d/.test(v)?'c. '+v:v; }
// Pages for printing: "320 pp", or "c. 320 pp (TBC)" when ticked. unit '' = bare.
function pagesOut(t,unit){ const p=String((t.commercial&&t.commercial.pages)||'').trim(); if(!p) return ''; const u=unit?' '+unit:'';
  return t.commercial.pagesTbc ? tbcC(p)+u+' (TBC)' : p+u; }
function illusOut(t){ const v=String((t.commercial&&t.commercial.illustrationsText)||'').trim(); if(!v) return '';
  return t.commercial.illustrationsTbc ? tbcC(v)+' (TBC)' : v; }
const TBC_CHECK_PAGES='Estimate (TBC): confirm the page count before the final sheet goes.';
const TBC_CHECK_ILLUS='Estimate (TBC): confirm the illustrations before the final sheet goes.';
function pagesNoteRefresh(id){ const t=getTitle(id), el=document.getElementById('pages-note-'+id); if(t&&el) el.innerHTML=pagesNoteInner(t); }
function pagesOrigCopy(id,btn){ const t=getTitle(id), o=t&&t.originals&&t.originals['commercial.pages']; if(o) ctCopyText(o.v,btn,'Copied'); }
function pagesInput(id,el){
  const t=getTitle(id); if(!t) return;
  const txt=pagesStoredText(t);
  if(!txt){ fc(id,'commercial.pages',el.value); if(typeof pagesTbcRefresh==='function') pagesTbcRefresh(id); return; }
  const g=document.getElementById('pages-guard-'+id); if(!g) return;
  const v=String(el.value||'').trim();
  if(!v){ g.innerHTML=''; return; } // blank / not a number: the stored text is untouched
  g.innerHTML=`<div class="orig-guard" role="alertdialog" aria-label="Replace the text in Pages?">
    <div class="og-h">Pages holds text. Replace it with ${esc(v)}?</div>
    <div class="og-sub">The text is kept as the original (“Old Pages text” under the box), so nothing is lost.</div>
    <div class="og-cmp"><div><b>In the Sheet now</b>${esc(txt)}</div><div><b>Would become</b>${esc(v)}</div></div>
    <div class="og-acts"><button type="button" class="btn btn-primary btn-sm og-keep" onclick="pagesGuardKeep('${id}')">Keep the text</button>
    <button type="button" class="btn btn-sm og-over" onclick="pagesGuardReplace('${id}')">Replace with the number</button></div></div>`;
}
function pagesGuardKeep(id){ const el=document.getElementById('f-'+id+'-pages'); if(el) el.value=''; const g=document.getElementById('pages-guard-'+id); if(g) g.innerHTML=''; ctToast('Kept the text in Pages.'); }
function pagesGuardReplace(id){
  const t=getTitle(id), el=document.getElementById('f-'+id+'-pages'); if(!t||!el) return;
  const v=String(el.value||'').trim(), txt=pagesStoredText(t); if(!v||!pagesIsNum(v)){ pagesGuardKeep(id); return; }
  if(txt){ if(!t.originals) t.originals={}; const ex=t.originals['commercial.pages'];
    t.originals['commercial.pages']=Object.assign({v:txt,d:origToday()}, ex&&ex.v&&ex.v!==txt?{pv:ex.v,pd:ex.d||''}:{}); }
  fc(id,'commercial.pages',v);
  const g=document.getElementById('pages-guard-'+id); if(g) g.innerHTML='';
  el.removeAttribute('aria-describedby'); pagesNoteRefresh(id); if(typeof pagesTbcRefresh==='function') pagesTbcRefresh(id);
  ctToast('Pages set to '+v+'. The old text is kept under the box.');
}

function renderContent(t){const id=t.id;const c=t.content;
  return `<div class="field-grid">
    ${frow('Full Description',richTa(id,'fullDesc','content.fullDescription',c.fullDescription,'Full marketing description…'),'full')}
    ${frow('Jacket Blurb',richTa(id,'jacketBlurb','content.jacketBlurb',c.jacketBlurb,'Back cover blurb…'),'full')}
    ${frow('Brief Description',richTa(id,'briefDesc','content.briefDescription',c.briefDescription,'Short description…'),'full')}
    ${frow('Sales Handle',taLine(`f-${id}-salesHandle`,c.salesHandle,'One-line sales handle…',`fc('${id}','content.salesHandle',this.value)`,true)+tidyBar(`f-${id}-salesHandle`,id,'content.salesHandle'),'full')}
    ${frow('<span class="flag-uk">UK</span>Selling Points UK (one per line) <span class="field-label-note">Turnaround · no limit</span>',taAuto(`f-${id}-sellingPointsUK`,c.sellingPointsUK,'One selling point per line, for the UK (Turnaround)…',`fc('${id}','content.sellingPointsUK',this.value)`)+tidyBar(`f-${id}-sellingPointsUK`,id,'content.sellingPointsUK')+`<div class="sp-words" id="spw-${id}">${spWordsText(c.sellingPointsUK)}</div>`,'full')}
    ${frow('<span class="flag-usa">USA</span>Selling Points USA (one per line) <span class="field-label-note">SCB</span>',taAuto(`f-${id}-sellingPointsUSA`,c.sellingPointsUSA,'One selling point per line, for the USA (SCB)…',`fc('${id}','content.sellingPointsUSA',this.value)`)+tidyBar(`f-${id}-sellingPointsUSA`,id,'content.sellingPointsUSA'),'full usa')}
    ${frow('Quotes (one per line)',taAuto(`f-${id}-quotes`,c.quotes,'Online and print quotes, one per line…',`fc('${id}','content.quotes',this.value)`)+tidyBar(`f-${id}-quotes`,id,'content.quotes'),'full')}
    ${frow('Target Audience',taLine(`f-${id}-targetAud`,c.targetAudience,'',`fc('${id}','content.targetAudience',this.value)`,false)+tidyBar(`f-${id}-targetAud`,id,'content.targetAudience'))}
    ${frow('Keywords / Metadata',taLine(`f-${id}-keywords`,c.keywords,'',`fc('${id}','content.keywords',this.value)`,true)+`<div class="field-help">Enter doesn't add a line break. Keywords stay one semicolon-separated line. ${scbCountBadge(id,'content.keywords',c.keywords)}</div>`)}
    ${renderCompetingTitles(t)}
  </div>`;}

// ─── Round 62 (2026-10-06) — Competing Titles table + one-line auto-expand ───
// Sales Handle / Target Audience / Keywords were <input>s that clipped long
// text; now auto-expanding textareas that start one line tall. singleLine
// fields block Enter and flatten pasted newlines (see the keydown/paste
// listeners below) so the stored value stays one line, as the Sheet and
// feeds expect.
function taLine(id,val,ph,handler,singleLine){
  return `<textarea id="${id}" class="autoexpand autoexpand-line" rows="1" ${singleLine?'data-single-line="1"':''} placeholder="${esc(ph)}" oninput="${handler};autoGrow(this)">${esc(val)}</textarea>`;
}
document.addEventListener('keydown',e=>{ if(e.key==='Enter' && e.target && e.target.matches && e.target.matches('textarea[data-single-line]')) e.preventDefault(); });
document.addEventListener('paste',e=>{
  // Round 64 — every plain textarea: hidden marks (zero-width, soft hyphen,
  // direction marks) dropped and non-breaking spaces made normal on paste.
  // Single-line ones still flatten line breaks to spaces (Round 62).
  const t=e.target; if(!t||!t.matches||!t.matches('textarea')) return;
  const raw=(e.clipboardData&&e.clipboardData.getData('text'))||'';
  if(t.dataset.origPath && !t.value.trim()) setTimeout(()=>origCaptureIfFirst(t.dataset.origTitle,t.dataset.origPath,t.value),0); // Round 65
  let txt=raw.replace(BPH_ZW_RE,'').replace(/\u00a0/g,' ');
  if(t.matches('textarea[data-single-line]') && /[\r\n]/.test(txt)) txt=txt.replace(/\s*\r?\n\s*/g,' ').trim();
  if(txt===raw) return;
  e.preventDefault();
  t.setRangeText(txt,t.selectionStart,t.selectionEnd,'end');
  t.dispatchEvent(new Event('input',{bubbles:true}));
});
let ctCopyFmt='dash';
function ctRows(t){ const r=(t.content.competingTitles||[]).slice(0,CT_SLOTS).map(x=>({title:x.title||'',isbn:x.isbn||''})); while(r.length<CT_SLOTS) r.push({title:'',isbn:''}); return r; }
function ctIsbnStatus(v){
  const d=String(v||'').replace(/[^\dXx]/g,'').toUpperCase();
  if(!d) return '';
  if(/^\d{13}$/.test(d)){ let s=0; for(let i=0;i<12;i++) s+=(+d[i])*(i%2?3:1); return (10-s%10)%10===+d[12]?'ok13':'bad'; }
  if(/^\d{9}[\dX]$/.test(d)){ let s=0; for(let i=0;i<10;i++) s+=(d[i]==='X'?10:+d[i])*(10-i); return s%11===0?'ok10':'bad'; }
  return 'bad';
}
function ctIsbnNoteHtml(v){
  const s=ctIsbnStatus(v);
  if(s==='ok13') return '<div class="ct-isbn-note ok">✓ valid ISBN-13</div>';
  if(s==='ok10') return '<div class="ct-isbn-note ok">✓ valid ISBN-10</div>';
  if(s==='bad') return '<div class="ct-isbn-note warn">⚠ not a valid ISBN. Check it.</div>';
  return '<div class="ct-isbn-note"></div>';
}
function renderCompetingTitles(t){
  const id=t.id, rows=ctRows(t), nm=t.content._ctNotMigrated||[];
  const body=rows.map((r,i)=>`<tr>
      <td class="ct-num">${i+1}.</td>
      <td>${taLine(`f-${id}-ct-title-${i}`,r.title,'Book title',`ctEdit('${id}',${i},'title',this.value)`,true)}</td>
      <td class="ct-isbn"><input type="text" id="f-${id}-ct-isbn-${i}" value="${esc(r.isbn)}" placeholder="${r.title&&!r.isbn?'ISBN missing':'978-…'}" oninput="ctEdit('${id}',${i},'isbn',this.value);this.nextElementSibling.outerHTML=ctIsbnNoteHtml(this.value)">${ctIsbnNoteHtml(r.isbn)}</td>
      <td class="ct-act"><button type="button" class="btn btn-sm btn-copy" title="Copy this row" onclick="ctCopyRow('${id}',${i},this)">Copy</button></td>
    </tr>`).join('');
  const notMigrated = nm.length ? `<details class="ct-legacy">
      <summary>From old list — not migrated (${nm.length})</summary>
      <ul>${nm.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>
      <div class="ct-legacy-orig-label">Original text, as it was before Round 62:</div>
      <pre class="ct-legacy-orig">${esc(t.content.competingTitlesLegacy||'')}</pre>
    </details>` : '';
  return `<div class="field-group full">
    <div class="ct-toolbar">
      <label class="field-label">Competing Titles</label>
      <div class="ct-toolbar-right">
        <span class="ct-format-label">Copy as</span>
        <span class="ct-format" role="group" aria-label="Copy format">
          <button type="button" class="${ctCopyFmt==='dash'?'on':''}" data-fmt="dash" onclick="ctSetFmt('dash')">Title — ISBN</button>
          <button type="button" class="${ctCopyFmt==='tab'?'on':''}" data-fmt="tab" onclick="ctSetFmt('tab')">Tab-separated</button>
        </span>
        <button type="button" class="btn btn-primary btn-sm" onclick="ctCopyAll('${id}',this)">Copy all</button>
      </div>
    </div>
    <table class="ct-table" aria-label="Competing titles">
      <thead><tr><th></th><th>Title</th><th>ISBN</th><th></th></tr></thead>
      <tbody>${body}</tbody>
    </table>
    <div class="field-help">Up to five similar or related titles, from the author publicity form. Sales reps and the Nielsen "Related Titles" grid use these.</div>
    ${notMigrated}
  </div>`;
}
function ctEdit(titleId,i,field,value){
  const t=getTitle(titleId); if(!t) return;
  const rows=ctRows(t); rows[i][field]=value;
  t.content.competingTitles=rows;
  debouncedSave(titleId); updateSectionHeaders(titleId);
}
function ctLine(r){ return ctCopyFmt==='tab' ? `${r.title}\t${r.isbn}` : (r.isbn ? `${r.title} — ${r.isbn}` : r.title); }
function ctSetFmt(f){ ctCopyFmt=f; document.querySelectorAll('.ct-format button').forEach(b=>b.classList.toggle('on',b.dataset.fmt===f)); }
function ctCopyRow(titleId,i,btn){
  const t=getTitle(titleId); if(!t) return; const r=ctRows(t)[i];
  if(!r.title&&!r.isbn){ ctToast('Row '+(i+1)+' is empty'); return; }
  ctCopyText(ctLine(r),btn,'Row '+(i+1)+' copied');
}
function ctCopyAll(titleId,btn){
  const t=getTitle(titleId); if(!t) return; const filled=ctRows(t).filter(r=>r.title||r.isbn);
  if(!filled.length){ ctToast('Nothing to copy'); return; }
  ctCopyText(filled.map(ctLine).join('\n'),btn,filled.length+' titles copied');
}
let ctToastT;
function ctToast(m){ let el=document.getElementById("ct-toast"); if(!el){ el=document.createElement("div"); el.id="ct-toast"; el.className="ct-toast"; el.setAttribute("role","status"); document.body.appendChild(el); } el.textContent=m; el.classList.add("show"); clearTimeout(ctToastT); ctToastT=setTimeout(()=>el.classList.remove("show"),1500); }
function ctCopyText(text,btn,msg){
  const done=()=>{ ctToast(msg); if(btn){ const o=btn.textContent; btn.classList.add('copied'); btn.textContent='Copied'; setTimeout(()=>{btn.classList.remove('copied');btn.textContent=o;},1200); } };
  const fallback=()=>{ const ta=document.createElement('textarea'); ta.value=text; ta.style.position='fixed'; ta.style.opacity='0'; document.body.appendChild(ta); ta.select(); try{ document.execCommand('copy'); done(); }catch(e){ ctToast('Copy failed'); } ta.remove(); };
  if(navigator.clipboard&&window.isSecureContext) navigator.clipboard.writeText(text).then(done,fallback); else fallback();
}
  // Round 6, item 3 — the "View HTML Output"/"View Word File" buttons that
  // used to live in this box (item 11, Round 2) moved up to
  // renderExportButtons(), next to Key Contacts — see that function's
  // comment for why.

function renderAuthor(t){const id=t.id;const a=t.authorInfo;
  // Item 12 (Round 2) — Author Liaison moved OUT of this box entirely, into
  // the new standalone Key Contacts block under the title header (see
  // renderKeyContacts()) — it's no longer rendered here.
  //
  // Round 11, item 7 (2026-08-11) — David asked for a single new
  // "Contributor(s)" field positioned right after Author Bio/Author
  // Hometown, explicitly NOT a multi-author dynamic-list system. This box
  // already had a field doing exactly that job — "Other Contributors"
  // (authorInfo.otherContributors) — just sitting lower down (after
  // Previous Publications, per the 7/26 item-24 reorder above) and under a
  // slightly different name. Rather than add a genuinely duplicate field
  // covering the same purpose, this is that existing field RENAMED to
  // "Contributor(s)" and MOVED to the position David asked for — same data,
  // same storage key (authorInfo.otherContributors), nothing lost. Flagged
  // in the build report: if David actually wants two distinct fields (this
  // one AND a separate brand-new one), say so and it's a two-minute add.
  // Item 21/23 (7/26, still current) — Socials/Previous Publications stayed
  // as auto-expanding fields; Round 11 item 5 upgrades them (and this one)
  // to full rich-text (richTa) — see that item's comment on plainToRichHtml()
  // in richTa() above for how existing "one per line" plain data is handled
  // without visually collapsing.
  return `<div class="field-grid">
    ${frow('Author Bio',richTa(id,'bio','authorInfo.bio',a.bio,''),'full')}
    ${frow('Author Hometown',inp(`f-${id}-hometown`,a.hometown,'',`fc('${id}','authorInfo.hometown',this.value)`)+`<div class="rt-under">${scbCountBadge(id,'authorInfo.hometown',a.hometown)}</div>`)}
    ${frow('Contributor(s)',richTa(id,'otherContribs','authorInfo.otherContributors',a.otherContributors,'Any additional contributor(s), separate from the main author(s)…'),'full')}
    ${frow('Socials & Societies',richTa(id,'socials','authorInfo.socials',a.socials,'One per line is fine…'),'full')}
    ${frow('Previous Publications',richTa(id,'prevPubs','authorInfo.previousPublications',a.previousPublications,''),'full')}
  </div>${authorFormAHtml(id,a)}`;}

// 2026-12-15 (Marcus Webb) — "From the author's Form A": the Form A answers that had no BPH home
// (David: Form A and BPH are a mirror match, nothing the author gives may be lost). One collapsed block under
// the Author box, no new screen. Plain text, stored as keys in the existing authorInfo_json cell (no new Sheet column).
// Opens by itself when any of them holds text.
const FORMA_FIELDS=[
  ['affiliation','Academic job title / institution'],['revisedEdition','Revised or updated edition: what is new'],
  ['significantDates','Significant dates, events, anniversaries'],['conferencesEvents','Conferences, festivals, events attending'],
  ['academicCourses','Academic institutions / courses'],['reviewVenues','Review venues (magazines, blogs, sites)'],
  ['virtualMeetings','Virtual meetings / online talks'],  // 15-12: authorPromotionFull hidden (moved under David's Marketing Notes UK/USA); the key stays in authorInfo_json, nothing purged
  
  ['excerptNote','Excerpt: sample chapter address or note'],['quotesNote','Quotes: the author\'s own words'],
  ['anythingElse','Anything else the author told us'],['formARecord','Form A record (submission, tick, comments, genre as written)']];
function authorFormAHtml(id,a){
  const any=FORMA_FIELDS.some(f=>String(a[f[0]]||'').trim());
  return `<details class="forma-block" ${any?'open':''} style="margin-top:10px"><summary style="cursor:pointer;font-weight:600">From the author's Form A${any?'':' (empty)'}</summary><div class="field-grid">${
    FORMA_FIELDS.map(f=>frow(f[1],ta(`f-${id}-forma-${f[0]}`,a[f[0]]||'','',`fc('${id}','authorInfo.${f[0]}',this.value)`,'tall'),'full')).join('')}</div></details>`;
}

// Items 25/26 — reworked pipeline: each stage is its own bounded box with
// its status shown inside it (not a floating pill elsewhere), grouped into
// PIPELINE_GROUPS with zero gap between adjacent stages in the same group
// (reads as one connected chain) and a visible gap between groups (matches
// the row-blocking pattern in David's "Book Planning 2025" source sheet —
// see PIPELINE_GROUPS comment above for exactly which rows that was read
// from). Items 27/28 — Expected Date shrunk, Notes widened, via the
// .stage-box grid-template-columns in index.html rather than equal columns.
// Round 12, item 2e — legend/key, click-through order at a glance. Built
// off PIPELINE_STAGE_STATUSES (the same array cycleStage() cycles through)
// and reuses the real .stage-btn/.stage-* classes rather than hardcoding
// swatch colours a second time, so the legend can never drift out of sync
// with the actual button colours — if the status set or its colours ever
// change again, this updates itself automatically. Non-interactive
// (pointer-events:none via .legend-chip, see index.html) — it's a key, not
// a control.
function pipelineLegendHtml(){
  const chips=PIPELINE_STAGE_STATUSES.map((s,i)=>{
    const cls='stage-'+s.toLowerCase().replace(/ /g,'-');
    const arrow = i<PIPELINE_STAGE_STATUSES.length-1 ? '<span class="pipeline-legend-arrow">&#8594;</span>' : '';
    return `<span class="stage-btn legend-chip ${cls}">${esc(s)}</span>${arrow}`;
  }).join('');
  return `<div class="pipeline-legend"><span class="pipeline-legend-label">Click-through order:</span>${chips}</div>`;
}
// Round 12, item 2a — each PIPELINE_GROUPS category gets its own
// background/accent tint (see .pipeline-group[data-cat] in index.html) via
// a slug derived from the group's own label, so a future group
// addition/rename in PIPELINE_GROUPS needs no parallel edit here — it just
// falls back to the neutral default (--border2/transparent) until a
// matching data-cat rule is added. Colours deliberately avoid the sage/
// amber/terra hues already reserved for stage-status meaning (Complete/In
// Progress/overdue) and the orange/teal imprint colours, so a category tint
// can never be misread as a status or an imprint — see build report for the
// exact palette + reasoning, flagged as a judgement call for David to
// course-correct.
function pipelineCatSlug(label){ return String(label).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,''); }
function renderPipeline(t){const id=t.id;
  const byName={}; t.pipeline.stages.forEach((s,i)=>byName[s.name]={s,i});
  const groupsHtml=PIPELINE_GROUPS.map(g=>{
    const boxes=g.stages.map(name=>{
      const {s,i}=byName[name]||{};
      if(!s)return '';
      const cls='stage-'+s.status.toLowerCase().replace(/ /g,'-');
      return `<div class="stage-box">
        <span class="stage-box-num">${i+1}.</span>
        <span class="stage-box-name">${esc(s.name)}</span>
        <button class="stage-btn ${cls}" data-stage-btn="${id}-${i}" onclick="cycleStage('${id}',${i})">${esc(s.status)}</button>
        <input type="date" class="stage-date-input" id="f-${id}-stage-${i}" value="${esc(s.expectedDate)}" onchange="stageChange('${id}',${i},'expectedDate',this.value)">
        <input type="text" class="stage-notes-input" value="${esc(s.notes)}" placeholder="Notes…" oninput="stageChange('${id}',${i},'notes',this.value)">
      </div>`;
    }).join('');
    return `<div class="pipeline-group" data-cat="${pipelineCatSlug(g.label)}"><div class="pipeline-group-label">${esc(g.label)}</div><div class="pipeline-group-boxes">${boxes}</div></div>`;
  }).join('');
  return `<div class="pipeline-chain">${pipelineLegendHtml()}${groupsHtml}</div>`;}

// Item 13 — day-count colour now driven by computeDayInfo()'s shared
// tiering (item 13 bug fix — "X days" no longer shares the full-red alarm
// colour with an actually-passed date), and item 15 — a published title
// shows "In Print" here too (Round 45 relabel — was "Published" before the
// In Print/Published merge) rather than attempting a day count at all.
function renderDates(t){const id=t.id;const d=t.dates;
  const compPrint=effPrintDate({dates:Object.assign({},d,{autoPrintDate:true}),printJobs:t.printJobs});
  const pdVal=d.autoPrintDate?compPrint:d.printDate;
  const info=computeDayInfo(t);
  const colorVar={ok:'var(--sage)',notice:'var(--amber-border)','due-soon':'#B8722E',overdue:'var(--terra)',neutral:'var(--text3)'}[info.colorClass]||'var(--text3)';
  const ddHtml=`<span style="color:${colorVar};font-weight:600">${esc(info.kind==='overdue'?'OVERDUE — '+info.label:info.label)}</span>`;
  // Item 18 (Round 2) — root cause of "the print-date auto-calculate
  // element knocks the row beneath it out of alignment": the checkbox+label
  // used to sit ABOVE the date input inside this one field-group, which
  // pushed THIS input down a full extra line versus its row-mate (Street
  // Date's input sits directly under its label, one line up) — so even
  // though both fields are technically in the same CSS grid row, their
  // <input> boxes didn't line up with each other, and the checkbox's shadow
  // was cast onto whatever this row's height decided for the row beneath
  // it too. Fix: input now comes FIRST (lines up with every sibling input
  // in the grid), auto-calculate checkbox is a small caption BELOW it
  // instead — functionally identical, but no longer disturbs row alignment.
  // Round 42 (2026-09-03) — Imprint moved here from the top title block per
  // David's brief ("doesn't need to be in the first box"). Same
  // imprintEditSelect(t) control/handler as before, just relocated.
  return `<div class="field-grid">
    ${frow('Imprint',imprintEditSelect(t))}
    ${frow('Release Block',releaseBlockSelectHtml(`f-${id}-releaseBlock`,id,t.blockId))}
    ${frow('Soft Date',`<div class="date-long-wrap"><input type="date" class="date-long-display" id="f-${id}-softDate" value="${esc(d.softDate)}" onchange="fc('${id}','dates.softDate',this.value)" oninput="syncDateDisplay(this)"><span class="date-long-overlay${d.softDate?'':' is-empty'}">${esc(d.softDate?formatDateLong(d.softDate):'')}</span></div>`)}
    ${frow('Street Date',`<div class="date-long-wrap"><input type="date" class="date-long-display" id="f-${id}-streetDate" value="${esc(d.streetDate)}" onchange="onStreetDateChange('${id}',this.value)" oninput="syncDateDisplay(this)"><span class="date-long-overlay${d.streetDate?'':' is-empty'}">${esc(d.streetDate?formatDateLong(d.streetDate):'')}</span></div>`)}
    ${frow('Print Date',`<div class="date-long-wrap"><input type="date" class="date-long-display" id="f-${id}-printDate" value="${esc(pdVal)}" ${d.autoPrintDate?'readonly':''} onchange="fc('${id}','dates.printDate',this.value)" oninput="syncDateDisplay(this)"><span class="date-long-overlay${pdVal?'':' is-empty'}">${esc(pdVal?formatDateLong(pdVal):'')}</span></div><label style="font-size:.72rem;color:var(--text3);display:flex;align-items:center;gap:4px;margin-top:4px"><input type="checkbox" ${d.autoPrintDate?'checked':''} onchange="onAutoPrint('${id}',this.checked)"> Auto-calculate (street date −60 days)</label>`)}
    ${frow('Release Note',inp(`f-${id}-releaseNote`,d.releaseNote,'Why a date moved / what’s happening…',`fc('${id}','dates.releaseNote',this.value)`),'full')}
    ${frow('Status',`<div id="f-${id}-daysToprint" style="padding:6px 0 2px;font-size:.9rem">${ddHtml}</div><select id="f-${id}-printStatusOverride" style="margin-top:2px" onchange="onPrintStatusOverrideChange('${id}',this.value)"><option value="" ${!d.printStatusOverride?'selected':''}>Auto (from schedule)</option>${Object.keys(PRINT_STATUS_OVERRIDES).map(v=>`<option value="${esc(v)}" ${d.printStatusOverride===v?'selected':''}>${esc(v)}</option>`).join('')}</select><div style="font-size:.7rem;color:var(--text3);margin-top:3px">Round 44 — this ONE field now replaces the old separate "Print Status" and title-block "Status" controls (they used to be two fields that could disagree — see the PRINT_STATUS_OVERRIDES comment in app.js for the full reasoning). Leave on Auto to derive from Print Date / pipeline activity; pick a value here to lock it in manually — it won't be overridden back automatically until you set it back to Auto.</div>`)}
  </div>`;}

function renderPrint(t){const id=t.id;const p=t.print;
  const allContacts=p.printerContacts||[];
  // Round 61 (2026-09-24, David-approved mockup) — 3 featured cards (LSI
  // POD / Biddles UK / IBI USA) pinned above a collapsed "More Contacts"
  // disclosure holding everything else. Card layout note: "★ Featured"
  // is deliberately its own full-width row ABOVE the Printer/Email/Price
  // Requested row (.printer-featured-row) — David's corrected diagnosis
  // was that having it sit only above the Printer field (inside that one
  // field-group) pushed just that field's input down a row relative to
  // Email/Price Requested, which is what actually threw card alignment
  // off card-to-card. See the matching CSS comment in index.html.
  const featuredCards=allContacts.map((pc,i)=>({pc,i})).filter(o=>o.pc.featured).map(({pc,i})=>`<div class="printer-featured-card">
      <div class="printer-featured-top"><span class="printer-star">★ Featured</span></div>
      <div class="printer-featured-row">
        <div class="field-group">
          <label class="field-label">Printer</label>
          <input type="text" value="${esc(pc.name)}" readonly>
        </div>
        <div class="field-group">
          <label class="field-label">Email</label>
          <input type="email" value="${esc(pc.email)}" placeholder="email" oninput="printerContactChange('${id}',${i},'email',this.value)">
        </div>
        <div class="field-group">
          <label class="field-label">Price Requested</label>
          <input type="date" value="${esc(pc.priceRequested||'')}" onchange="printerContactChange('${id}',${i},'priceRequested',this.value)">
        </div>
        <div class="field-group">
          <label class="field-label">&nbsp;</label>
          <button class="btn btn-sm" disabled title="Featured contacts aren't removed here — see More Contacts">Featured</button>
        </div>
      </div>
      <div class="field-group full printer-featured-notes">
        <label class="field-label">Notes</label>
        <textarea placeholder="Anything to flag with this printer for every title…" oninput="printerContactChange('${id}',${i},'notes',this.value)">${esc(pc.notes||'')}</textarea>
      </div>
    </div>`).join('');
  const nonFeatured=allContacts.map((pc,i)=>({pc,i})).filter(o=>!o.pc.featured);
  const moreNamesLabel=nonFeatured.map(o=>o.pc.name).filter(Boolean).join(', ');
  const contactRows=nonFeatured.map(({pc,i})=>`<div class="printer-row">
      <input class="pname" type="text" value="${esc(pc.name)}" placeholder="Printer name" oninput="printerContactChange('${id}',${i},'name',this.value)">
      <input type="email" value="${esc(pc.email)}" placeholder="email" oninput="printerContactChange('${id}',${i},'email',this.value)">
      <button class="btn-danger btn-sm" onclick="removePrinterContact('${id}',${i})">Remove</button>
    </div>`).join('');
  const moreOpen=moreContactsOpenIds.has(id);
  return `<div class="field-grid">
    ${frow('Notes',richTa(id,'printEstimate','print.printEstimate',p.printEstimate,'Record printer quotes here…'),'full')}
    <!-- Round 42 (2026-09-03) — David: drop these two from Print & Distribution.
         Hidden, not deleted — the underlying data (print.scbEbookCoverSpec /
         print.forLsiNotes) is untouched and still saved on every write via
         titleToRow(), so nothing is lost if either needs to come back. -->
    <div class="hidden">
      ${frow('SCB eBook Cover Spec',inp(`f-${id}-scbSpec`,p.scbEbookCoverSpec,'',`fc('${id}','print.scbEbookCoverSpec',this.value)`),'full')}
      ${frow('For LSI Notes',richTa(id,'forLsi','print.forLsiNotes',p.forLsiNotes,''),'full')}
    </div>
    <div class="field-group full"><label class="field-label">Printer Contacts</label>
      <div class="printer-featured-wrap">
        ${featuredCards}
        <button class="more-contacts-toggle${moreOpen?' open':''}" id="f-${id}-moreContactsToggle" onclick="toggleMoreContacts('${id}')">
          <span class="arrow">▸</span> More Contacts (${nonFeatured.length})${moreNamesLabel?' — '+esc(moreNamesLabel):''}
        </button>
        <div class="more-contacts-body${moreOpen?' open':''}" id="f-${id}-moreContactsBody">
          <div class="printer-contacts">${contactRows}</div>
        </div>
        <button class="btn btn-sm" style="margin-top:4px;align-self:flex-start" onclick="addPrinterContact('${id}')">+ Add Printer Contact</button>
      </div>
    </div>
    <div class="field-group full"><label class="field-label">Printer Estimate Request — copy to email</label>
      <div style="font-size:.72rem;color:var(--text3);margin-bottom:6px">Title/ISBN auto-filled below (and Trim/Page count too, where already set in Commercial). Everything else is a *** placeholder — type straight over any of it, this whole block is plain editable text, then hit Copy and paste into your email to the printer.</div>
      <textarea id="f-${id}-printerReq" class="printer-req-textarea" rows="17" spellcheck="false" oninput="onPrinterReqInput('${id}',this.value)">${esc(getPrinterRequestText(t))}</textarea>
      <div style="margin-top:8px">
        <button class="btn btn-sm" id="f-${id}-printerReqCopyBtn" onclick="copyPrinterRequest('${id}')">Copy</button>
      </div>
    </div>
  </div>`;}

// Printer Estimate Request generator (2026-08-16, David's request, Part 2
// of the same round as the PO Tracker Loading-hang fix). Per-title so it
// can auto-populate Title + paperback ISBN — deliberately a single flat
// plain-text <textarea>, NOT a form of separate locked/unlocked fields and
// NOT contenteditable with styled label spans: David was explicit that
// this must paste cleanly into an email body with the "Title:"/"Trim:"/etc
// labels reading as ordinary inline text, same weight as everything else,
// no heading/bold markup riding along on copy. A <textarea> can only ever
// hold plain text, so that requirement is structurally guaranteed rather
// than something to remember to strip later.
// Binding: Paperback / Cover: Matte / the Qty list are fixed constants per
// David's literal brief — checked the rest of the Hub first (Print
// Estimate/Quotes free-text field, PO Tracker's PO Log sheet) for any sign
// these actually vary per title; found none, so they stay hardcoded as
// given, not made configurable.
// "Spine thickness: *** PLEASE ADVISE" is kept as literal trailing template
// text, per David's note that this is a genuine question TO the printer
// (spine thickness depends on their own stock/page-count calc), not a
// field for David to fill in himself.
// Trim/Page count DEVIATION, flagged here and in the delivery report: the
// brief said these have "no obvious structured home" in the Hub and should
// just be blank *** — but Commercial already has real per-title "Trim
// Size" (commercial.trimSize, e.g. "198x129mm") and "Pages"
// (commercial.pages) fields that are exactly this data, not a coincidental
// namesake. Auto-filling from them when set (falling back to *** when a
// title has neither yet) avoids making David retype data the Hub already
// holds, and doesn't reduce editability — the textarea stays fully
// overtype-able either way. Bleeds/Insides/Images/Delivery were checked
// the same way and have no existing match anywhere in the app, so those
// stay plain *** as specified.
// Persistence: localStorage only, per-device, same documented tradeoff
// already established for Contacts (see CONTACTS_LS_KEY above) — this is a
// one-off drafting scratchpad for an outbound email, not shared record-of-
// truth data, so it doesn't warrant a new Titles-sheet column (which would
// need a live Sheet schema change David/Marcus would have to coordinate,
// for something this disposable). If a title's saved draft is ever wiped
// (cleared browser storage, different device), reopening the section just
// regenerates a fresh default from Title/ISBN/Trim/Pages again.
const PRINTER_REQ_LS_PREFIX = 'bookHub_printerReqText_v1_';
// Round 61 (2026-09-24, David-approved mockup) — no blank line between
// fields any more, per David: "no empty lines in the spec (see British
// Horror Films entry for prefered method)." Same fields, same order, same
// *** placeholders as before — just single line breaks throughout, plus
// the incidental double-space after "Bleeds:"/"Page count:"/"Insides:"
// tidied to a single space to match. Only changes the DEFAULT template —
// any title with an already-saved draft in browser storage keeps its own
// saved text untouched (see getPrinterRequestText() below).
function buildDefaultPrinterRequestText(t){
  const isbn=((t.commercial&&t.commercial.isbnPbk)||'').trim();
  const titleLine=(t.title||'')+(isbn?' — ISBN '+isbn:'');
  const trim=((t.commercial&&t.commercial.trimSize)||'').trim();
  const pagesRaw=t.commercial&&t.commercial.pages;
  const pages=(pagesRaw!==undefined&&pagesRaw!==null&&String(pagesRaw).trim()!=='')?String(pagesRaw).trim():'';
  return `Title: ${titleLine}
Trim: ${trim||'***'}
Bleeds: ***
Page count: ${pages?(t.commercial.pagesTbc?tbcC(pages)+' (TBC)':pages):'***'}
Insides: ***
Images: Colour *** / b&w ***
Binding: Paperback
Cover: Matte
Qty: please offer prices for the following:
Qty (1) 50, (2) 200 (3) 300 (4) 700
Delivery: ***
Spine thickness: *** PLEASE ADVISE`;
}
function getPrinterRequestText(t){
  try{
    if(typeof localStorage!=='undefined'){
      const saved=localStorage.getItem(PRINTER_REQ_LS_PREFIX+t.id);
      if(saved!=null) return saved;
    }
  }catch(e){}
  return buildDefaultPrinterRequestText(t);
}
function onPrinterReqInput(titleId,value){
  try{ if(typeof localStorage!=='undefined') localStorage.setItem(PRINTER_REQ_LS_PREFIX+titleId,value); }catch(e){}
}
function copyPrinterRequest(titleId){
  const ta=document.getElementById('f-'+titleId+'-printerReq');
  if(!ta) return;
  const btn=document.getElementById('f-'+titleId+'-printerReqCopyBtn');
  const showCopied=()=>{ if(btn){const orig=btn.textContent;btn.textContent='Copied!';setTimeout(()=>{btn.textContent=orig;},1500);} };
  navigator.clipboard.writeText(ta.value).then(showCopied).catch(()=>{
    ta.select();
    try{ document.execCommand('copy'); showCopied(); }catch(e){}
  });
}

// Item 29 design decision (full reasoning in the build report): this box
// now surfaces THREE things side by side rather than picking just one:
//   1. The existing per-title print-ESTIMATE pull — ISBN/title-matched
//      against the older Printer_Quotes_Per_Title_Complete sheet. Round 47
//      (2026-09-07, David's approved mockup) replaced the old embedded
//      table here with a plain deep-link to that title's own tab — see
//      loadPrintEstimatesFor/findEstimatesTabGid below.
//   2. A read-only, best-effort pull from the separate "PO & Invoice
//      Tracker - Headpress" Sheet (Marcus, 2026-07-24) — that Sheet is
//      supplier/invoice-centric with NO title or ISBN column (confirmed
//      live: Tracker!A1:M1 headers are Date Received/Supplier/Invoice #/PO
//      Reference/Currency/Amount/Balance/Due Date/Status/Date Paid/Notes/
//      File), so a strict ISBN join isn't possible there — instead this
//      matches the title's own name as a case-insensitive substring inside
//      that Sheet's free-text Notes column (same "Book Title" substring-
//      match style already used for the older print-estimate sheet above),
//      clearly labelled as best-effort so it's never mistaken for a
//      guaranteed link. Round 47 also merges a confirmed PO+Invoice pair
//      into one row (via shared PO Reference) instead of listing both
//      separately, and adds a real Qty Ordered column — see
//      loadPoInvoiceTrackerFor below.
//   3. A plain manual-entry free-text box (item 29: "David wants to add
//      info here manually either way") — stored per-title in this app's own
//      data (productionNotes_json.poManualNotes), independent of either
//      linked pull, so it works even when nothing matches automatically.
// Made prominent per item 30 — see po-prominent CSS class + SECTION_KEYS
// reorder (this box is now position 2, right after Commercial, and always
// open like Pipeline).
function renderPoTracker(t){const id=t.id;
  const key = t.commercial.isbnPbk || t.commercial.isbnHbk || '';
  // Round 89 (2026-10-23, David's approved mockup 22-10): the Xero order
  // lines + "Printed to date" lead the box; the old PO & Invoice table
  // (prices, bills, paid/unpaid) is gone from here. Print Estimates and the
  // Manual notes stay as they were.
  return `<div class="field-grid">
    <div class="field-group full xpo-box" id="po-xero-results-${id}">
      <div class="po-empty">Loading orders from Xero…</div>
    </div>
    ${frow('PO Tracker ISBN Key (auto)',`<input type="text" value="${esc(key)}" readonly>`)}
    ${frow('Manual Override (title/tab name)',inp(`f-${id}-poOverride`,t.poTrackerTitleOverride,'Exact PO Log "Book Title" text or tab name — use if no ISBN yet','fc(\''+id+'\',\'poTrackerTitleOverride\',this.value)'))}
    <div class="field-group full" id="po-tracker-results-${id}">
      <label class="field-label">Print Estimates</label>
      <div class="po-empty">Loading…</div>
    </div>
    ${frow('Manual PO/Invoice Notes',richTa(id,'poManual','poManualNotes',t.poManualNotes,'Jot anything here manually — a PO number, a note about an invoice, whatever’s useful, independent of the linked pulls above…'),'full')}
  </div>`;}

async function loadPoTrackerFor(titleId){
  loadPrintEstimatesFor(titleId);
  loadXeroPoBoxFor(titleId); // Round 89: replaces loadPoInvoiceTrackerFor (kept below, no longer called)
}

// ── XERO PO CACHE (Round 89, 2026-10-23) ─────────────────────────────────
// Reads the private "BPH Xero Cache" Sheet that Marcus Webb's
// Scripts\xero_po_sync.py fills every 2h from Xero (PO-0014 on, no prices).
// READ-ONLY: this app never writes to it, and never talks to Xero itself
// (the browser can't reach Xero, and no Xero secret goes in this repo).
// Columns are found by header name, so a column added later by the sync job
// doesn't shift anything. Fetched once per session, shared by the title-page
// box and the Order Tracker page. Orders before PO-0014 stay in the old
// "PO & Invoice Tracker" Sheet (untouched, linked from both screens).
const XPO_FIRST_PO = 'PO-0014';
let xeroPoCache = null;      // {rows:[...], lastSync:'2026-10-23 10:15'}
let xeroPoCachePromise = null;
const XPO_DEV_SAMPLE = { lastSync: '2026-10-23 10:15', rows: [
  ['PO','Date','Title','ISBN','Qty','Printer','Sent to','Status','Xero link','PO id','Spec'],
  ['PO-0015','2026-10-02','Trashfield Roadshows','9781915316523','300','Biddles','Turnaround (UK)','Ordered','https://go.xero.com/Accounts/Payable/PurchaseOrders/View/1129b1f2-c1f2-4aee-a338-95b9360e82f2','1129b1f2-c1f2-4aee-a338-95b9360e82f2','268pp (44pp colour), 100gsm Offset'],
  ['PO-0014','2026-10-02','British Horror Films 2000-2019','9781915316608','500','Biddles','Turnaround (UK)','Ordered','https://go.xero.com/Accounts/Payable/PurchaseOrders/View/7be1f543-9bd0-42aa-b72c-1dc30e3a35ae','7be1f543-9bd0-42aa-b72c-1dc30e3a35ae','248pp mono, 100gsm Offset'],
]};
function xpoParse(values, lastSync){
  const head = (values[0]||[]).map(h=>String(h||'').trim().toLowerCase());
  const col = name => head.indexOf(name);
  const c = {po:col('po'),date:col('date'),title:col('title'),isbn:col('isbn'),qty:col('qty'),printer:col('printer'),sentTo:col('sent to'),status:col('status'),link:col('xero link'),spec:col('spec')};
  const get = (r,i) => i<0 ? '' : String(r[i]==null?'':r[i]).trim();
  const rows = values.slice(1).map(r=>({
    po:get(r,c.po), date:get(r,c.date), title:get(r,c.title), isbn:isbnNormalize(get(r,c.isbn)),
    qty:parseInt(get(r,c.qty).replace(/[^0-9]/g,''),10)||0,
    printer:shortSupplierName(get(r,c.printer)), sentTo:shortSupplierName(get(r,c.sentTo)),
    status:get(r,c.status), link:get(r,c.link), spec:get(r,c.spec),
  })).filter(r=>r.po||r.title);
  // Newest first (the Sheet already is; sort anyway so a hand-sorted Sheet can't confuse it).
  rows.sort((a,b)=> (b.date||'').localeCompare(a.date||'') || (b.po||'').localeCompare(a.po||''));
  return { rows, lastSync: String(lastSync||'').trim() };
}
async function loadXeroPoCache(force){
  if(xeroPoCache && !force) return xeroPoCache;
  if(devMode){ xeroPoCache = xpoParse(XPO_DEV_SAMPLE.rows, XPO_DEV_SAMPLE.lastSync); return xeroPoCache; }
  if(!CFG.XERO_CACHE_SHEET_ID) throw new Error('BPH Xero Cache Sheet not configured');
  if(!xeroPoCachePromise || force){
    xeroPoCachePromise = (async ()=>{
      const [values, meta] = await Promise.all([
        sheetsGet(CFG.XERO_CACHE_SHEET_ID, 'POs!A1:Z2000'),
        sheetsGet(CFG.XERO_CACHE_SHEET_ID, 'Meta!A1:B2').catch(()=>[]),
      ]);
      const syncRow = (meta||[]).find(r=>/last sync/i.test(String(r[0]||'')));
      xeroPoCache = xpoParse(values||[], syncRow ? syncRow[1] : '');
      return xeroPoCache;
    })();
    xeroPoCachePromise.catch(()=>{ xeroPoCachePromise=null; }); // a failed fetch can be retried
  }
  return xeroPoCachePromise;
}
// "2026-10-02" -> "2 Oct 2026" (mockup format). Anything unparseable shows as typed.
function xpoDate(iso){
  const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(iso||'');
  return m ? `${+m[3]} ${LOGFORM_MONTHS[+m[2]-1]} ${m[1]}` : (iso||'');
}
// "2026-10-23 10:15" -> "23 Oct 2026, 10:15"; flags it if older than 6h
// (the refresh runs every 2h, so 6h means a few missed runs).
function xpoSyncHtml(lastSync){
  if(!lastSync) return '<span class="xpo-sync">Last sync: unknown</span>';
  const m=/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(lastSync);
  if(!m) return `<span class="xpo-sync">Last sync: ${esc(lastSync)}</span>`;
  const when = new Date(+m[1], +m[2]-1, +m[3], +m[4], +m[5]);
  const stale = (Date.now()-when.getTime()) > 6*3600*1000;
  return `<span class="xpo-sync${stale?' xpo-stale':''}" title="Xero is read every 2 hours by the PKA - Dashboard Refresh task">Last sync from Xero: ${xpoDate(lastSync)}, ${m[4]}:${m[5]}${stale?' · older than usual':''}</span>`;
}
function xpoPoHtml(r){
  const st = /billed/i.test(r.status) ? 'billed' : (/order/i.test(r.status) ? 'ordered' : 'other');
  const po = r.link && /^https:\/\/go\.xero\.com\//.test(r.link)
    ? `<a class="xpo-link" href="${esc(r.link)}" target="_blank" rel="noopener" title="Opens ${esc(r.po)} in Xero (prices and bills)">${esc(r.po)} &#8599;</a>`
    : `<span class="xpo-link">${esc(r.po)}</span>`;
  return `${po}${r.status?`<span class="xpo-tag xpo-tag-${st}">${esc(r.status)}</span>`:''}`;
}
function xpoOldSheetLink(){
  if(!CFG.PO_INVOICE_TRACKER_SHEET_ID) return '';
  // R90 (David 23-10): one discreet line saying when Xero records start.
  // Shared by the title-page PO box and the Order Tracker, so both match.
  return `<span class="xpo-start">Records start October 2026 (${XPO_FIRST_PO} onwards). Earlier orders: <a href="https://docs.google.com/spreadsheets/d/${esc(CFG.PO_INVOICE_TRACKER_SHEET_ID)}/edit" target="_blank" rel="noopener">old PO &amp; Invoice Tracker &#8599;</a></span>`;
}
// A title's orders: ISBN join first (any of its ISBNs), title-name match as a
// fallback for a PO line raised before the ISBN was set.
function xpoRowsForTitle(t, rows){
  const isbns = new Set(['isbnPbk','isbnHbk','isbnEbk'].map(k=>isbnNormalize((t.commercial||{})[k])).filter(Boolean));
  const name = (t.title||'').trim().toLowerCase();
  return rows.filter(r => (r.isbn && isbns.has(r.isbn)) || (!r.isbn && name && r.title.toLowerCase()===name));
}
function xpoTitleForRow(r){
  return data.titles.find(t=>r.isbn && ['isbnPbk','isbnHbk','isbnEbk'].some(k=>isbnNormalize((t.commercial||{})[k])===r.isbn))
      || data.titles.find(t=>(t.title||'').trim().toLowerCase()===r.title.toLowerCase()) || null;
}
async function loadXeroPoBoxFor(titleId){
  const t=getTitle(titleId); if(!t) return;
  const box=document.getElementById('po-xero-results-'+titleId); if(!box) return;
  try{
    const cache = await loadXeroPoCache();
    const mine = xpoRowsForTitle(t, cache.rows);
    const total = mine.reduce((s,r)=>s+r.qty,0);
    const lines = mine.map(r=>`<li><span class="d">${esc(xpoDate(r.date))}</span><span class="q">${r.qty.toLocaleString('en-GB')} copies</span><span class="route">${esc(r.printer||'—')}${r.sentTo?` <span class="to">&#8594; ${esc(r.sentTo)}</span>`:''}</span><span class="po">${xpoPoHtml(r)}</span></li>`).join('');
    box.innerHTML = `<label class="field-label">Print orders (Xero)</label>
      ${mine.length ? `<ul class="xpo-lines">${lines}</ul>` : `<div class="po-empty">No orders for this title since ${XPO_FIRST_PO}.</div>`}
      ${mine.length ? `<div class="xpo-total">Printed to date: ${total.toLocaleString('en-GB')} copies <span class="muted">· from Xero POs, ${XPO_FIRST_PO} on</span></div>` : ''}
      <div class="xpo-meta">${xpoSyncHtml(cache.lastSync)}<span>${xpoOldSheetLink()}</span></div>`;
    // Order count on the section header, as in the mockup.
    const hdr=document.querySelector(`[data-accord-header="${titleId}-poTracker"] .accord-label-group .accord-label`);
    if(hdr){
      let b=hdr.parentNode.querySelector('.accord-badge-count');
      if(!b){ b=document.createElement('span'); b.className='accord-badge-count'; hdr.after(b); }
      b.textContent = mine.length ? `${mine.length} order${mine.length===1?'':'s'}` : '';
      b.hidden = !mine.length;
    }
  }catch(e){
    box.innerHTML = `<label class="field-label">Print orders (Xero)</label><div class="po-empty">Could not load orders from the BPH Xero Cache: ${esc(e.message)} <button class="btn btn-sm" onclick="loadXeroPoBoxFor('${titleId}')">Retry</button></div><div class="xpo-meta"><span>${xpoOldSheetLink()}</span></div>`;
    if(isAuthFailure(e)) showReconnect('Xero order lookup failed: signed out / token expired. Click Reconnect, then use Retry on the section.', true);
    console.error(e);
  }
}

// Round 47 (2026-09-07) — best-effort lookup of a title's own tab in the
// Printer_Quotes_Per_Title_Complete workbook (one-tab-per-title convention),
// used to deep-link the Print Estimates button straight to that tab rather
// than the workbook root. getSheetGid() (above) already exists for this
// kind of lookup, but it only does an EXACT tab-name match — fine for the
// row-delete use it was built for, not good enough here since tab names are
// sometimes a shortened version of the full title (e.g. "Weird Scenes" for
// "Weird Scenes Inside the Canyon" — confirmed live in David's approved
// mockup). So: try getSheetGid's exact match first (cheap, covers the
// common case where the tab name IS the full title), then fall back to a
// case-insensitive substring match against the workbook's full tab list
// (cached per session in poTabGidCache, see getEstimatesTabList) in either
// direction. Returns null — never a guess — when nothing matches, so the
// caller falls back to the workbook root link instead of risking a link to
// the wrong title's tab.
async function getEstimatesTabList(){
  if(poTabGidCache) return poTabGidCache;
  return withAuthRetry(async ()=>{
    const url = SHEETS_API+CFG.PO_TRACKER_SHEET_ID+'?fields='+encodeURIComponent('sheets.properties(sheetId,title)');
    const resp = await fetch(url, { headers: await authHeaders() });
    if(resp.status===401) throw new AuthExpiredError('Sheets metadata GET 401 on Print Estimates tab list');
    if(!resp.ok){
      const body = await resp.text().catch(()=>'');
      throw new Error('Sheets metadata GET '+resp.status+': '+body.slice(0,300));
    }
    const j = await resp.json();
    poTabGidCache = (j.sheets||[]).map(s=>s.properties);
    return poTabGidCache;
  });
}
async function findEstimatesTabGid(titleText){
  const needle=(titleText||'').trim();
  if(!needle) return null;
  try{
    const exact = await getSheetGid(CFG.PO_TRACKER_SHEET_ID, needle);
    if(exact!=null) return exact;
  }catch(e){ /* no tab named exactly this — fall through to the fuzzy match below */ }
  try{
    const tabs = await getEstimatesTabList();
    const needleLower = needle.toLowerCase();
    const hit = tabs.find(p=>{
      const tabName=(p.title||'').toLowerCase().trim();
      return tabName && (needleLower.includes(tabName) || tabName.includes(needleLower));
    });
    return hit ? hit.sheetId : null;
  }catch(e){
    console.error('Print Estimates tab lookup failed, falling back to workbook root link:', e);
    return null;
  }
}

// Round 47 (2026-09-07) — replaces the old embedded "Matching Print
// Estimates" table entirely, per David's approved mockup
// (_mockups/po_tracker_estimates_link_mockup_2026-09-07.html, rev 5:
// "estimates are a pre-purchase comparison tool, not a record of what
// actually happened, so they no longer belong mixed into this box at all").
// Now just a clean link out, deep-linked to this title's own tab where a
// match can be found (see findEstimatesTabGid above).
async function loadPrintEstimatesFor(titleId){
  const t=getTitle(titleId);if(!t)return;
  const container=document.getElementById('po-tracker-results-'+titleId);
  if(!container)return;
  if(devMode){ container.innerHTML=`<label class="field-label">Print Estimates</label><div class="po-empty">Dev preview mode — PO tracker data isn't fetched (no live sign-in).</div>`; return; }
  const key=(t.commercial.isbnPbk||t.commercial.isbnHbk||'').trim();
  const override=(t.poTrackerTitleOverride||'').trim();
  const titleText = override || t.title || '';
  if(!key && !titleText){ container.innerHTML=`<label class="field-label">Print Estimates</label><div class="po-empty">No ISBN, manual override, or title set — nothing to link to yet.</div>`; return; }
  try{
    const gid = await findEstimatesTabGid(titleText);
    const url = 'https://docs.google.com/spreadsheets/d/'+esc(CFG.PO_TRACKER_SHEET_ID)+'/edit'+(gid!=null?('?gid='+gid+'#gid='+gid):'');
    const tabNote = gid!=null
      ? 'Opens directly to this title\'s own tab in the workbook.'
      : 'No matching tab found for this title in the workbook — opening the workbook root instead (best-effort tab match by title name, not a guaranteed link).';
    container.innerHTML = `<label class="field-label">Print Estimates</label>
      <div class="estimates-link-block">
        <div class="estimates-link-copy">
          <b>Printer_Quotes_Per_Title_Complete</b> follows a one-tab-per-title convention. ${esc(tabNote)}
          <div class="estimates-link-meta">Estimates are a pre-purchase comparison tool, not a record of what actually happened — see the PO &amp; Invoice Tracker below for real orders.</div>
        </div>
        <a class="estimates-open-btn" href="${url}" target="_blank" rel="noopener">Open Print Estimates for this title &#8599;</a>
      </div>`;
  }catch(e){
    // 2026-08-16 — a plain "Retry" button, not just "reopen this section":
    // the once-per-title-per-session load gate (poTrackerLoadedFor, set at
    // open time regardless of outcome) means toggling the accordion closed
    // and open again does NOT actually re-trigger the fetch after a
    // failure — only a direct call to this function does.
    container.innerHTML = `<label class="field-label">Print Estimates</label><div class="po-empty">Could not load print-estimate link: `+esc(e.message)+` <button class="btn btn-sm" onclick="loadPrintEstimatesFor('`+titleId+`')">Retry</button></div>`+printEstimateOpenLink();
    // Surface the same site-wide Reconnect banner every other auth failure
    // already uses (saveTitle/saveIsbn/loadAllData) — was previously the
    // one auth-failure path in the app that didn't do this.
    if(isAuthFailure(e)) showReconnect('Print-estimate lookup failed: signed out / token expired. Click Reconnect, then use Retry on the section.', true);
    console.error(e);
  }
}
function printEstimateOpenLink(){
  return `<p style="margin-top:8px"><a href="https://docs.google.com/spreadsheets/d/${esc(CFG.PO_TRACKER_SHEET_ID)}/edit" target="_blank" rel="noopener">Open full print-estimate tracker &#8599;</a></p>`;
}

// New (item 29) — best-effort read-only pull from the separate "PO &
// Invoice Tracker - Headpress" Sheet. That Sheet has no title/ISBN column,
// so this matches the title's own name (case-insensitive substring) against
// the Tracker tab's free-text Notes column — deliberately labelled
// "best-effort" in the UI rather than presented as a guaranteed join.
let poInvoiceRowsCache = null;
// Round 46 (2026-09-07) — fixes David's "$$7,019.47" report on the Round 45
// contrast/width pass. Root cause: the Amount column was built by blindly
// concatenating Tracker columns E (Currency, a bare £/$ dropdown value) and
// F (Invoice Amount) — `${esc(r[4])}${esc(r[5])}`. The Tracker sheet's own
// Apps Script onEdit trigger auto-formats Invoice Amount cells with their
// currency symbol already baked in (confirmed via the £574.00 Biddles rows
// rendering correctly — Currency there reads as blank/unset since £ is the
// sheet's default and the dropdown never actually wrote into the cell, so
// blank-Currency + "£574.00" happened to look right by accident). Once a
// row's Currency cell *is* explicitly set (e.g. "$" picked for a USD
// supplier like IBI), Invoice Amount already reads "$7,019.47" on its own —
// concatenating "$" + "$7,019.47" doubles it. Fix: only prepend the
// Currency column's symbol when Amount doesn't already start with one, so
// this can't double up in either currency no matter which column carries
// the symbol.
// Round 47 (2026-09-07) — bug fix (David flagged during mockup work): when
// Amount is blank this previously returned the bare Currency symbol alone
// (e.g. just "£"), which rendered as a stray floating symbol in the table.
// Now returns '' when there's no real amount — callers show "—" instead.
function fmtTrackerAmount(currencyRaw, amountRaw){
  const cur = (currencyRaw||'').toString().trim();
  const amt = (amountRaw||'').toString().trim();
  if(!amt) return '';
  if(/^[£$€]/.test(amt)) return amt; // Amount already carries its own symbol — trust it, ignore Currency to avoid doubling
  if(/^[£$€]/.test(cur)) return cur+amt; // Amount is a bare number — prepend Currency's symbol
  return amt; // neither side has a symbol — show the raw value rather than guess one
}
// Round 47 bug fix (David flagged during mockup work): the previous pill
// logic matched "paid" as a plain substring, so "Unpaid" (which CONTAINS
// "paid") rendered the green settled-invoice pill instead of amber. Now
// checks unpaid/partial first, before paid.
function statusPillClass(status){
  const s=(status||'').toString().toLowerCase();
  if(/unpaid|partial/.test(s)) return 'po-status-ordered';
  if(/paid/.test(s)) return 'po-status-paid';
  if(/ordered/.test(s)) return 'po-status-ordered';
  return 'po-status-other';
}

// Long-form date display ("2026 Sep 04") — same style David asked for on
// the Turnaround remittance feature (formatLogDate() in Project Build/PKA
// Dashboard/index.html, requested 2026-09-06). Replicated here rather than
// shared — that lives in a separate standalone app with no module/build
// system linking the two. One real difference from the original: that
// helper assumes ISO (YYYY-MM-DD) input because its source data is already
// stored that way. This Sheet is read via the Sheets values.get API with no
// dateTimeRenderOption override, so a date cell comes back as its
// FORMATTED_VALUE — a locale-formatted string straight off the cell, not
// necessarily ISO — so this version tries the ISO shape first, then falls
// back to the browser's native Date parser, then gives up and shows the
// raw sheet value rather than guessing.
const LOGFORM_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function formatLogDate(raw){
  const s=(raw||'').toString().trim();
  if(!s) return '&mdash;';
  const iso=/^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if(iso){
    const mon=LOGFORM_MONTHS[parseInt(iso[2],10)-1];
    if(mon) return iso[1]+' '+mon+' '+parseInt(iso[3],10);
  }
  const d=new Date(s);
  if(!isNaN(d.getTime())) return d.getFullYear()+' '+LOGFORM_MONTHS[d.getMonth()]+' '+d.getDate();
  return esc(s);
}
// Sortable Date object (or null) from the same raw cell value formatLogDate()
// formats for display — used only for the newest-date-first sort.
function parseTrackerDate(raw){
  const s=(raw||'').toString().trim();
  if(!s) return null;
  const iso=/^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if(iso) return new Date(parseInt(iso[1],10),parseInt(iso[2],10)-1,parseInt(iso[3],10));
  const d=new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
// Best-effort fallback date for standalone-PO rows with no Date Recv'd yet
// (expected, not a gap — see the po-source-label note below: a receipt date
// only exists once the order actually arrives): looks for "sent <date>" in
// the row's own free-text Notes, e.g. "Sent 2026 Sep 04 to Biddles…" or
// "Purchase order sent 2026 Jul 01 (PO No …)". Free text is inherently
// inconsistent — this is a best-effort regex, not a guaranteed parse; a row
// where it finds nothing simply sorts to the bottom rather than showing a
// wrong date.
function parseNotesSentDate(notesText){
  const s=(notesText||'').toString();
  const m=/\bsent\b[^0-9]{0,15}(\d{4}\s+[A-Za-z]{3,9}\s+\d{1,2}|\d{4}-\d{1,2}-\d{1,2}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})/i.exec(s);
  if(!m) return null;
  const d=new Date(m[1]);
  return isNaN(d.getTime()) ? null : d;
}

// Round 47 (2026-09-07) — best-effort Qty Ordered extraction straight from a
// Tracker row's free-text Notes column. There's no structured "Items table"
// available to this app via the Sheets API for the numbered PO Template —
// that structured quantity data lives inside the individual PO Template
// FILE itself (a separate Google Doc/Sheet per PO), which this app has no
// programmatic access to — so this only ever parses the same Notes text
// already pulled for the Notes column. Deliberately conservative: a
// multi-title PO's Notes often names several titles each with their own
// quantity (e.g. "200 copies of JACKsploitation! … also covering Last Orgy
// By the Cemetery x300"), so this only returns a number when it can tie a
// quantity specifically to THIS title's own name — no generic "first number
// in the Notes" fallback, since that risks silently attaching the wrong
// title's quantity to this row. Genuinely a data-quality ceiling, not a
// bug: rows this can't confidently parse show a blank Qty Ordered cell
// rather than a guessed number.
function parseQtyOrderedForTitle(notesText, titleText){
  const notes=(notesText||'').toString();
  const title=(titleText||'').toString().trim();
  if(!notes || !title) return null;
  const t_=title.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  let m;
  m=new RegExp('([\\d,]+)\\s*copies\\s*of\\s*'+t_,'i').exec(notes); if(m) return m[1];
  // Round 50 (2026-09-07) — the live Tracker's real Notes text almost always
  // writes "TITLE (ISBN) xNNN", not "TITLE xNNN" — confirmed against the
  // actual Sheet content (e.g. "Pink Tsunami (978-1-915316-41-7) x200"),
  // which the old immediate-adjacency version of this regex never matched,
  // one of the two real causes behind the badly-wrong "400 books" total
  // (see buildAllOrderRows()'s Round 50 comment for the other — blank rows
  // inflating the ORDER count; this one under-counts the BOOK total).
  // Bounded to 40 non-period chars, same [^.]{0,N} guard the "copies"
  // pattern below already uses, so a multi-title Notes string (several
  // titles each with their own "(ISBN) xNNN") still pairs each title with
  // its OWN nearby quantity rather than drifting onto a different title's
  // number further down the sentence.
  m=new RegExp(t_+'[^.]{0,40}?\\s*x\\s*([\\d,]+)','i').exec(notes); if(m) return m[1];
  m=new RegExp(t_+'[^.]{0,60}?([\\d,]+)\\s*copies','i').exec(notes); if(m) return m[1];
  return null;
}
// Generic (not title-anchored) "actually invoiced" quantity — used only as
// the invoice-side half of a merged row's variance note, where the row is
// already known (via the shared PO Reference join, see loadPoInvoiceTrackerFor)
// to be about this specific title, so there's no multi-title ambiguity to
// guard against here the way there is in parseQtyOrderedForTitle above.
function parseInvoiceQtyVariance(notesText){
  const notes=(notesText||'').toString();
  const m=/([\d,]+)\s*copies\s*(?:actually\s*)?invoiced/i.exec(notes);
  return m ? m[1] : null;
}

async function loadPoInvoiceTrackerFor(titleId){
  const t=getTitle(titleId);if(!t)return;
  const container=document.getElementById('po-invoice-results-'+titleId);
  if(!container)return;
  const label = `<div class="po-source-label">Matching POs / Invoices — best-effort match by title name — sorted newest date first (Date Recv'd where present, otherwise the PO-sent date stated in that row's own Notes). A confirmed-matched PO + Invoice pair (same PO Reference) renders as one merged row, not two separate summable rows.</div>`;
  if(devMode){ container.innerHTML=label+'<div class="po-empty">Dev preview mode — not fetched (no live sign-in).</div>'; return; }
  if(!CFG.PO_INVOICE_TRACKER_SHEET_ID){ container.innerHTML=''; return; }
  const titleNeedle=(t.title||'').trim().toLowerCase();
  if(!titleNeedle){ container.innerHTML=''; return; }
  try{
    if(!poInvoiceRowsCache){
      poInvoiceRowsCache = await sheetsGet(CFG.PO_INVOICE_TRACKER_SHEET_ID, "Tracker!A2:M1000");
    }
    const matches = poInvoiceRowsCache.filter(r=>{
      const notes=(r[11]||'').toString().toLowerCase();
      return notes.indexOf(titleNeedle)!==-1;
    });
    if(!matches.length){
      container.innerHTML=label+'<div class="po-empty">No rows in the Tracker tab mention this title by name in their Notes — this is a best-effort text match, not a guaranteed link, so absence here doesn\'t mean nothing exists.</div>'+poInvoiceOpenLink();
      return;
    }

    // Round 47 (2026-09-07) — merge a confirmed PO+Invoice pair into one
    // row. A row counts as an "invoice row" when it has an Invoice # (col C
    // / r[2]); a row with no Invoice # is a standalone PO commitment. Two
    // rows are a confirmed match when they share the same non-blank PO
    // Reference (col D / r[3]) — that column exists specifically to link an
    // invoice back to the PO that generated it, so this is a real join key
    // read straight from the sheet, not a text guess.
    const poOnly = matches.filter(r=>!(r[2]||'').toString().trim());
    const invoiceRows = matches.filter(r=>(r[2]||'').toString().trim());
    const usedPo = new Set(); const usedInv = new Set();
    const merged = [];
    invoiceRows.forEach((inv,ii)=>{
      const invRef=(inv[3]||'').toString().trim().toLowerCase();
      if(!invRef) return;
      const poIdx = poOnly.findIndex((p,pi)=>!usedPo.has(pi) && (p[3]||'').toString().trim().toLowerCase()===invRef);
      if(poIdx!==-1){ merged.push({po:poOnly[poIdx], inv}); usedPo.add(poIdx); usedInv.add(ii); }
    });
    const standalonePo = poOnly.filter((p,pi)=>!usedPo.has(pi));
    const standaloneInv = invoiceRows.filter((inv,ii)=>!usedInv.has(ii));

    // Regression fix (David flagged 2026-09-07 reviewing the live
    // JACKsploitation! page after Round 47): the PO Reference value (col D
    // / r[3] — the dropdown-validated "PO-0001" style number for numbered-
    // template POs) was already being read off every row for the merge-join
    // above, but was never actually surfaced back to the row objects for
    // display — it went in as a join key and came out nowhere. Restoring it
    // here as its own column (see rows.map below), and — where practically
    // achievable — as a real clickable link straight to that row in the
    // live Tracker sheet, not just plain text.
    //
    // Link target chosen deliberately: the filed PO PDF under David's local
    // `D:\ADMIN\POs and Invoices - Headpress\` folder was considered but
    // ruled out — this site is hosted on GitHub Pages and a `file://`
    // path to a machine-specific local drive isn't resolvable/clickable
    // from that context (no web server can serve or even verify a local
    // Windows path exists), so it would silently fail on any device other
    // than the one it was typed on. The Tracker sheet itself IS a genuine
    // clickable web link, and Google Sheets supports a `#gid=<tab>&range=
    // A<row>` URL fragment that opens straight to (and highlights) that
    // exact row — so that's the real hyperlink target used below.
    // getSheetGid() already caches its own lookups (_sheetGidCache) so this
    // costs nothing extra on repeat opens. If the gid lookup fails for any
    // reason (offline, permissions, tab renamed), this falls back to a
    // plain unlinked PO Reference number rather than blocking the whole
    // section — per David's "if a tough call, simply the number will do".
    let trackerGid = null;
    try{ trackerGid = await getSheetGid(CFG.PO_INVOICE_TRACKER_SHEET_ID, 'Tracker'); }
    catch(e){ trackerGid = null; }
    const trackerRowNum = r => { const idx = poInvoiceRowsCache.indexOf(r); return idx===-1 ? null : idx+2; };
    const poRefLink = (poRef, sourceRow) => {
      if(!poRef) return '&mdash;';
      if(trackerGid==null) return esc(poRef);
      const rowNum = trackerRowNum(sourceRow);
      if(rowNum==null) return esc(poRef);
      const url = `https://docs.google.com/spreadsheets/d/${esc(CFG.PO_INVOICE_TRACKER_SHEET_ID)}/edit#gid=${trackerGid}&range=A${rowNum}`;
      return `<a href="${url}" target="_blank" rel="noopener">${esc(poRef)}</a>`;
    };

    const titleText = t.title||'';
    const built = [];

    merged.forEach(({po,inv})=>{
      const dateRaw = (inv[0]||'').toString().trim() || (po[0]||'').toString().trim();
      const poNotes=(po[11]||'').toString(); const invNotes=(inv[11]||'').toString();
      const sortDate = parseTrackerDate(dateRaw) || parseNotesSentDate(poNotes) || parseNotesSentDate(invNotes);
      const poQty = parseQtyOrderedForTitle(poNotes, titleText);
      const invQty = parseQtyOrderedForTitle(invNotes, titleText) || parseInvoiceQtyVariance(invNotes);
      let qtyHtml=null;
      if(poQty) qtyHtml = esc(poQty) + (invQty && invQty!==poQty ? `<span class="qty-variance">(invoice: ${esc(invQty)})</span>` : '');
      else if(invQty) qtyHtml = esc(invQty);
      const amtDisplay = fmtTrackerAmount(inv[4],inv[5]);
      const isUSD = /^\$/.test((amtDisplay||'').trim()) || /^\$/.test((inv[4]||'').toString().trim());
      let notesHtml = `<b>Merged PO + Invoice — one real order.</b> ${esc(poNotes)}`;
      if(invNotes && invNotes.trim()!==poNotes.trim()) notesHtml += ` ${esc(invNotes)}`;
      if(isUSD && amtDisplay) notesHtml += ` <span class="usd-secondary">(USD: ${esc(amtDisplay)})</span> — no GBP figure recorded in the Tracker for this row; Amount column shows the real USD figure on file.`;
      const poRef=(po[3]||inv[3]||'').toString().trim();
      built.push({ sortDate, dateRaw, supplier: cleanSupplierName(inv[1]||po[1]||''), invoiceNum: inv[2]||'', poRefHtml: poRefLink(poRef, po), amtDisplay, isUSD, status:(inv[9]||'').toString(), qtyHtml, notesHtml });
    });
    standalonePo.forEach(p=>{
      const notes=(p[11]||'').toString();
      const qty = parseQtyOrderedForTitle(notes, titleText);
      const poRef=(p[3]||'').toString().trim();
      built.push({ sortDate: parseTrackerDate(p[0]) || parseNotesSentDate(notes), dateRaw: p[0], supplier: cleanSupplierName(p[1]||''), invoiceNum:'', poRefHtml: poRefLink(poRef, p), amtDisplay: fmtTrackerAmount(p[4],p[5]), isUSD: /^\$/.test((p[4]||'').toString().trim()), status:(p[9]||'').toString(), qtyHtml: qty?esc(qty):null, notesHtml: esc(notes) });
    });
    standaloneInv.forEach(inv=>{
      const notes=(inv[11]||'').toString();
      const qty = parseQtyOrderedForTitle(notes, titleText);
      const amtDisplay = fmtTrackerAmount(inv[4],inv[5]);
      const isUSD = /^\$/.test((amtDisplay||'').trim()) || /^\$/.test((inv[4]||'').toString().trim());
      let notesHtml = esc(notes);
      if(isUSD && amtDisplay) notesHtml += ` <span class="usd-secondary">(USD: ${esc(amtDisplay)})</span> — no GBP figure recorded in the Tracker for this row.`;
      const poRef=(inv[3]||'').toString().trim();
      built.push({ sortDate: parseTrackerDate(inv[0]) || parseNotesSentDate(notes), dateRaw: inv[0], supplier: cleanSupplierName(inv[1]||''), invoiceNum: inv[2]||'', poRefHtml: poRefLink(poRef, inv), amtDisplay, isUSD, status:(inv[9]||'').toString(), qtyHtml: qty?esc(qty):null, notesHtml });
    });

    // Newest-date-first; rows with no resolvable date (neither a parseable
    // Date Recv'd nor a Notes-stated PO-sent date) sort last rather than
    // being guessed at.
    built.sort((a,b)=>{
      if(a.sortDate && b.sortDate) return b.sortDate - a.sortDate;
      if(a.sortDate) return -1;
      if(b.sortDate) return 1;
      return 0;
    });

    const rows = built.map(row=>{
      const pillCls = statusPillClass(row.status);
      const dateDisplay = row.dateRaw ? formatLogDate(row.dateRaw) : '&mdash;';
      const qtyCell = row.qtyHtml ? `<td class="qty-ordered">${row.qtyHtml}</td>` : `<td class="qty-ordered qty-blank">&mdash;</td>`;
      const amtCell = esc(row.amtDisplay||'—') + (row.isUSD ? '<span class="amount-placeholder-flag">USD — no GBP figure recorded for this row yet</span>' : '');
      return `<tr>
        <td>${dateDisplay}</td>
        <td class="po-supplier">${esc(row.supplier)}</td>
        <td>${esc(row.invoiceNum||'—')}</td>
        <td class="po-ref">${row.poRefHtml}</td>
        <td>${amtCell}</td>
        <td><span class="po-status-pill ${pillCls}">${esc(row.status||'—')}</span></td>
        ${qtyCell}
        <td>${row.notesHtml}</td>
      </tr>`;
    }).join('');
    // colgroup + .po-table-invoices (table-layout:fixed, see CSS) keeps
    // these percentages stable rather than auto-layout's shrink-to-content
    // squeeze — carried over from the approved mockup's column widths. PO
    // Reference column added back in on the regression fix above (was
    // never a visible column even before Round 47 — see that comment).
    const colgroup = '<colgroup><col style="width:8%"><col style="width:11%"><col style="width:8%"><col style="width:9%"><col style="width:7%"><col style="width:8%"><col style="width:8%"><col style="width:41%"></colgroup>';
    container.innerHTML = label+`<table class="po-table po-table-invoices">${colgroup}<thead><tr><th>Date Recv'd</th><th>Supplier</th><th>Invoice #</th><th>PO Reference</th><th>Amount</th><th>Status</th><th>Qty Ordered</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table>`+poInvoiceOpenLink();
  }catch(e){
    // Same real-Retry fix as loadPrintEstimatesFor above — the once-per-
    // session load gate means "reopen the section" alone wouldn't re-fetch.
    container.innerHTML=label+'<div class="po-empty">Could not load PO &amp; Invoice Tracker data: '+esc(e.message)+' <button class="btn btn-sm" onclick="loadPoInvoiceTrackerFor(\''+titleId+'\')">Retry</button></div>'+poInvoiceOpenLink();
    if(isAuthFailure(e)) showReconnect('PO & Invoice Tracker lookup failed: signed out / token expired. Click Reconnect, then use Retry on the section.', true);
    console.error(e);
  }
}
function poInvoiceOpenLink(){
  return `<p style="margin-top:8px"><a href="https://docs.google.com/spreadsheets/d/${esc(CFG.PO_INVOICE_TRACKER_SHEET_ID)}/edit" target="_blank" rel="noopener">Open full PO &amp; Invoice Tracker &#8599;</a></p>`;
}

// ── ORDER TRACKER (Round 49, 2026-09-07) ──────────────────────────────────
// Standalone "every order across every title" page, built from David's
// approved mockup (_mockups/all_orders_page_sidebar_mockup_2026-09-07.html,
// "This mockup is spot-on. let's make it live."). Reuses the exact same PO
// & Invoice Tracker Sheet, the same poInvoiceRowsCache (fetched once,
// shared with the per-title PO Tracker box above — opening a title detail
// page first means this view doesn't re-fetch), and the same merged-row /
// qty-parsing / date / amount / PO-Reference-link helpers defined above
// rather than re-deriving any of it.
//
// allOrderRowsCache holds the fully BUILT (merged + broken-out-by-title)
// row list, computed once from poInvoiceRowsCache and cached for the rest
// of the session — filtering/sorting below runs against this cached array,
// never re-fetching or re-merging on every filter change.
let allOrderRowsCache = null;
let otTrackerGid = null;
let otFilters = { titles: new Set(), suppliers: new Set(), dateFrom: '', dateTo: '' };

// ── ORDER TRACKER, Xero (Round 89, 2026-10-23) ───────────────────────────
// David's approved mockup (Owners Inbox "BPH - PO Tracker Mockup - Mia Chen -
// 2026-10-22", "Good to go" 22-10). Every print run from the BPH Xero Cache,
// newest first. 5 columns: Date · Title · Qty · Printer · Sent to. PO number
// + Ordered/Billed tag sit under the title (links to Xero for prices/bills).
// One Title picker (type to pick, "All titles" clears, remembered on this
// device). Footer: copies for what's shown. No prices anywhere.
const OT_PICK_KEY = 'bph-ot-title';
function otGetPick(){ try{ return localStorage.getItem(OT_PICK_KEY)||''; }catch(e){ return ''; } }
function otSetPick(v){ try{ v ? localStorage.setItem(OT_PICK_KEY,v) : localStorage.removeItem(OT_PICK_KEY); }catch(e){} }
function renderOrderTracker(){
  const main=document.getElementById('main');
  main.innerHTML = `
    <div class="xot-wrap">
      <div class="xot-head">
        <div><h1>Order Tracker</h1><div class="xot-sub">Every print run, newest first. Click a PO number for prices and bills in Xero.</div></div>
        <div class="xot-picker">
          <label for="xot-pick">Title</label>
          <input id="xot-pick" list="xot-titles" placeholder="All titles — type to pick a book" autocomplete="off" value="${esc(otGetPick())}" oninput="otApply()">
          <datalist id="xot-titles"></datalist>
          <button type="button" onclick="otClearPick()">All titles</button>
        </div>
      </div>
      <div class="xot-card">
        <div class="xot-row xot-th"><span>Date</span><span>Title</span><span class="qty">Qty</span><span>Printer</span><span>Sent to</span></div>
        <div id="xot-rows"><div class="xot-none">Loading orders from Xero…</div></div>
        <div class="xot-foot"><span id="xot-foot-l"></span><span class="muted" id="xot-foot-r"></span></div>
      </div>
      <div class="xot-meta" id="xot-meta"></div>
    </div>`;
  loadXeroPoCache().then(cache=>{
    if(!document.getElementById('xot-rows')) return; // navigated away while loading
    const names=[...new Set(cache.rows.map(r=>r.title).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
    document.getElementById('xot-titles').innerHTML = names.map(n=>`<option value="${esc(n)}">`).join('');
    document.getElementById('xot-meta').innerHTML = `${xpoSyncHtml(cache.lastSync)}<span>${xpoOldSheetLink()}</span>`;
    otApply();
  }).catch(e=>{
    const el=document.getElementById('xot-rows'); if(!el) return;
    el.innerHTML = `<div class="xot-none">Could not load orders from the BPH Xero Cache: ${esc(e.message)} <button class="btn btn-sm" onclick="xeroPoCache=null;renderOrderTracker()">Retry</button></div>`;
    document.getElementById('xot-meta').innerHTML = `<span>${xpoOldSheetLink()}</span>`;
    if(isAuthFailure(e)) showReconnect('Order Tracker lookup failed: signed out / token expired. Click Reconnect, then use Retry.', true);
    console.error(e);
  });
}
function otClearPick(){ const i=document.getElementById('xot-pick'); if(i) i.value=''; otApply(); }
function otApply(){
  const el=document.getElementById('xot-rows'); if(!el || !xeroPoCache) return;
  const inp=document.getElementById('xot-pick');
  const v=(inp?inp.value:'').trim();
  const known = xeroPoCache.rows.some(r=>r.title===v);
  // Only remember / filter on a complete title; half-typed text shows everything.
  const pick = known ? v : '';
  if(known || !v) otSetPick(pick);
  const shown = xeroPoCache.rows.filter(r=>!pick || r.title===pick);
  el.innerHTML = shown.length ? shown.map(r=>{
    const t = xpoTitleForRow(r);
    const titleHtml = t ? `<a class="xot-title-link" href="#" onclick="gotoDetail('${esc(t.id)}');return false" title="Open this title in BPH">${esc(r.title)}</a>` : esc(r.title);
    return `<div class="xot-row"><span class="date">${esc(xpoDate(r.date))}</span><span class="title">${titleHtml}<span class="pono">${xpoPoHtml(r)}</span></span><span class="qty">${r.qty.toLocaleString('en-GB')}</span><span class="route"><span class="printer">${esc(r.printer||'—')}</span><span class="sent"><span class="arr"> &#8594; </span>${esc(r.sentTo||'—')}</span></span></div>`;
  }).join('') : `<div class="xot-none">${pick?`No orders for this title since ${XPO_FIRST_PO}.`:`No orders in Xero since ${XPO_FIRST_PO} yet.`}</div>`;
  const q = shown.reduce((s,r)=>s+r.qty,0);
  document.getElementById('xot-foot-l').textContent = (pick?'Printed to date: ':'Copies ordered: ')+q.toLocaleString('en-GB');
  document.getElementById('xot-foot-r').textContent = shown.length+(shown.length===1?' order':' orders')+' · '+XPO_FIRST_PO+' on';
}

// ── TO THE PRINTER (Round 91, 2026-10-28, David GO on Mia's mockup) ─────────
// Spec: Owners Inbox\_Files\BPH - To the Printer Mockup - Mia Chen - 2026-10-28\
// "BPH - To the Printer Mockup.html" (v2: eBook rows, 4 weeks on all printers).
// One row per title per territory: UK print, US print, eBook. Each row has four
// dated steps (print: Estimate · PO · Proof OK · Delivered; eBook: Files sent ·
// Conversion · Proof OK · Live), worked back from the street date with
// per-printer lead times (PrintSettings tab), replacing street −60 for the
// card ribbon. Per-title data = Titles!AS printJobs_json (new column, appended
// last, so older open tabs that write A:AR never touch it). PO numbers come
// from the BPH Xero Cache (territory inferred from Sent to / printer); a manual
// PO field covers orders before PO-0014 (PO-0001/0002, old PO tracker).
const PJ_TERRS = ['uk','us','ebook'];
const PJ_LABEL = {uk:'UK', us:'US', ebook:'eBook'};
const PJ_STEPS = {
  print: [['est','Estimate'],['po','PO'],['proof','Proof OK'],['deliv','Delivered']],
  ebook: [['files','Files sent'],['conv','Conversion'],['proof','Proof OK'],['live','Live']]
};
const PJ_DEFAULT_PRINTER = {uk:'Biddles', us:'IBI', ebook:''};
// David 28-10: "Say 4 weeks on all printers, sometimes it is slightly more, or
// less. Other info - correct." est/proof = days before PO / before proof OK;
// print = from proof OK; transit = to the warehouse (IBI +1 week freight).
const PRINT_LEAD_DEFAULTS = {
  'Biddles.est':7, 'Biddles.proof':7, 'Biddles.print':28, 'Biddles.transit':3,
  'IBI.est':7, 'IBI.proof':7, 'IBI.print':28, 'IBI.transit':7,
  'Other.est':7, 'Other.proof':7, 'Other.print':28, 'Other.transit':7,
  'whBuffer':45, 'xmasDays':14
};
let printLeads = Object.assign({}, PRINT_LEAD_DEFAULTS);
let printLeadsFromSheet = false;
function pjStep(o){ o=(o&&typeof o==='object')?o:{}; return Object.assign({}, o, {d:o.d||'', done:o.done===true, note:o.note||''}); }
function pjNormalize(raw){
  raw = (raw && typeof raw==='object') ? raw : {};
  const out = Object.assign({}, raw);
  ['uk','us'].forEach(k=>{
    const r = (raw[k] && typeof raw[k]==='object') ? raw[k] : {};
    const po = (r.po && typeof r.po==='object') ? r.po : {};
    out[k] = Object.assign({}, r, {
      printer: ('printer' in r) ? (r.printer||'') : PJ_DEFAULT_PRINTER[k],
      skip: r.skip===true, next: r.next||'',
      est: pjStep(r.est), proof: pjStep(r.proof),
      po: Object.assign({}, po, {no:po.no||'', d:po.d||'', qty:po.qty||'', note:po.note||''}),
      deliv: Object.assign(pjStep(r.deliv), {approx: !!(r.deliv&&r.deliv.approx)})
    });
  });
  const e = (raw.ebook && typeof raw.ebook==='object') ? raw.ebook : {};
  out.ebook = Object.assign({}, e, { by: e.by||'', skip: e.skip===true, next: e.next||'',
    files: pjStep(e.files), conv: pjStep(e.conv), proof: pjStep(e.proof), live: pjStep(e.live) });
  return out;
}
function pjOf(t){ if(!t.printJobs || !t.printJobs.uk) t.printJobs = pjNormalize(t.printJobs); return t.printJobs; }
function pjHasData(t){
  const j = pjOf(t);
  const stepHas = s => !!(s && (s.d || s.done || s.note));
  return ['uk','us'].some(k=>{ const r=j[k]; return stepHas(r.est)||stepHas(r.proof)||stepHas(r.deliv)||!!(r.po.no||r.po.d)||!!r.next; })
      || ['files','conv','proof','live'].some(s=>stepHas(j.ebook[s])) || !!j.ebook.next;
}
// Which titles the board (and the card ribbon) look at: anything with print
// data recorded, plus anything whose street date is no more than 30 days gone.
// Long-published back-catalogue titles with nothing recorded stay off.
function pjInScope(t){
  if(/cancel/i.test(t.status||'')) return false;
  if(pjHasData(t)) return true;
  const sd = t.dates && t.dates.streetDate; if(!sd) return false;
  const n = daysUntil(sd); return n!==null && n >= -30;
}
function pjLeadKey(printer){ if(/biddles/i.test(printer||'')) return 'Biddles'; if(/\bibi\b|integrated/i.test(printer||'')) return 'IBI'; return 'Other'; }
function pjLead(key, part){ const v = Number(printLeads[key+'.'+part]); return isFinite(v) ? v : PRINT_LEAD_DEFAULTS[key+'.'+part]; }
function pjD(iso){ const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(iso||''); return m ? new Date(+m[1], +m[2]-1, +m[3], 12) : null; }
function pjAdd(d,n){ const x=new Date(d.getTime()); x.setDate(x.getDate()+n); return x; }
function pjIso(d){ return d ? d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0') : ''; }
function pjDays(d){ if(!d) return null; const t=new Date(); t.setHours(12,0,0,0); return Math.round((d-t)/86400000); }
// "05-11" this year, "04-02-27" another year (UK DD-MM, per the house rule).
function pjDm(d){ if(!d) return '—'; const s=String(d.getDate()).padStart(2,'0')+'-'+String(d.getMonth()+1).padStart(2,'0'); return d.getFullYear()===new Date().getFullYear() ? s : s+'-'+String(d.getFullYear()).slice(2); }
// Worked back from street: warehouse by = street − whBuffer; proof OK by =
// warehouse − (print + transit); +xmasDays earlier if the print run overlaps
// the 21-12 → 04-01 shutdown; PO (files) by = proof − proof days; estimates by
// = PO − est days.
function pjPlan(street, leadKey){
  const sd = pjD(street); if(!sd) return null;
  const pr = pjLead(leadKey,'print'), tr = pjLead(leadKey,'transit');
  const wh = pjAdd(sd, -(Number(printLeads.whBuffer)||0));
  let proofBy = pjAdd(wh, -(pr+tr)); let xmas = false;
  const printEnd = pjAdd(proofBy, pr);
  for(const y of [proofBy.getFullYear()-1, proofBy.getFullYear()]){
    const a = new Date(y,11,21,12), b = new Date(y+1,0,4,12);
    if(proofBy < b && printEnd > a){ xmas = true; break; }
  }
  if(xmas) proofBy = pjAdd(proofBy, -(Number(printLeads.xmasDays)||0));
  const poBy = pjAdd(proofBy, -pjLead(leadKey,'proof'));
  const estBy = pjAdd(poBy, -pjLead(leadKey,'est'));
  return {street:sd, wh, proofBy, poBy, estBy, xmas};
}
// eBook: David 28-10 — the eBook is made from the print-ready files, so it
// uses the same lead and the same order-by / completion dates as the UK print
// line (files out by = UK PO by, proof OK by = UK proof by, live by = warehouse by).
function pjPlanFor(t, terr){
  const j = pjOf(t);
  const key = terr==='ebook' ? pjLeadKey(j.uk.printer||'Biddles') : pjLeadKey(j[terr].printer);
  return pjPlan(t.dates.streetDate, key);
}
// Territory of a Xero cache row: Sent to first (Turnaround = UK, SCB = US),
// then the printer (Biddles = UK; IBI and the US printers = US).
function pjRowTerr(r){
  const s = (r.sentTo||''), p = (r.printer||'');
  if(/turnaround|\(uk\)/i.test(s)) return 'uk';
  if(/\bscb\b|\(us\)/i.test(s)) return 'us';
  if(/biddles/i.test(p)) return 'uk';
  if(/\bibi\b|integrated|sheridan|lakeside|gaynor|marquis/i.test(p)) return 'us';
  return '';
}
// Effective PO for a print territory: Xero cache lines win; else the manual
// PO fields (orders before PO-0014). null = no PO. {pending:true} = the Xero
// cache hasn't answered yet and nothing manual is recorded (never alarms).
function pjPoFor(t, terr){
  if(terr==='ebook') return null;
  const j = pjOf(t)[terr];
  if(xeroPoCache){
    const mine = xpoRowsForTitle(t, xeroPoCache.rows).filter(r=>pjRowTerr(r)===terr);
    if(mine.length){
      const dates = mine.map(r=>r.date).filter(Boolean).sort();
      return {src:'xero', rows:mine, no:[...new Set(mine.map(r=>r.po))].join(' + '), d:dates[0]||'', qty:mine.reduce((s,r)=>s+r.qty,0)};
    }
  }
  if(j.po.no || j.po.d) return {src:'manual', no:j.po.no, d:j.po.d, qty:j.po.qty, note:j.po.note};
  if(!xeroPoCache) return {pending:true};
  return null;
}
const pjDone = s => !!(s && (s.d || s.done));
// Round 117 — every printing the title needs (UK / US not marked "not needed")
// has a PO or is delivered. A passed print date then reads "Print ordered".
function pjPrintOrdered(t){
  if(!t) return false;
  const j = pjOf(t), need = ['uk','us'].filter(k=>!j[k].skip);
  return need.length>0 && need.every(k=>{ if(pjDone(j[k].deliv)) return true; const po = pjPoFor(t,k); return !!po && !po.pending; });
}
// r = red (no PO / files not sent, and late or estimates due within 14 days),
// n = grey (not yet due, or eBook not recorded after street), a = amber
// (ordered / files sent, not delivered), g = green (delivered / live).
function pjState(t, terr){
  const j = pjOf(t)[terr], pl = pjPlanFor(t, terr);
  if(terr==='ebook'){
    if(pjDone(j.live)) return 'g';
    if(pjDone(j.files) || pjDone(j.conv) || pjDone(j.proof)) return 'a';
    if(!pl) return 'n';
    if(pjDays(pl.street) < 0) return 'n';
    return pjDays(pl.poBy) <= 14 ? 'r' : 'n';
  }
  if(pjDone(j.deliv)) return 'g';
  const po = pjPoFor(t, terr);
  if(po && !po.pending) return 'a';
  if(!pl) return 'n';
  if(po && po.pending) return 'n';
  return (pjDays(pl.poBy) < 0 || pjDays(pl.estBy) <= 14) ? 'r' : 'n';
}
const PJ_STATE_LBL = {
  print: {r:'Not ordered', n:'Not yet', a:'At printer', g:'Delivered'},
  ebook: {r:'Files not sent', n:'Not yet', a:'Converting', g:'Live'}
};
function pjStateLabel(t, terr, st){
  if(terr==='ebook' && st==='n'){ const pl=pjPlanFor(t,'ebook'); if(pl && pjDays(pl.street)<0 && !pjHasEbook(t)) return 'Not recorded'; }
  return PJ_STATE_LBL[terr==='ebook'?'ebook':'print'][st];
}
function pjHasEbook(t){ const e=pjOf(t).ebook; return ['files','conv','proof','live'].some(s=>pjDone(e[s])||e[s].note); }
// The card ribbon / title banner rule (David's brief, 28-10): fires ONLY when a
// print territory has no PO and is past its order-by date.
function pjLateTerritories(t){
  if(!pjInScope(t)) return [];
  const j = pjOf(t), out = [];
  ['uk','us'].forEach(k=>{
    if(j[k].skip || pjDone(j[k].deliv)) return;
    const po = pjPoFor(t,k); if(po) return; // ordered, or Xero not answered yet
    const pl = pjPlanFor(t,k); if(!pl) return;
    const n = pjDays(pl.poBy); if(n < 0) out.push({terr:k, days:-n, poBy:pl.poBy, printer:j[k].printer||PJ_DEFAULT_PRINTER[k]});
  });
  return out;
}
function pjBannerText(t){
  const late = pjLateTerritories(t); if(!late.length) return '';
  return late.map(l=>`${PJ_LABEL[l.terr]} not ordered: ${l.printer||'printer'} order was due ${pjDm(l.poBy)} (${l.days} day${l.days===1?'':'s'} late)`).join(' · ');
}

// ── PrintSettings tab (lead times), key/value rows ──
let printLeadsBase = {}; // Round 118 — lead times as read from the tab
function parseLeadRows(rows){ const o={}; (rows||[]).forEach(r=>{ const k=String(r[0]||'').trim(), v=Number(String(r[1]||'').trim()); if(k in PRINT_LEAD_DEFAULTS && isFinite(v) && String(r[1]).trim()!=='') o[k]=v; }); return o; }
function applyPrintRows(rows){ // rows = null when the tab could not be read
  printLeadsBase = parseLeadRows(rows);
  printLeads = Object.assign({}, PRINT_LEAD_DEFAULTS, printLeadsBase); printLeadsFromSheet = !!rows;
}
let pjSettingsTimer = null;
function pjSetLead(k, v){
  const n = parseInt(v,10); if(!(k in PRINT_LEAD_DEFAULTS) || isNaN(n) || n<0 || n>365) return;
  printLeads[k] = n;
  pjRenderBoardBody();
  if(devMode || !printLeadsFromSheet) return; // never create the tab from the browser
  clearTimeout(pjSettingsTimer);
  pjSettingsTimer = setTimeout(async ()=>{
    try{
      const keys = Object.keys(PRINT_LEAD_DEFAULTS); // one row per key, fixed order from A2
      // Round 118 — never write over lead times changed elsewhere since BPH read them.
      const there = parseLeadRows(await bphCheckRead('PrintSettings!A2:B60'));
      const moved = keys.filter(x=>there[x]!==printLeadsBase[x] && there[x]!==printLeads[x]);
      if(moved.length){ showReconnect('Lead times not saved: '+moved.join(', ')+' changed elsewhere since BPH read them. Your numbers are still on screen: note them, then reload BPH first.', false); return; }
      const sent = keys.map(x=>[x, String(printLeads[x])]);
      await sheetsPutRows(CFG.TITLES_SHEET_ID, 'PrintSettings!A2:B'+(keys.length+1), sent);
      printLeadsBase = parseLeadRows(sent);
      ctToast('Lead times saved.');
    }catch(e){ showReconnect('Lead times not saved: '+e.message, isAuthFailure(e)); }
  }, 800);
}
async function sheetsPutRows(spreadsheetId, range, rows){
  return withAuthRetry(async ()=>{
    const url = SHEETS_API+spreadsheetId+'/values/'+encodeURIComponent(range)+'?valueInputOption=RAW';
    const resp = await fetch(url, { method:'PUT', headers: Object.assign({'Content-Type':'application/json'}, await authHeaders()), body: JSON.stringify({ values:rows }) });
    if(!resp.ok){ const txt=await resp.text(); const err=new Error('Sheets PUT '+resp.status+': '+txt.slice(0,200)); err.status=resp.status; throw err; }
    return resp.json();
  });
}

// ── Board ──
let pjFilter = 'all', pjFoldDelivered = true, pjFoldLater = true, pjOpenRow = '';
let pjXeroErr = '';
let pjView = 'lines'; // Round 117 — 'lines' (the board) or 'orders' (All orders)
function gotoPrinter(openKey){ flushPendingSave(selectedId); view='printer'; if(openKey){ pjOpenRow=openKey; pjView='lines'; } render(); }
function pjSetView(v){ pjView = v==='orders' ? 'orders' : 'lines'; renderPrinterBoard(); }
function pjViewToggleHtml(){ return `<span class="pj-views">${[['lines','By line'],['orders','All orders']].map(([v,l])=>`<button type="button" class="${pjView===v?'on':''}" aria-pressed="${pjView===v}" onclick="pjSetView('${v}')">${l}</button>`).join('')}</span>`; }
// ── TRACKER TAB (Round 92, 2026-10-28, David: "Yes, but change the tab name
// from PRINT to TRACKER") — To the Printer, Progress Report and Order Tracker
// under one top tab, switched from a floating side menu (#trk-side, a sibling
// of #main like the All Titles filter sidebar). Each page and its goto*()
// function is unchanged, so old links (title page "Edit on To the Printer",
// Order Tracker title links, gotoReport/gotoCalendar callers) still land
// correctly. The tab reopens the page last used on this device.
const TRK_VIEWS = ['printer','report','ordertracker'];
const TRK_ITEMS = [
  {v:'printer', label:'To the Printer', sub:'Estimates, POs, proofs, delivery, all orders', go:'gotoPrinter()'},
  {v:'report', label:'Progress Report', sub:'Where every title stands', go:'gotoReport()'}
];
const TRK_LAST_KEY = 'bph-trk-last';
function gotoTracker(){
  let v=''; try{ v=localStorage.getItem(TRK_LAST_KEY)||''; }catch(e){}
  if(!TRK_VIEWS.includes(v)) v='printer';
  if(v==='printer') gotoPrinter(); else if(v==='report') gotoReport(); else gotoOrderTracker();
}
function trkRenderSide(show){
  const el=document.getElementById('trk-side'); if(!el) return;
  if(!show || isPopoutReport){ el.style.display='none'; return; }
  try{ localStorage.setItem(TRK_LAST_KEY, view); }catch(e){}
  // Red badge = To the Printer PRINT lines due or late (same count as its strip, Round 117).
  let red=0; try{ red=pjRows().filter(r=>r.st==='r' && r.terr!=='ebook').length; }catch(e){}
  el.innerHTML = '<div class="trk-side-h">Tracker</div>' + TRK_ITEMS.map(it=>
    `<a href="#" class="${view===it.v?'on':''}" onclick="${it.go};return false">${it.label}${it.v==='printer'&&red?`<span class="trk-badge" title="Print lines due or late">${red}</span>`:''}<small>${it.sub}</small></a>`).join('');
  el.style.display='flex';
}
function pjRows(){
  const out = [];
  data.titles.forEach(t=>{
    // Round 117 — a title the board would skip still shows each print line that
    // has a Xero PO (that line only; pjInScope and the late ribbon are unchanged).
    const full = pjInScope(t);
    if(!full && (/cancel/i.test(t.status||'') || !(xeroPoCache && xpoRowsForTitle(t, xeroPoCache.rows).length))) return;
    const j = pjOf(t);
    PJ_TERRS.forEach(k=>{
      if(j[k].skip) return;
      if(!full && (k==='ebook' || !pjPoFor(t,k))) return;
      const pl = pjPlanFor(t,k), st = pjState(t,k);
      const later = st==='n' && pl && pjDays(pl.estBy) > 90;
      out.push({t, terr:k, pl, st, later, key:t.id+'|'+k});
    });
  });
  const ord = {r:0, n:1, a:2, g:3};
  out.sort((a,b)=> (a.later-b.later) || (ord[a.st]-ord[b.st]) || ((a.pl?a.pl.poBy:Infinity)-(b.pl?b.pl.poBy:Infinity)) || a.t.title.localeCompare(b.t.title) || PJ_TERRS.indexOf(a.terr)-PJ_TERRS.indexOf(b.terr));
  return out;
}
function renderPrinterBoard(){
  if(pjView==='orders') return renderAllOrders();
  const main = document.getElementById('main');
  main.innerHTML = `<div class="pj-wrap">
    <div class="pj-head"><div><h1>To the Printer</h1>
      <div class="pj-sub">One row per title: UK print, US print and eBook, sorted by order-by date. Click a row to record a date. POs come from Xero (PO-0014 on); older POs are typed in.</div></div></div>
    <div class="pj-strip" id="pj-strip"></div>
    <div id="pj-week"></div>
    <div class="pj-toolbar">
      ${pjViewToggleHtml()}
      <span class="lbl">Show</span>
      ${['all','uk','us','ebook'].map(f=>`<button type="button" class="pj-chip${pjFilter===f?' on':''}" onclick="pjSetFilter('${f}')">${f==='all'?'All':PJ_LABEL[f]}</button>`).join('')}
      <span id="pj-xero-meta" class="pj-xero-meta"></span>
    </div>
    <div class="pj-board-scroll"><table class="pj-board"><thead><tr>
      <th>Title</th><th>Line</th><th>Order by</th><th>Estimate<span class="pj-th2">eBook: files sent</span></th><th>PO<span class="pj-th2">eBook: conversion</span></th><th>Proof OK</th><th>Delivered<span class="pj-th2">eBook: live</span></th><th>State</th><th>Next step</th>
    </tr></thead><tbody id="pj-rows"><tr><td colspan="9" class="pj-none">Loading orders from Xero…</td></tr></tbody></table></div>
    <p class="pj-legend">Red = no PO (eBook: files not sent) and the order is late, or estimates are due within 14 days. Grey = not due yet. Amber = ordered (eBook: files sent), not delivered. Green = delivered / live. eBook rows use the UK print line's dates.</p>
    <details class="pj-leads" id="pj-leads"><summary>Lead times (all printers 4 weeks print, editable)</summary><div id="pj-leads-body"></div></details>
  </div>`;
  pjRenderBoardBody();
  loadXeroPoCache().then(c=>{ pjXeroErr=''; if(view==='printer') pjRenderBoardBody(); })
    .catch(e=>{ pjXeroErr = e.message||String(e); if(view==='printer') pjRenderBoardBody(); if(isAuthFailure(e)) showReconnect('Xero order lookup failed: signed out / token expired. Click Reconnect.', true); });
}
function pjSetFilter(f){ pjFilter=f; document.querySelectorAll('.pj-chip').forEach(b=>b.classList.toggle('on', b.getAttribute('onclick')===`pjSetFilter('${f}')`)); pjRenderBoardBody(); }
function pjToggleFold(which){ if(which==='g') pjFoldDelivered=!pjFoldDelivered; else pjFoldLater=!pjFoldLater; pjRenderBoardBody(); }
function pjToggleRow(key){ pjOpenRow = pjOpenRow===key ? '' : key; pjRenderBoardBody(); }
const pjPlace = s => String(s||'').replace(/\s*\(.*?\)\s*/g,''); // "Turnaround (UK)" -> "Turnaround": the line already says UK / US
function pjStepCell(t, terr, sk, pl){
  const j = pjOf(t)[terr], s = j[sk];
  if(sk==='po' && terr!=='ebook'){
    const po = pjPoFor(t, terr), st = pjState(t, terr);
    if(po && po.pending) return `<td class="pj-step"><span class="d pj-miss">…</span><span class="s">checking Xero</span></td>`;
    if(!po) return `<td class="pj-step"><span class="d ${st==='r'?'pj-late':'pj-miss'}">No PO</span></td>`;
    // Round 117 — PO, Ordered/Billed, quantity and Sent to together; the order date shows once, under "Order by".
    const lines = po.src==='xero'
      ? po.rows.map(r=>`<span class="pj-poline"><span class="d pj-ok">${xpoPoHtml(r)}</span><span class="s">× ${r.qty.toLocaleString('en-GB')}${r.sentTo?' &#8594; '+esc(pjPlace(r.sentTo)):''}</span></span>`).join('')
      : `<span class="pj-poline"><span class="d pj-ok">${esc(po.no||'PO')}<span class="xpo-tag xpo-tag-typed">Typed in</span></span>${po.qty?`<span class="s">× ${esc(String(po.qty))}</span>`:''}</span>`;
    return `<td class="pj-step" onclick="if(event.target.closest('a'))event.stopPropagation()">${lines}</td>`;
  }
  if(!pjDone(s)) return `<td class="pj-step"><span class="d pj-miss">—</span>${s.note?`<span class="s">${esc(s.note)}</span>`:''}</td>`;
  const approx = sk==='deliv' && j.deliv.approx ? '~' : '';
  return `<td class="pj-step"><span class="d pj-ok">${s.d?approx+pjDm(pjD(s.d)):'done'}</span><span class="s">${s.d?'':'date not recorded'}${s.note?(s.d?'':' · ')+esc(s.note):''}</span></td>`;
}
function pjRowHtml(r){
  const {t, terr, pl, st} = r, j = pjOf(t)[terr];
  const isE = terr==='ebook';
  let orderBy = '<span class="d pj-miss">no street date</span>';
  if(pl){
    const n = pjDays(pl.poBy);
    const po = isE ? null : pjPoFor(t, terr);
    if(!isE && po && !po.pending) orderBy = `<span class="d">${po.d?'Ordered '+pjDm(pjD(po.d)):'Ordered'}</span><span class="s">was due ${pjDm(pl.poBy)}</span>`;
    else if(isE && st!=='r') orderBy = `<span class="d">${pjDm(pl.poBy)}</span><span class="s">files out by · live by ${pjDm(pl.wh)}</span>`;
    else orderBy = `<span class="d ${st==='r'?(n<0?'pj-late':'pj-due'):''}">${pjDm(pl.poBy)}</span><span class="s">${n<0?(-n)+' days late':'in '+n+' days'}${isE?' · files out by':' · est. by '+pjDm(pl.estBy)}${pl.xmas?' · incl. Xmas':''}</span>`;
  } else if(!isE){
    const po = pjPoFor(t, terr); // Round 117 — ordered but no street date
    if(po && !po.pending && po.d) orderBy = `<span class="d">Ordered ${pjDm(pjD(po.d))}</span><span class="s">no street date</span>`;
  }
  const steps = PJ_STEPS[isE?'ebook':'print'].map(([sk])=>pjStepCell(t, terr, sk, pl)).join('');
  const prn = isE ? (j.by||'Conversion') : (j.printer||'—');
  const open = pjOpenRow===r.key;
  return `<tr class="pj-row pj-${st}${open?' pj-open':''}" onclick="pjToggleRow('${esc(r.key)}')" title="Click to record dates">
    <td><a class="pj-title" href="#" onclick="event.stopPropagation();gotoDetail('${esc(t.id)}');return false" title="Open the title page">${esc(t.title)}</a><div class="pj-street">Street ${t.dates.streetDate?pjDm(pjD(t.dates.streetDate)):'—'}</div></td>
    <td><span class="pj-terr">${PJ_LABEL[terr]}</span><span class="pj-prn">${esc(prn)}</span></td>
    <td class="pj-step">${orderBy}</td>${steps}
    <td><span class="pj-pill pj-${st}">${esc(pjStateLabel(t,terr,st))}</span></td>
    <td class="pj-next">${esc(j.next||'')}</td></tr>${open?pjEditorHtml(r):''}`;
}
function pjEditorHtml(r){
  const {t, terr} = r, j = pjOf(t)[terr], isE = terr==='ebook', id = t.id;
  const f = (sk, label) => { const s=j[sk]; return `<div class="pj-ed-step"><label>${label}</label>
      <input type="date" value="${esc(s.d)}" onchange="pjSet('${id}','${terr}','${sk}','d',this.value)">
      <label class="pj-ed-chk"><input type="checkbox" ${s.done?'checked':''} onchange="pjSet('${id}','${terr}','${sk}','done',this.checked)"> done, date not known</label>
      ${sk==='deliv'?`<label class="pj-ed-chk"><input type="checkbox" ${j.deliv.approx?'checked':''} onchange="pjSet('${id}','${terr}','deliv','approx',this.checked)"> approx.</label>`:''}
      <input type="text" class="pj-ed-note" placeholder="Note" value="${esc(s.note)}" onchange="pjSet('${id}','${terr}','${sk}','note',this.value)"></div>`; };
  let po = '';
  if(!isE){
    const x = pjPoFor(t, terr);
    po = `<div class="pj-ed-step"><label>PO</label>
      ${x && x.src==='xero' ? `<div class="pj-ed-x">From Xero: ${esc(x.no)} × ${esc(String(x.qty))}${x.d?' · '+pjDm(pjD(x.d)):''}</div>` : ''}
      <input type="text" placeholder="PO no. (before PO-0014)" value="${esc(j.po.no)}" onchange="pjSet('${id}','${terr}','po','no',this.value)">
      <input type="date" value="${esc(j.po.d)}" onchange="pjSet('${id}','${terr}','po','d',this.value)">
      <input type="text" class="pj-ed-qty" placeholder="Qty" value="${esc(String(j.po.qty||''))}" onchange="pjSet('${id}','${terr}','po','qty',this.value)">
      <input type="text" class="pj-ed-note" placeholder="Note" value="${esc(j.po.note)}" onchange="pjSet('${id}','${terr}','po','note',this.value)"></div>`;
  }
  const steps = isE ? f('files','Files sent')+f('conv','Conversion')+f('proof','Proof OK')+f('live','Live')
                    : f('est','Estimate')+po+f('proof','Proof OK')+f('deliv','Delivered');
  return `<tr class="pj-ed-row"><td colspan="9" onclick="event.stopPropagation()"><div class="pj-ed">
    <div class="pj-ed-top">
      <label>${isE?'Converted by':'Printer'} <input type="text" value="${esc(isE?j.by:j.printer)}" placeholder="${isE?'e.g. who converts':'Biddles / IBI / …'}" onchange="pjSet('${id}','${terr}','','${isE?'by':'printer'}',this.value)"></label>
      <label class="pj-ed-next">Next step <input type="text" value="${esc(j.next)}" onchange="pjSet('${id}','${terr}','','next',this.value)"></label>
      <label class="pj-ed-chk"><input type="checkbox" ${j.skip?'checked':''} onchange="pjSet('${id}','${terr}','','skip',this.checked)"> not needed for this title</label>
    </div>
    <div class="pj-ed-steps">${steps}</div>
    <div class="pj-ed-foot">Saved to the title automatically. <button type="button" class="btn btn-sm" onclick="pjToggleRow('${esc(r.key)}')">Close</button></div>
  </div></td></tr>`;
}
function pjSet(titleId, terr, step, field, value){
  const t = getTitle(titleId); if(!t) return;
  const j = pjOf(t)[terr];
  const tgt = step ? j[step] : j;
  if(field==='done'||field==='approx'||field==='skip') tgt[field] = !!value;
  else tgt[field] = String(value==null?'':value).trim();
  debouncedSave(titleId);
  if(view==='printer'){ if(field==='skip' && value) pjOpenRow=''; pjRenderBoardBody(); }
  else if(view==='detail') pjFillDetail(titleId);
}
function pjRenderBoardBody(){
  const body = document.getElementById('pj-rows'); if(!body) return;
  const all = pjRows();
  const list = all.filter(r=>pjFilter==='all'||r.terr===pjFilter);
  // Round 117 — print lines are the big number; eBooks counted underneath.
  const count = (st, eb) => all.filter(r=>r.st===st && (r.terr==='ebook')===eb).length;
  const box = (st, label, elabel) => `<div class="pj-stat pj-${st}"><b>${count(st,false)}</b><span>${label}</span><em>eBooks: ${count(st,true)} ${elabel}</em></div>`;
  document.getElementById('pj-strip').innerHTML = box('r','Print: not ordered, due or late','files not sent') + box('n','Print: not yet due','not yet due')
    + box('a','Print: ordered, awaiting delivery','converting') + box('g','Print: delivered','live');
  // "This week": print lines with no PO whose estimates are due within 7 days
  // or already late; eBook lines red with files due within 7 days.
  const wk = all.filter(r=>r.pl && r.st==='r' && (r.terr==='ebook' ? pjDays(r.pl.poBy)<=7 : pjDays(r.pl.estBy)<=7)).map(r=>{
    const j = pjOf(r.t)[r.terr], prn = r.terr==='ebook' ? 'eBook' : (j.printer||'printer');
    let what, d;
    if(r.terr==='ebook'){ what='files'; d=r.pl.poBy; }
    else if(pjDone(j.est)){ what='order'; d=r.pl.poBy; }
    else { what='estimates'; d=r.pl.estBy; }
    const n = pjDays(d);
    const verb = what==='order' ? (n<0?'order was due':'order goes by') : (what==='files' ? (n<0?'files were due':'files go by') : (n<0?'estimates were due':'estimates go out by'));
    return `<li><b>${esc(r.t.title)} ${PJ_LABEL[r.terr]}</b> (${esc(prn)}): ${verb} ${pjDm(d)}${n<0?` (${-n} day${n===-1?'':'s'} late)`:''}</li>`;
  });
  document.getElementById('pj-week').innerHTML = `<div class="pj-week">${wk.length?`<b>Due this week or already late (${wk.length})</b><ul>${wk.join('')}</ul>`:'<b>Nothing due this week.</b>'}</div>`;
  let html = '', shownG = false, shownL = false;
  const nG = list.filter(r=>r.st==='g' && !r.later).length, nL = list.filter(r=>r.later).length;
  list.forEach(r=>{
    if(r.later){
      if(!shownL){ shownL=true; html += `<tr class="pj-fold" onclick="pjToggleFold('l')"><td colspan="9">${pjFoldLater?'&#9656;':'&#9662;'} Later: estimates more than 90 days away (${nL}) · click to ${pjFoldLater?'show':'fold'}</td></tr>`; }
      if(pjFoldLater) return;
    } else if(r.st==='g'){
      if(!shownG){ shownG=true; html += `<tr class="pj-fold pj-fold-g" onclick="pjToggleFold('g')"><td colspan="9">${pjFoldDelivered?'&#9656;':'&#9662;'} Delivered / live (${nG}) · click to ${pjFoldDelivered?'show':'fold'}</td></tr>`; }
      if(pjFoldDelivered) return;
    }
    html += pjRowHtml(r);
  });
  body.innerHTML = html || '<tr><td colspan="9" class="pj-none">Nothing on the board.</td></tr>';
  const meta = document.getElementById('pj-xero-meta');
  if(meta) meta.innerHTML = pjXeroErr ? `<span class="xpo-sync xpo-stale">Xero orders not loaded: ${esc(pjXeroErr)}</span>` : (xeroPoCache ? xpoSyncHtml(xeroPoCache.lastSync) : 'Checking Xero…');
  pjRenderLeads();
  if(view==='printer') trkRenderSide(true); // Round 92 — keep the menu badge in step
}
function pjRenderLeads(){
  const el = document.getElementById('pj-leads-body'); if(!el) return;
  if(el.dataset.ready) return; // don't redraw while someone is typing in it
  el.dataset.ready = '1';
  const inp = k => `<input type="number" min="0" max="365" value="${esc(String(printLeads[k]))}" oninput="pjSetLead('${k}',this.value)">`;
  el.innerHTML = `<table class="pj-lt"><thead><tr><th>Printer</th><th>Estimates before PO</th><th>Files + PO before proof OK</th><th>Print, from proof OK</th><th>Transit to warehouse</th></tr></thead><tbody>
    <tr><td><b>Biddles</b> (UK → Turnaround)</td><td>${inp('Biddles.est')} days</td><td>${inp('Biddles.proof')} days</td><td>${inp('Biddles.print')} days</td><td>${inp('Biddles.transit')} days</td></tr>
    <tr><td><b>IBI</b> (US → SCB)</td><td>${inp('IBI.est')} days</td><td>${inp('IBI.proof')} days</td><td>${inp('IBI.print')} days</td><td>${inp('IBI.transit')} days</td></tr>
    <tr><td><b>Any other printer</b></td><td>${inp('Other.est')} days</td><td>${inp('Other.proof')} days</td><td>${inp('Other.print')} days</td><td>${inp('Other.transit')} days</td></tr>
    <tr><td><b>eBook</b></td><td colspan="4">Same dates as the UK print line.</td></tr>
  </tbody></table>
  <p class="pj-lt-note">Stock at the warehouse by street −${inp('whBuffer')} days. If the print run overlaps the Christmas shutdown (21-12 to 04-01), add ${inp('xmasDays')} days.
  ${printLeadsFromSheet?'Changes save to the PrintSettings tab and apply for everyone.':'<b>Using built-in defaults: the PrintSettings tab could not be read, so changes here last for this visit only.</b>'}</p>`;
}

// ── All orders (Round 117) ──
// The old Order Tracker's five columns, inside To the Printer: every Xero PO
// line, plus orders typed on a title (before PO-0014), under BPH title names.
function pjOrderRows(){
  const xero = xeroPoCache ? xeroPoCache.rows : [];
  const out = xero.map(r=>{ const t=xpoTitleForRow(r);
    return {date:r.date, title:t?t.title:r.title, id:t?t.id:'', qty:r.qty, printer:r.printer, sent:r.sentTo, po:r.po, poHtml:xpoPoHtml(r)}; });
  data.titles.forEach(t=>['uk','us'].forEach(k=>{
    const j = pjOf(t)[k], p = j.po;
    if(!(p.no || p.d)) return;
    const mine = xpoRowsForTitle(t, xero);
    // Typed entry already covered by Xero: same PO number, or an unnumbered date on a line Xero has.
    if(p.no ? mine.some(r=>r.po.toLowerCase()===p.no.trim().toLowerCase()) : mine.some(r=>pjRowTerr(r)===k)) return;
    out.push({date:p.d, title:t.title, id:t.id, qty:parseInt(String(p.qty).replace(/\D/g,''),10)||0, printer:j.printer, sent:'', po:p.no||('typed|'+t.id+'|'+k), typed:true,
      poHtml:`<span class="pj-typed">${esc(p.no||'PO')}</span><span class="xpo-tag xpo-tag-typed">Typed in</span>`});
  }));
  return out.sort((a,b)=>(b.date||'').localeCompare(a.date||'') || (b.po||'').localeCompare(a.po||'') || a.title.localeCompare(b.title));
}
function renderAllOrders(){
  const sheet = CFG.PO_INVOICE_TRACKER_SHEET_ID
    ? `<a href="https://docs.google.com/spreadsheets/d/${esc(CFG.PO_INVOICE_TRACKER_SHEET_ID)}/edit" target="_blank" rel="noopener">old PO &amp; Invoice Tracker &#8599;</a>`
    : 'old PO &amp; Invoice Tracker';
  document.getElementById('main').innerHTML = `<div class="pj-wrap pj-all">
    <div class="pj-head"><div><h1>To the Printer</h1><div class="pj-sub">Every print order, newest first. Click a PO number for prices and bills in Xero.</div></div></div>
    <div class="pj-toolbar">${pjViewToggleHtml()}
      <div class="xot-picker"><label for="xot-pick">Title</label>
        <input id="xot-pick" list="xot-titles" placeholder="All titles — type to pick a book" autocomplete="off" value="${esc(otGetPick())}" oninput="pjAllApply()">
        <datalist id="xot-titles"></datalist>
        <button type="button" onclick="pjAllClear()">All titles</button></div>
      <span class="pj-xero-meta" id="pj-xero-meta">Checking Xero…</span></div>
    <div class="xot-wrap"><div class="xot-card">
        <div class="xot-row xot-th"><span>Date</span><span>Title</span><span class="qty">Qty</span><span>Printer</span><span>Sent to</span></div>
        <div id="xot-rows"><div class="xot-none">Loading orders from Xero…</div></div>
        <div class="xot-foot"><span id="xot-foot-l"></span><span class="muted" id="xot-foot-r"></span></div></div>
      <div class="xot-meta"><span></span><span class="xpo-start">From Xero: ${XPO_FIRST_PO} on. Earlier orders typed in on a title show here too. Anything else: ${sheet}</span></div></div></div>`;
  const here = () => view==='printer' && pjView==='orders' && document.getElementById('xot-rows');
  loadXeroPoCache().then(cache=>{
    if(!here()) return; // navigated away while loading
    document.getElementById('xot-titles').innerHTML = [...new Set(pjOrderRows().map(r=>r.title))].sort((a,b)=>a.localeCompare(b)).map(n=>`<option value="${esc(n)}">`).join('');
    document.getElementById('pj-xero-meta').innerHTML = xpoSyncHtml(cache.lastSync);
    pjAllApply(); trkRenderSide(true);
  }).catch(e=>{
    if(!here()) return;
    document.getElementById('xot-rows').innerHTML = `<div class="xot-none">Could not load orders from the BPH Xero Cache: ${esc(e.message)} <button class="btn btn-sm" onclick="xeroPoCache=null;renderPrinterBoard()">Retry</button></div>`;
    document.getElementById('pj-xero-meta').textContent = '';
    if(isAuthFailure(e)) showReconnect('Order lookup failed: signed out / token expired. Click Reconnect, then use Retry.', true);
    console.error(e);
  });
}
function pjAllClear(){ const i=document.getElementById('xot-pick'); if(i) i.value=''; pjAllApply(); }
function pjAllApply(){
  const el=document.getElementById('xot-rows'), inp=document.getElementById('xot-pick'); if(!el || !inp || !xeroPoCache) return;
  const all = pjOrderRows(), v = inp.value.trim(), known = all.some(r=>r.title===v), pick = known ? v : '';
  if(known || !v) otSetPick(pick); // filter only on a complete title; remembered on this device
  const shown = all.filter(r=>!pick || r.title===pick);
  el.innerHTML = shown.length ? shown.map(r=>{
    const title = r.id ? `<a class="xot-title-link" href="#" onclick="gotoDetail('${esc(r.id)}');return false" title="Open this title in BPH">${esc(r.title)}</a>` : esc(r.title);
    return `<div class="xot-row"><span class="date">${esc(pjD(r.date)?pjDm(pjD(r.date)):(r.date||'—'))}</span><span class="title">${title}<span class="pono">${r.poHtml}</span></span><span class="qty">${r.qty.toLocaleString('en-GB')}</span><span class="route"><span class="printer">${esc(r.printer||'—')}</span><span class="sent"><span class="arr"> &#8594; </span>${esc(r.sent||'—')}</span></span></div>`;
  }).join('') : '<div class="xot-none">No orders yet.</div>';
  const q = shown.reduce((s,r)=>s+r.qty,0), pos = new Set(shown.map(r=>r.po)).size, typed = shown.filter(r=>r.typed).length;
  document.getElementById('xot-foot-l').textContent = (pick?'Printed to date: ':'Copies ordered: ')+q.toLocaleString('en-GB');
  document.getElementById('xot-foot-r').textContent = shown.length+(shown.length===1?' order line':' order lines')+' · '+pos+(pos===1?' PO':' POs')+(typed?' · '+typed+' typed in':'');
}

// ── Title page: banner + UK / US / eBook lines ──
function pjDetailHtml(t){
  return `<div class="pj-detail" id="pj-detail-${t.id}">${pjDetailInner(t)}</div>`;
}
function pjDetailInner(t){
  const banner = pjBannerText(t);
  const j = pjOf(t);
  const line = terr => {
    if(j[terr].skip) return '';
    const st = pjState(t, terr), pl = pjPlanFor(t, terr), isE = terr==='ebook', r = j[terr];
    const bits = [];
    if(isE){
      PJ_STEPS.ebook.forEach(([sk,lbl])=>{ const s=r[sk]; bits.push(`${lbl} <b>${pjDone(s)?(s.d?pjDm(pjD(s.d)):'done'):'—'}</b>`); });
    } else {
      const po = pjPoFor(t, terr);
      bits.push(`Estimate <b>${pjDone(r.est)?(r.est.d?pjDm(pjD(r.est.d)):'done'):'—'}</b>`);
      bits.push(po&&po.pending?'PO <b>checking Xero…</b>':(po?`<b>${esc(po.no||'PO')}</b>${po.qty?' × '+esc(String(po.qty)):''}`:`<b class="pj-late">No PO</b>`));
      bits.push(`Proof OK <b>${pjDone(r.proof)?(r.proof.d?pjDm(pjD(r.proof.d)):'done'):'—'}</b>`);
      bits.push(`Delivered <b>${pjDone(r.deliv)?(r.deliv.d?(r.deliv.approx?'~':'')+pjDm(pjD(r.deliv.d)):'done'):(r.deliv.note?esc(r.deliv.note):'—')}</b>`);
    }
    const due = pl ? (isE ? `files by ${pjDm(pl.poBy)} · live by ${pjDm(pl.wh)}` : `order by ${pjDm(pl.poBy)} · stock by ${pjDm(pl.wh)}`) : 'no street date';
    return `<div class="pj-line pj-${st}"><div class="pj-line-t">${PJ_LABEL[terr]}</div><div class="pj-line-s">
      <span class="pj-line-prn">${esc(isE?(r.by||'eBook conversion'):(r.printer||'—'))}</span> <span class="pj-pill pj-${st}">${esc(pjStateLabel(t,terr,st))}</span> <span class="pj-line-due">${due}</span><br>
      ${bits.join(' · ')}${r.next?`<br><span class="pj-line-next">Next: ${esc(r.next)}</span>`:''}</div></div>`;
  };
  return `${banner?`<div class="pj-banner">${esc(banner)}</div>`:''}
    <div class="pj-detail-head"><span class="detail-strip-label">Printing</span><button type="button" class="pj-edit-btn" onclick="gotoPrinter('${esc(t.id)}|uk')">Edit on To the Printer &#8594;</button></div>
    ${PJ_TERRS.map(line).join('')}`;
}
function pjFillDetail(titleId){
  const el = document.getElementById('pj-detail-'+titleId), t = getTitle(titleId);
  if(el && t) el.innerHTML = pjDetailInner(t);
}

// Round 89: the Round 49 Sheet-based page below is retired from the nav
// (kept, not deleted, for rollback during the side-by-side week).
function renderOrderTrackerLegacyR49(){
  const main=document.getElementById('main');
  main.innerHTML = `
    <div class="ot-shell">
      <aside class="ot-sidebar">
        <div class="ot-sidebar-h">Filters</div>
        <div class="ot-filter-group">
          <span class="filter-label">Title</span>
          <input type="text" class="filter-search" id="ot-title-search" placeholder="Search titles…" oninput="renderOrderTrackerFilters()">
          <div class="checklist" id="ot-title-checklist"></div>
        </div>
        <div class="ot-filter-group">
          <span class="filter-label">Printer / Supplier</span>
          <div class="checklist" id="ot-supplier-checklist"></div>
        </div>
        <div class="ot-filter-group">
          <span class="filter-label">Date Range</span>
          <div class="date-range-row">
            <label for="ot-date-from">From</label>
            <input type="date" id="ot-date-from" onchange="onOrderTrackerDateChange()">
            <label for="ot-date-to">To</label>
            <input type="date" id="ot-date-to" onchange="onOrderTrackerDateChange()">
          </div>
        </div>
        <button class="reset-btn" onclick="resetOrderTrackerFilters()">Reset all filters</button>
      </aside>
      <main class="ot-main">
        <div class="ot-title-block"><h1>Order Tracker</h1></div>
        <div class="ot-title-sub">Every order/invoice row in the PO &amp; Invoice Tracker, across all titles — filter by title, printer, or date to narrow the list and recompute the total below.</div>
        <div class="summary-bar">
          <div>
            <div class="summary-text" id="ot-summary-text">Loading…</div>
            <div class="summary-sub">Qty Ordered summed across visible rows only — merged PO+Invoice rows count once (PO qty), any invoice-side variance shown as a non-summable note, not added in.</div>
          </div>
          <div class="active-filter-chips" id="ot-chip-row"></div>
        </div>
        <div class="orders-table-wrap">
          <table class="po-table po-table-alltitles" id="ot-table">
            <colgroup><col style="width:7%"><col style="width:14%"><col style="width:11%"><col style="width:7%"><col style="width:8%"><col style="width:7%"><col style="width:7%"><col style="width:6%"><col style="width:33%"></colgroup>
            <thead><tr><th>Date</th><th>Title</th><th>Supplier</th><th>Invoice #</th><th>PO Reference</th><th>Amount</th><th>Status</th><th>Qty Ordered</th><th>Notes</th></tr></thead>
            <tbody id="ot-tbody"><tr><td colspan="9" class="po-empty">Loading…</td></tr></tbody>
            <tfoot><tr>
              <td class="total-label" colspan="7">Total (visible rows)</td>
              <td class="qty-ordered" id="ot-footer-total">0</td>
              <td></td>
            </tr></tfoot>
          </table>
          <div class="no-results" id="ot-no-results" hidden>No orders match the current filters.</div>
        </div>
        <div class="note-panel">
          <h3>What this shows</h3>
          Reuses the same row conventions already established in the per-title PO Tracker box: merged PO+Invoice rows where a supplier invoice has been matched, bold Supplier and Qty Ordered, GBP as the primary tracked Amount with USD folded into Notes as a secondary reference where the supplier invoiced in USD, long-form dates, and non-summable qty-variance notes. A <b>Title</b> column is added here since, unlike the per-title box, this view spans every title at once. Multi-title POs are broken out into one row per title — each row's Qty Ordered is that title's own line quantity within the PO, not the PO's combined total — so the summary total stays accurate when filtered to a single title. A row whose Notes don't name any currently-known title still shows once, under "(Unmatched)", rather than being silently dropped. <a href="https://docs.google.com/spreadsheets/d/${esc(CFG.PO_INVOICE_TRACKER_SHEET_ID)}/edit" target="_blank" rel="noopener">Open full PO &amp; Invoice Tracker &#8599;</a>
        </div>
      </main>
    </div>`;
  if(devMode){
    document.getElementById('ot-tbody').innerHTML = '<tr><td colspan="9" class="po-empty">Dev preview mode — not fetched (no live sign-in).</td></tr>';
    return;
  }
  if(!CFG.PO_INVOICE_TRACKER_SHEET_ID){
    document.getElementById('ot-tbody').innerHTML = '<tr><td colspan="9" class="po-empty">PO &amp; Invoice Tracker not configured.</td></tr>';
    return;
  }
  if(allOrderRowsCache){
    renderOrderTrackerFilters();
    applyOrderTrackerFilters();
  } else {
    loadOrderTrackerData();
  }
}

async function loadOrderTrackerData(){
  const tbody=document.getElementById('ot-tbody');
  try{
    // Shared cache with loadPoInvoiceTrackerFor above — if a title detail
    // page's PO Tracker box already fetched this session, reuse it rather
    // than hitting the Sheets API again.
    if(!poInvoiceRowsCache){
      poInvoiceRowsCache = await sheetsGet(CFG.PO_INVOICE_TRACKER_SHEET_ID, "Tracker!A2:M1000");
    }
    if(otTrackerGid==null){
      try{ otTrackerGid = await getSheetGid(CFG.PO_INVOICE_TRACKER_SHEET_ID, 'Tracker'); }
      catch(e){ otTrackerGid = null; }
    }
    allOrderRowsCache = buildAllOrderRows(poInvoiceRowsCache, otTrackerGid);
    if(document.getElementById('ot-tbody')){ // still on this view — user may have navigated away while this awaited
      renderOrderTrackerFilters();
      applyOrderTrackerFilters();
    }
  }catch(e){
    if(tbody) tbody.innerHTML = `<tr><td colspan="9" class="po-empty">Could not load PO &amp; Invoice Tracker data: ${esc(e.message)} <button class="btn btn-sm" onclick="loadOrderTrackerData()">Retry</button></td></tr>`;
    if(isAuthFailure(e)) showReconnect('Order Tracker lookup failed: signed out / token expired. Click Reconnect, then use Retry.', true);
    console.error(e);
  }
}

// Builds the full, per-title-broken-out row list from the raw Tracker
// values — same PO+Invoice merge-by-PO-Reference logic as
// loadPoInvoiceTrackerFor, just run ONCE globally instead of per title, then
// fanned out: each merged/standalone source becomes one row per title whose
// name appears in that source's Notes (best-effort substring match, same
// convention already used per-title — a source naming no known title still
// surfaces once, under "(Unmatched)", so nothing is silently dropped).
// Round 50 (2026-09-07, David bug report via screenshot) — INVESTIGATION
// FINDING, not a guess: the banner read "Showing 1004 orders, 400 books
// ordered total" against a real, previously hand-verified dataset of 9 real
// POs/invoices fanning out to ~20 real title-line rows / ~9,268 books
// (_mockups/all_orders_page_sidebar_mockup_2026-09-07.html). Pulled the live
// "PO & Invoice Tracker - Headpress" Sheet directly (Google Drive connector)
// to find the actual root cause rather than guess past it:
//   Tracker!A2:M1000 (loadOrderTrackerData() above) really does return ~988
//   blank rows past the sheet's 12 real data rows — but those blank rows are
//   NOT all-empty: column E (Currency) is pre-filled with '£' by the sheet's
//   own data-validation default on every row in the range, real or not. The
//   OLD split below (`!(r[2]||'').trim()` = no Invoice#) put every one of
//   those ~988 blank rows into poOnly, and since a blank row never merges
//   with anything, each became its own standalone "(Unmatched)" source with
//   0 qty — one spurious row per blank sheet row. That's the 1004.
// Fix: drop any raw row with nothing in it across every column EXCEPT
// Currency before the PO/Invoice split — a real row always has at least a
// date, supplier, invoice#, PO ref, amount, status, or notes; the Currency
// column alone proves nothing.
const OT_MEANINGFUL_COLS = [0,1,2,3,5,6,7,8,9,10,11,12]; // every Tracker!A2:M column except E (Currency, index 4)
// Round 50 (2026-09-07, David bug report via screenshot) — a Supplier cell
// in the live Tracker can carry a full diagnostic explanation instead of
// (or bolted onto) a clean name — the real live value for one row is
// literally "Sheridan (per filename — PO's own Supplier field left blank;
// inferred from Estimate contact Kathy Brown, Quote No. 254085)", typed
// straight into the Sheet's Supplier column by whoever did that
// reconciliation rather than left in Notes where that reasoning already
// lives verbatim (checked — it does). Left as-is, that whole sentence was
// leaking into the Printer/Supplier filter checklist as its OWN checkbox
// label, and into the table's Supplier cell too. Strips a trailing
// parenthetical off the display/filter value whenever it reads as an
// explanatory aside rather than a short, genuine name qualifier (e.g. a
// legitimate "(UK)"/"(Ltd)" suffix) — heuristic: long (>20 chars) OR itself
// contains a dash/semicolon/colon, signals a real short qualifier would
// never trip. Falls back to the untouched original string otherwise (the
// normal case — a clean supplier name with no parenthetical at all).
// Round 88 (2026-10-23, David: "two opposing printer name conventions:
// Biddles, Biddles Books Ltd") — short printer/supplier names, applied here
// at the ONE point every PO/invoice row's supplier passes through (title-page
// PO & Invoice table, Order Tracker table, its Printer/Supplier filter list
// + counts + chips, and the footer total that follows the filter). The
// Tracker Sheet holds hand-typed names in mixed forms; the Sheet is left
// untouched, this is display only. Same table and first-match-wins order as
// Marcus's Scripts\xero_po_sync.py SHORT list (decided 22-10), so rows from
// the coming Xero cache read the same. Any name not matched shows in full.
const SUPPLIER_SHORT_NAMES = [
  [/biddles/i, 'Biddles'],
  [/integrated books/i, 'IBI'],
  [/\bscb\b/i, 'SCB (US)'],
  [/turnaround/i, 'Turnaround (UK)'],
];
function shortSupplierName(name){
  const s=(name||'').toString().trim();
  for(const [re,short] of SUPPLIER_SHORT_NAMES){ if(re.test(s)) return short; }
  return s;
}
function cleanSupplierName(raw){
  const s=(raw||'').toString().trim();
  const m=/^(.*?)\s*\(([^()]*)\)\s*$/.exec(s);
  if(!m) return shortSupplierName(s);
  const base=m[1], paren=m[2];
  if(!base) return shortSupplierName(s); // nothing before the paren to fall back to — leave as-is
  const looksExplanatory = paren.length>20 || /[—\-;:]/.test(paren);
  return shortSupplierName(looksExplanatory ? base.trim() : s);
}
function buildAllOrderRows(rawRows, trackerGid){
  const realRows = rawRows.filter(r => r && OT_MEANINGFUL_COLS.some(i => (r[i]||'').toString().trim()!==''));
  const poOnly = realRows.filter(r=>!(r[2]||'').toString().trim());
  const invoiceRows = realRows.filter(r=>(r[2]||'').toString().trim());
  const usedPo = new Set(); const usedInv = new Set();
  const merged = [];
  invoiceRows.forEach((inv,ii)=>{
    const invRef=(inv[3]||'').toString().trim().toLowerCase();
    if(!invRef) return;
    const poIdx = poOnly.findIndex((p,pi)=>!usedPo.has(pi) && (p[3]||'').toString().trim().toLowerCase()===invRef);
    if(poIdx!==-1){ merged.push({po:poOnly[poIdx], inv}); usedPo.add(poIdx); usedInv.add(ii); }
  });
  const standalonePo = poOnly.filter((p,pi)=>!usedPo.has(pi));
  const standaloneInv = invoiceRows.filter((inv,ii)=>!usedInv.has(ii));

  const trackerRowNum = r => { const idx = rawRows.indexOf(r); return idx===-1 ? null : idx+2; };
  const poRefLink = (poRef, sourceRow) => {
    if(!poRef) return '&mdash;';
    if(trackerGid==null) return esc(poRef);
    const rowNum = trackerRowNum(sourceRow);
    if(rowNum==null) return esc(poRef);
    const url = `https://docs.google.com/spreadsheets/d/${esc(CFG.PO_INVOICE_TRACKER_SHEET_ID)}/edit#gid=${trackerGid}&range=A${rowNum}`;
    return `<a href="${url}" target="_blank" rel="noopener">${esc(poRef)}</a>`;
  };

  const sources = [];
  merged.forEach(({po,inv})=>{
    const dateRaw = (inv[0]||'').toString().trim() || (po[0]||'').toString().trim();
    const poNotes=(po[11]||'').toString(); const invNotes=(inv[11]||'').toString();
    const amtDisplay = fmtTrackerAmount(inv[4],inv[5]);
    const isUSD = /^\$/.test((amtDisplay||'').trim()) || /^\$/.test((inv[4]||'').toString().trim());
    const poRef=(po[3]||inv[3]||'').toString().trim();
    sources.push({ kind:'merged', poNotes, invNotes, dateRaw,
      sortDate: parseTrackerDate(dateRaw) || parseNotesSentDate(poNotes) || parseNotesSentDate(invNotes),
      supplier: cleanSupplierName(inv[1]||po[1]||''), invoiceNum: inv[2]||'', poRefHtml: poRefLink(poRef, po),
      amtDisplay, isUSD, status:(inv[9]||'').toString() });
  });
  standalonePo.forEach(p=>{
    const notes=(p[11]||'').toString();
    const poRef=(p[3]||'').toString().trim();
    sources.push({ kind:'po', poNotes:notes, invNotes:'', dateRaw:p[0],
      sortDate: parseTrackerDate(p[0]) || parseNotesSentDate(notes),
      supplier: cleanSupplierName(p[1]||''), invoiceNum:'', poRefHtml: poRefLink(poRef, p),
      amtDisplay: fmtTrackerAmount(p[4],p[5]), isUSD: /^\$/.test((p[4]||'').toString().trim()), status:(p[9]||'').toString() });
  });
  standaloneInv.forEach(inv=>{
    const notes=(inv[11]||'').toString();
    const amtDisplay = fmtTrackerAmount(inv[4],inv[5]);
    const isUSD = /^\$/.test((amtDisplay||'').trim()) || /^\$/.test((inv[4]||'').toString().trim());
    const poRef=(inv[3]||'').toString().trim();
    sources.push({ kind:'inv', poNotes:'', invNotes:notes, dateRaw:inv[0],
      sortDate: parseTrackerDate(inv[0]) || parseNotesSentDate(notes),
      supplier: cleanSupplierName(inv[1]||''), invoiceNum: inv[2]||'', poRefHtml: poRefLink(poRef, inv),
      amtDisplay, isUSD, status:(inv[9]||'').toString() });
  });

  const rows = [];
  const allTitles = data.titles;
  sources.forEach(src=>{
    const combinedNotes = ((src.poNotes||'')+' '+(src.invNotes||'')).toLowerCase();
    const matchedTitles = allTitles.filter(t=>t.title && combinedNotes.indexOf(t.title.trim().toLowerCase())!==-1);

    let notesHtml;
    if(src.kind==='merged'){
      notesHtml = `<b>Merged PO + Invoice — one real order.</b> ${esc(src.poNotes)}`;
      if(src.invNotes && src.invNotes.trim()!==src.poNotes.trim()) notesHtml += ` ${esc(src.invNotes)}`;
      if(src.isUSD && src.amtDisplay) notesHtml += ` <span class="usd-secondary">(USD: ${esc(src.amtDisplay)})</span> — no GBP figure recorded in the Tracker for this row; Amount column shows the real USD figure on file.`;
    } else {
      const notes = src.kind==='po' ? src.poNotes : src.invNotes;
      notesHtml = esc(notes);
      if(src.isUSD && src.amtDisplay) notesHtml += ` <span class="usd-secondary">(USD: ${esc(src.amtDisplay)})</span> — no GBP figure recorded in the Tracker for this row.`;
    }

    const pushRow = (titleObj) => {
      const titleName = titleObj ? titleObj.title : '(Unmatched)';
      const isbn = titleObj ? ((titleObj.commercial && (titleObj.commercial.isbnPbk||titleObj.commercial.isbnHbk||titleObj.commercial.isbnEbk)) || '') : '';
      let qtyRawStr = null, qtyHtml = null;
      if(titleObj){
        if(src.kind==='merged'){
          const poQty = parseQtyOrderedForTitle(src.poNotes, titleObj.title);
          const invQty = parseQtyOrderedForTitle(src.invNotes, titleObj.title) || parseInvoiceQtyVariance(src.invNotes);
          if(poQty){ qtyRawStr=poQty; qtyHtml = esc(poQty) + (invQty && invQty!==poQty ? `<span class="qty-variance">(invoice: ${esc(invQty)})</span>` : ''); }
          else if(invQty){ qtyRawStr=invQty; qtyHtml = esc(invQty); }
        } else {
          const notes = src.kind==='po' ? src.poNotes : src.invNotes;
          const q = parseQtyOrderedForTitle(notes, titleObj.title);
          if(q){ qtyRawStr=q; qtyHtml = esc(q); }
        }
      }
      rows.push({
        titleName, isbn, dateRaw: src.dateRaw, sortDate: src.sortDate,
        supplier: src.supplier, invoiceNum: src.invoiceNum, poRefHtml: src.poRefHtml,
        amtDisplay: src.amtDisplay, isUSD: src.isUSD, status: src.status,
        qtyHtml, qtyRaw: qtyRawStr ? (parseInt(String(qtyRawStr).replace(/,/g,''),10)||0) : 0,
        notesHtml
      });
    };
    if(matchedTitles.length) matchedTitles.forEach(pushRow);
    else pushRow(null);
  });

  // Newest-date-first; rows with no resolvable date sort last (same
  // convention as loadPoInvoiceTrackerFor's per-title sort above).
  rows.sort((a,b)=>{
    if(a.sortDate && b.sortDate) return b.sortDate - a.sortDate;
    if(a.sortDate) return -1;
    if(b.sortDate) return 1;
    return 0;
  });
  return rows;
}

// Rebuilds the Title/Supplier sidebar checklists from allOrderRowsCache —
// counts reflect the already-broken-out-by-title row list (so a multi-title
// PO counts once per title it covers, matching the mockup's own
// titleCount()/supplierCount() behaviour), filtered by the live title
// search box. Re-run on every title-search keystroke and after any filter
// change that could alter counts (currently counts are dataset-wide, not
// re-filtered by the OTHER active filters, matching the mockup).
function renderOrderTrackerFilters(){
  if(!allOrderRowsCache) return;
  const searchEl = document.getElementById('ot-title-search');
  const titleSearch = searchEl ? searchEl.value : '';
  const titleNames = [...new Set(allOrderRowsCache.map(r=>r.titleName))].sort((a,b)=>a.localeCompare(b));
  const supplierNames = [...new Set(allOrderRowsCache.map(r=>r.supplier).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  const titleCount = n => allOrderRowsCache.filter(r=>r.titleName===n).length;
  const supplierCount = n => allOrderRowsCache.filter(r=>r.supplier===n).length;

  // Round 50 (2026-09-07, David bug report via screenshot) — label text now
  // wraps in its own .cl-text span (ellipsis-truncated, full name in
  // title="") instead of a bare text node sitting next to .cnt, so a long
  // title/supplier name can never wrap raggedly into the count — see the
  // .checklist .cl-text/.cnt rules in index.html for the CSS half of this.
  const tc = document.getElementById('ot-title-checklist');
  if(tc){
    tc.innerHTML = titleNames.filter(n=>n.toLowerCase().includes(titleSearch.toLowerCase())).map(n=>
      `<label title="${esc(n)}"><input type="checkbox" class="ot-title-cb" value="${esc(n)}" ${otFilters.titles.has(n)?'checked':''}><span class="cl-text">${esc(n)}</span><span class="cnt">${titleCount(n)}</span></label>`
    ).join('');
  }
  const sc = document.getElementById('ot-supplier-checklist');
  if(sc){
    sc.innerHTML = supplierNames.map(n=>
      `<label title="${esc(n)}"><input type="checkbox" class="ot-supplier-cb" value="${esc(n)}" ${otFilters.suppliers.has(n)?'checked':''}><span class="cl-text">${esc(n)}</span><span class="cnt">${supplierCount(n)}</span></label>`
    ).join('');
  }
  document.querySelectorAll('.ot-title-cb').forEach(cb=>cb.addEventListener('change', e=>{
    if(e.target.checked) otFilters.titles.add(e.target.value); else otFilters.titles.delete(e.target.value);
    applyOrderTrackerFilters();
  }));
  document.querySelectorAll('.ot-supplier-cb').forEach(cb=>cb.addEventListener('change', e=>{
    if(e.target.checked) otFilters.suppliers.add(e.target.value); else otFilters.suppliers.delete(e.target.value);
    applyOrderTrackerFilters();
  }));
}
function onOrderTrackerDateChange(){
  const fromEl=document.getElementById('ot-date-from'), toEl=document.getElementById('ot-date-to');
  otFilters.dateFrom = fromEl ? fromEl.value : '';
  otFilters.dateTo = toEl ? toEl.value : '';
  applyOrderTrackerFilters();
}
function resetOrderTrackerFilters(){
  otFilters = { titles:new Set(), suppliers:new Set(), dateFrom:'', dateTo:'' };
  const ts=document.getElementById('ot-title-search'); if(ts) ts.value='';
  const df=document.getElementById('ot-date-from'); if(df) df.value='';
  const dt=document.getElementById('ot-date-to'); if(dt) dt.value='';
  renderOrderTrackerFilters();
  applyOrderTrackerFilters();
}

// AND-combines Title/Supplier/Date filters against allOrderRowsCache and
// recomputes both the summary banner and the tfoot Qty Ordered total from
// the same visible-row set — never from a separately-tracked running total,
// so the two numbers can't drift apart. A row with no resolvable date is
// excluded once either date bound is set (can't confirm it falls in range —
// best-effort, per the same "absence doesn't mean nothing exists" framing
// used elsewhere in this Tracker integration) but stays visible when no
// date filter is active.
function applyOrderTrackerFilters(){
  const tbody=document.getElementById('ot-tbody');
  const noResults=document.getElementById('ot-no-results');
  const footerTotal=document.getElementById('ot-footer-total');
  const summaryText=document.getElementById('ot-summary-text');
  const chipRow=document.getElementById('ot-chip-row');
  if(!tbody || !allOrderRowsCache) return;

  const fromD = otFilters.dateFrom ? new Date(otFilters.dateFrom+'T00:00:00') : null;
  const toD = otFilters.dateTo ? new Date(otFilters.dateTo+'T23:59:59') : null;

  const visible = allOrderRowsCache.filter(r=>{
    if(otFilters.titles.size && !otFilters.titles.has(r.titleName)) return false;
    if(otFilters.suppliers.size && !otFilters.suppliers.has(r.supplier)) return false;
    if(fromD && (!r.sortDate || r.sortDate < fromD)) return false;
    if(toD && (!r.sortDate || r.sortDate > toD)) return false;
    return true;
  });

  if(!visible.length){
    tbody.innerHTML='';
  } else {
    tbody.innerHTML = visible.map(r=>{
      const dateDisplay = r.dateRaw ? formatLogDate(r.dateRaw) : '&mdash;';
      const pillCls = statusPillClass(r.status);
      const qtyCell = r.qtyHtml ? `<td class="qty-ordered">${r.qtyHtml}</td>` : `<td class="qty-ordered qty-blank">&mdash;</td>`;
      const amtCell = esc(r.amtDisplay||'—') + (r.isUSD ? '<span class="amount-placeholder-flag">USD — no GBP figure recorded for this row yet</span>' : '');
      return `<tr>
        <td>${dateDisplay}</td>
        <td class="po-title">${esc(r.titleName)}${r.isbn?`<span class="isbn">${esc(r.isbn)}</span>`:''}</td>
        <td class="po-supplier">${esc(r.supplier)}</td>
        <td>${esc(r.invoiceNum||'—')}</td>
        <td class="po-ref">${r.poRefHtml}</td>
        <td>${amtCell}</td>
        <td><span class="po-status-pill ${pillCls}">${esc(r.status||'—')}</span></td>
        ${qtyCell}
        <td class="po-notes">${r.notesHtml}</td>
      </tr>`;
    }).join('');
  }

  if(noResults) noResults.hidden = visible.length!==0;

  const totalQty = visible.reduce((sum,r)=>sum+(r.qtyRaw||0),0);
  if(summaryText) summaryText.innerHTML = `Showing <b>${visible.length}</b> order${visible.length===1?'':'s'}, <b>${totalQty.toLocaleString('en-GB')}</b> books ordered total`;
  if(footerTotal) footerTotal.textContent = totalQty.toLocaleString('en-GB');

  if(chipRow){
    const chips=[];
    otFilters.titles.forEach(t=>chips.push(`Title: ${t}`));
    otFilters.suppliers.forEach(s=>chips.push(`Supplier: ${s}`));
    if(otFilters.dateFrom) chips.push(`From ${otFilters.dateFrom}`);
    if(otFilters.dateTo) chips.push(`To ${otFilters.dateTo}`);
    chipRow.innerHTML = chips.map(c=>`<span class="chip">${esc(c)}</span>`).join('');
  }
}

// Item 12 (Round 2) — PR Contact moved OUT of this box, into the new
// standalone Key Contacts block under the title header (see
// renderKeyContacts()) — no longer rendered here.
function renderPublicity(t){const id=t.id;const p=t.publicity;
  // Round 12, item 1 (2026-08-12) — David's ask: rename this field's LABEL
  // from "Publicity Statement" to "Selling Points". Label only — fieldKey
  // ('pubStmt') and the underlying data path ('publicity.publicityStatement')
  // are untouched, so no data migration/mapping needed. Flagged in the build
  // report: Content & Marketing already has its own distinct field also
  // labelled "Selling Points" (c.sellingPoints, a one-per-line list, see
  // renderContent()) — this creates two same-named fields in different
  // boxes. Built exactly as asked since the brief was explicit and literal;
  // easy to pick a different label if this reads as confusing once live.
  return `<div class="field-grid">
    ${/* Round 80 (2026-10-16): the R12 'Selling Points' box (data = publicity.publicityStatement)
       duplicated the real Selling Points UK/USA in Content & Marketing, so it is no longer shown.
       Data untouched: still loaded, saved and round-tripped in publicity_json. */''}
    ${frow('<span class="flag-uk">UK</span>Marketing Notes UK <span class="field-label-note">Turnaround</span>',richTa(id,'marketingUK','publicity.marketingUK',p.marketingUK,'Marketing plan for the UK (Turnaround)…'),'full')}
    ${frow('<span class="flag-usa">USA</span>Marketing Notes USA <span class="field-label-note">SCB</span>',richTa(id,'marketingUSA','publicity.marketingUSA',p.marketingUSA,'Marketing plan for the USA (SCB)…'),'full usa')}
    <p style="grid-column:1/-1;font-size:.78rem;color:var(--text3)">Amazon A+, PLS.ORG, Newsletter and Promo Film status now live in the Production Pipeline section above (they were duplicated in both places in the original app) — use each stage's Notes field for detail.</p>
  </div>`;}

// Round 11, items 5/8 (2026-08-11) — every field in this box converted from
// plain auto-expand textareas to full rich text (richTa), Table of Contents
// specifically being item 8's named target for numbered-list support (the
// "1." toolbar button lives in richTa() itself, shared by every rich field —
// see that function's comment for why it's not TOC-only).
function renderTOC(t){const id=t.id;const c=t.toc;
  return `<div class="field-grid">
    ${frow('Table of Contents',richTa(id,'toc','toc.tableOfContents',c.tableOfContents,''),'full')}
    ${frow('How I Came to Write This Book',richTa(id,'howIWrote','toc.howICameToWriteThis',c.howICameToWriteThis,''),'full')}
    ${frow('Excerpt',richTa(id,'excerpt','toc.excerpt',c.excerpt,''),'full')}
    ${/* Round 62 — Competing Titles moved to box 4 as a Title + ISBN table. */''}
  </div>`;}

function renderProductionNotes(t){const id=t.id;
  const items=t.productionNotes.checklist.map((c,i)=>`<div class="check-item ${c.checked?'done':''}">
    <input type="checkbox" id="chk-${id}-${i}" ${c.checked?'checked':''} onchange="checklistChange('${id}',${i},this.checked)">
    <label for="chk-${id}-${i}">${esc(c.text)}</label>
  </div>`).join('');
  // Round 42 (2026-09-03) — Proofing Notes + Typesetting Notes collapsed
  // into one field per David's brief ("just a single text block"); see the
  // rowToTitle()/titleToRow() comments on `productionNotes.notes` for how
  // any title with real legacy content in both old fields gets it preserved
  // (merged, labelled) rather than dropped.
  return `<div class="checklist">${items}</div>
  <div class="field-grid" style="margin-top:14px">
    ${frow('Notes',richTa(id,'prodNotes','productionNotes.notes',t.productionNotes.notes,''),'full')}
  </div>`;}

function renderFutureEdition(t){const id=t.id;const f=t.futureEdition;
  return `<div class="field-grid">
    ${frow('Info & Changes for Future Edition',richTa(id,'futureInfo','futureEdition.infoAndChanges',f.infoAndChanges,''),'full')}
    ${frow('Print-Ready Files',`<select id="f-${id}-prf" onchange="fc('${id}','futureEdition.printReadyFilesStatus',this.value)"><option ${f.printReadyFilesStatus==='Not Ready'?'selected':''}>Not Ready</option><option ${f.printReadyFilesStatus==='Ready'?'selected':''}>Ready</option><option ${f.printReadyFilesStatus==='Submitted'?'selected':''}>Submitted</option></select>`)}
  </div>`;}

// Item 31 — Files & Links box removed entirely (renderFilesLinks/addLink/
// removeLink deleted along with it, 2026-07-26). That information is
// already effectively available at the top of the page via
// renderLinksStrip() (Cover Image URL / Images Folder / Working
// Folder), added 2026-07-15 — this box had become redundant with it.
// t.filesLinks itself is left in the data model/Sheet column untouched
// (same non-destructive approach as the Backup ISBN removal) in case any
// existing rows have data worth recovering later; it's just no longer
// rendered or editable from this UI.

// ─── ISBN VIEW ───
// Round 52 (2026-09-09, David request) — click a column header to sort by
// Book Title (Assigned To) or ISBN Number; click again to reverse. Mirrors
// setQnListMode()'s simple state-var-then-full-rerender pattern already used
// elsewhere in this file rather than a heavier framework-style approach.
function setIsbnSort(col){
  if(isbnSort.col===col){ isbnSort.dir = isbnSort.dir==='asc' ? 'desc' : 'asc'; }
  else { isbnSort={col, dir:'asc'}; }
  renderISBNs();
}
function isbnSortIndicator(col){
  if(isbnSort.col!==col) return '<span class="isbn-sort-arrow isbn-sort-arrow-inactive">&#8645;</span>';
  return `<span class="isbn-sort-arrow">${isbnSort.dir==='asc'?'&#9650;':'&#9660;'}</span>`;
}
function renderISBNs(){
  const main=document.getElementById('main');
  const all=isbnFilter==='unassigned'?data.isbns.filter(r=>!r.assignedToTitleId&&!r.legacyArchived):data.isbns;
  // Sorted on a copy so data.isbns' own order (which round-trips to the
  // Sheet's row order via saveIsbn()) is never touched by a display choice —
  // same "sort a .slice(), never the source array" convention renderTitles()
  // already uses above for the Dashboard grid.
  if(isbnSort.col){
    const dirMul = isbnSort.dir==='asc' ? 1 : -1;
    all.sort((a,b)=>{
      if(isbnSort.col==='isbn'){
        return isbnNormalize(a.isbn).localeCompare(isbnNormalize(b.isbn), undefined, {numeric:true}) * dirMul;
      }
      // 'title' — sort by the assigned title's name. Unassigned/legacy-
      // archive rows have no real title text to sort on, so (regardless of
      // asc/desc direction) they're sent to the end rather than clustering
      // at the top on a descending sort, same "blanks never read as
      // smallest" reasoning dateSortKey() uses for date sorts elsewhere in
      // this file.
      const an=(a.assignedToTitleName||'').trim(), bn=(b.assignedToTitleName||'').trim();
      if(!an && !bn) return 0;
      if(!an) return 1;
      if(!bn) return -1;
      return an.localeCompare(bn, undefined, {sensitivity:'base'}) * dirMul;
    });
  }
  const rows=all.map((r)=>{
    const fmtBadge=r.format?`<span class="isbn-badge isbn-badge-${r.format.toLowerCase()}">${esc(r.format)}</span>`:'<span class="isbn-badge isbn-badge-other">—</span>';
    // Round 53 (2026-09-09, David-reported bug) — "Archive" was only ever
    // driven by legacyArchived, a flag that's TRUE solely for pre-system
    // pool rows that were never linked to a real Title record (no
    // assignedToTitleId). isbnAssign() force-sets legacyArchived=false the
    // instant an ISBN gets linked to a real title, and nothing ever flips
    // it back — so a linked title that later actually finishes (Status:
    // Complete, or the "In Print" Print Status override) could never show
    // Archive here no matter how done the book was (confirmed live: Hollywood
    // Haunts The World, Pink Tsunami, Born To Lose, Gathering of the Tribe:
    // Sex, JACKsploitation! — 5 titles / 10 rows, all Complete/Completed,
    // silently stuck showing the plain title instead of Archive). Same bug
    // shape as today's Progress Report / Dashboard card fixes: a real
    // completion signal exists (isPublishedForDisplay(), added earlier today
    // for exactly this "is this book actually done" question) but this
    // render path never checked it — display-only, legacyArchived itself is
    // left untouched (still means "no linked Title record") so nothing about
    // the persisted Sheet data changes.
    const linkedTitle = r.assignedToTitleId ? getTitle(r.assignedToTitleId) : null;
    const showArchive = r.legacyArchived || !!(linkedTitle && isPublishedForDisplay(linkedTitle));
    const assigned=showArchive?`<span class="isbn-legacy">Archive: ${esc(r.assignedToTitleName)}</span>`:r.assignedToTitleId?esc(r.assignedToTitleName):'<em style="color:var(--text-muted)">Unassigned</em>';
    const assignBtn=(!r.assignedToTitleId&&!r.legacyArchived)?`<button class="btn btn-sm" onclick="isbnAssign('${esc(r.isbn)}')">Assign to Title</button>`:'';
    return `<tr><td>${esc(r.isbn)}</td><td>${fmtBadge}</td><td class="isbn-assign-cell">${assigned} ${assignBtn}</td>
      <td><input type="checkbox" ${r.nielsenNotified?'checked':''} onchange="isbnNielsen('${esc(r.isbn)}',this.checked)"></td></tr>`;
  }).join('');
  main.innerHTML=`<div style="margin-bottom:18px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">
    <h2 style="font-family:var(--serif);font-weight:normal;font-size:1.3rem">ISBN Manager</h2>
    <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <label style="font-size:.85rem"><input type="radio" name="isbn-view-filter" value="all" ${isbnFilter==='all'?'checked':''} onchange="isbnFilter='all';renderISBNs()"> All ISBNs</label>
      <label style="font-size:.85rem"><input type="radio" name="isbn-view-filter" value="unassigned" ${isbnFilter==='unassigned'?'checked':''} onchange="isbnFilter='unassigned';renderISBNs()"> Unassigned Only</label>
      <button class="btn btn-sm" onclick="openAddISBN()">+ Add ISBN</button>
      <button class="btn btn-sm" onclick="openBulkAddISBN()">+ Bulk Add</button>
    </div>
  </div>
  ${!data.isbns.length?'<p style="color:var(--text3);margin-bottom:14px">The ISBNs tab is empty — per Marcus\'s delivery report, pool migration wasn\'t in his scope for this build. Whoever owns this needs to confirm where the live pool currently lives (e.g. the old ISBN Headpress.xlsx / Headpress Hub\'s local data) and import it here.</p>':''}
  <table class="isbn-table"><thead><tr>
    <th class="isbn-th-sortable" onclick="setIsbnSort('isbn')" title="Sort by ISBN Number">ISBN ${isbnSortIndicator('isbn')}</th>
    <th>Format</th>
    <th class="isbn-th-sortable" onclick="setIsbnSort('title')" title="Sort by Book Title">Assigned To ${isbnSortIndicator('title')}</th>
    <th>Nielsen Notified</th>
  </tr></thead>
  <tbody>${rows}</tbody></table>
  <div id="add-isbn-form" class="hidden" style="margin-top:14px;background:var(--surface);border-radius:var(--r8);padding:16px;box-shadow:var(--shadow-sm)">
    <div class="field-grid"><div class="field-group"><label class="field-label">ISBN</label><input type="text" id="new-isbn-val" placeholder="978-1-..."></div>
    <div class="field-group"><label class="field-label">Format</label><select id="new-isbn-fmt"><option value="">—</option><option value="PBK">PBK</option><option value="EBK">EBK</option><option value="HBK">HBK</option></select></div></div>
    <div style="margin-top:10px;display:flex;gap:8px"><button class="btn btn-primary btn-sm" onclick="confirmAddISBN()">Add</button><button class="btn btn-sm" onclick="document.getElementById('add-isbn-form').classList.add('hidden')">Cancel</button></div>
  </div>
  <div id="bulk-isbn-form" class="hidden" style="margin-top:14px;background:var(--surface);border-radius:var(--r8);padding:16px;box-shadow:var(--shadow-sm)">
    <div class="field-group"><label class="field-label">Format (applies to the whole batch)</label><select id="bulk-isbn-fmt"><option value="">—</option><option value="PBK">PBK</option><option value="EBK">EBK</option><option value="HBK">HBK</option></select></div>
    <div class="field-group" style="margin-top:10px"><label class="field-label">ISBNs — one per line (paste a batch of 25/50 at once)</label>
      <textarea id="bulk-isbn-vals" rows="10" placeholder="978-1-...&#10;978-1-...&#10;978-1-..." style="width:100%;font-family:monospace;font-size:.85rem"></textarea>
    </div>
    <div id="bulk-isbn-result" style="font-size:.8rem;color:var(--text3);margin-top:6px"></div>
    <div style="margin-top:10px;display:flex;gap:8px"><button class="btn btn-primary btn-sm" onclick="confirmBulkAddISBN()">Add All</button><button class="btn btn-sm" onclick="closeBulkAddISBN()">Cancel</button></div>
  </div>`;}

// ─── QUICK NOTES — LIST/INDEX VIEW (item 5, Round 2; reworked item 6,
// Round 3) ───
// Round 2: before this, the only way to know a title had a quick note at
// all was to open its detail view and scroll to notice the floating
// panel's "recent" list — there was no way to see, at a glance, which
// titles across the whole catalogue had notes. This dedicated view (its
// own header tab) confirmed exactly that "at a glance" ask — David just
// wanted confirmation it existed, which it does, no rework needed there.
//
// Round 3 (item 6): additive on top, per David's live follow-up while
// reviewing this build — each title's INDIVIDUAL active notes now render
// as their own row (not just a one-line "latest note" preview), each with
// a checkbox. Checking a note off is an ARCHIVE action, not a strikethrough
// -in-place toggle: the note leaves the Active list and moves to a
// separate Archived view (the toggle below), so David can still look back
// at what's been addressed rather than it just vanishing. Nothing is ever
// deleted — see archiveQuickNote()/restoreQuickNote() further down (near
// saveQuickNote()).
function setQnListMode(mode){ qnListMode=mode; renderQuickNotesList(); }
// Round 53 (2026-09-10, David-approved mockup: _mockups/
// quicknotes_david_jen_channel_mockup_2026-09-10.html — "approved as-is")
// — repurposed from a near-duplicate of Progress Report into a per-book
// David/Jen channel. Per-title grouping unchanged (mirrors Progress
// Report, per the mockup's own design note); what's new per group is an
// author avatar/tag on each note and an explicit "Mark Resolved" button
// (archiveQuickNote()/restoreQuickNote() — unchanged functions, this round
// just relabels Active/Archived as Open/Resolved and adds the author line).
// Defensive throughout: a note with no `author` (or a genuinely malformed
// entry from Jen's raw-Sheet Editor access — see jen_wallis_book_
// production_hub_access memory) renders as "Unknown" rather than breaking.
// ─── Round 78 (2026-10-15, David-approved) — Quick Notes, simple ───
// Every note goes to the other person (David → Jen, Jen → David) unless it's posted with
// "Note to self". Notes to self are shown ONLY to whoever wrote them (hidden in BPH; they still
// sit in the shared Sheet cell — David 15-10: "good enough as is"). Reply = a thread under the
// note (not for notes to self); a reply never resolves a note on its own. Filter: All / Notes to self.
let qnFilter='all';
function qnOther(a){ return a==='Jen'?'David':(a==='David'?'Jen':'the other person'); }
function qnIsSelf(n){
  if(!n) return false;
  if(n.self===true) return true; if(n.self===false) return false;
  const m=/^\s*(David|Jen)\s*>/i.exec(String(n.text||'')); const a=String(n.author||'').trim();
  return !!(m && a && m[1].toLowerCase()===a.toLowerCase());
}
function qnCanSee(n,me){ return !qnIsSelf(n) || !me || String(n.author||'')===me; }
function setQnFilter(f){ qnFilter=f; renderQuickNotesList(); }
function renderQuickNotesList(){
  const main=document.getElementById('main');
  const mode=qnListMode, me=getUserIdentity();
  const inMode=n=> n && (mode==='archived' ? n.archived : !n.archived) && qnCanSee(n,me);
  const allVis=[]; data.titles.forEach(t=>(t.quickNotes||[]).forEach(n=>{ if(inMode(n)) allVis.push(n); }));
  const selfCount=allVis.filter(qnIsSelf).length;
  const groups = data.titles
    .map(t=>({ t, notes:(t.quickNotes||[]).filter(n=> inMode(n) && (qnFilter==='all' || qnIsSelf(n))) }))
    .filter(g=>g.notes.length);
  const toggleHtml = `<div class="qn-tools">
    <div class="qn-mode-toggle">
      <button type="button" class="qn-mode-btn ${mode==='active'?'active':''}" onclick="setQnListMode('active')">Open</button>
      <button type="button" class="qn-mode-btn ${mode==='archived'?'active':''}" onclick="setQnListMode('archived')">Resolved</button>
    </div>
    <div class="qn-mode-toggle">
      <button type="button" class="qn-mode-btn ${qnFilter==='all'?'active':''}" onclick="setQnFilter('all')">All <span class="qn-c">${allVis.length}</span></button>
      <button type="button" class="qn-mode-btn qn-self-btn ${qnFilter==='self'?'active':''}" onclick="setQnFilter('self')">Notes to self <span class="qn-c">${selfCount}</span></button>
    </div></div>`;
  const headingHtml = `<h2 style="font-family:var(--serif);font-weight:600;font-size:1.3rem;color:var(--text-oncream);margin-bottom:6px">Quick Notes</h2>
    <p style="font-size:.85rem;color:var(--text-oncream-dim);margin-bottom:14px;max-width:680px;line-height:1.5">Per-book channel between David and Jen. Every note goes to the other person unless it's a Note to self, which only its writer sees. A note stays Open until someone clicks Mark Resolved. A reply on its own doesn't clear it.</p>`;
  const composeHtml = renderQnComposeHtml();
  if(!groups.length){
    const emptyMsg = qnFilter==='self' ? 'No notes to self here.' : (mode==='archived'
      ? 'Nothing resolved yet. Clicking Mark Resolved on an open note moves it here.'
      : 'Jot one against any title using the &#128221; button (bottom-right), or the box below. It\'ll show up here, grouped by title.');
    main.innerHTML=headingHtml+toggleHtml+`<div class="empty-state"><h3>No ${mode==='archived'?'resolved':'open'} notes</h3><p>${emptyMsg}</p></div>`+composeHtml;
    updateQuickNotesBadge();
    return;
  }
  const latestTs = g => Math.max.apply(null, g.notes.map(n=>new Date(n.ts).getTime()||0));
  groups.sort((a,b)=> latestTs(b) - latestTs(a));
  const authorClass = a => a==='David' ? 'david' : (a==='Jen' ? 'jen' : 'unknown');
  const authorInitial = a => a==='David' ? 'D' : (a==='Jen' ? 'JW' : '?');
  const fmtD = ts => { const d=new Date(ts); return isNaN(d)?'':d.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}); };
  const groupsHtml = groups.map(({t,notes})=>{
    const sortedNotes = notes.slice().sort((a,b)=>new Date(b.ts)-new Date(a.ts));
    const vis = (t.quickNotes||[]).filter(n=>n && qnCanSee(n,me));
    const countLabel = `${vis.filter(n=>!n.archived).length} open &middot; ${vis.filter(n=>n.archived).length} resolved`;
    const noteRows = sortedNotes.map(n=>{
      const author = n.author || '', aCls = authorClass(author), self = qnIsSelf(n);
      const avatar = `<div class="qn2-avatar ${aCls}">${esc(authorInitial(author))}</div>`;
      const who = self ? `<span class="qn-self-tag">Note to self</span>` : (author?`<span class="qn-to">&rarr; ${esc(qnOther(author))}</span>`:'');
      const statusPill = mode==='active' ? `<span class="qn-note-status open">Open</span>` : `<span class="qn-note-status resolved">Resolved</span>`;
      const replies = (n.replies||[]);
      const thread = replies.length ? `<div class="qn-thread">${replies.map(r=>`<div class="qn-reply"><div class="qn2-avatar ${authorClass(r.author)}">${esc(authorInitial(r.author))}</div><div class="qn-reply-b"><span class="qn-note-author ${authorClass(r.author)}">${esc(r.author||'Unknown')}</span><span class="qn-note-date">${esc(fmtD(r.ts))}</span><div class="qn-reply-text">${esc(r.text)}</div></div></div>`).join('')}</div>` : '';
      const actions = mode==='active'
        ? `${self?'':`<button type="button" class="qn-reply-btn" onclick="event.stopPropagation();qnOpenReply('${t.id}','${n.id}')">&#8617; Reply${replies.length?' ('+replies.length+')':''}</button>`}<button type="button" class="qn-resolve-btn" onclick="event.stopPropagation();archiveQuickNote('${t.id}','${n.id}')">Mark Resolved</button>`
        : `<button type="button" class="qn-restore-btn" onclick="event.stopPropagation();restoreQuickNote('${t.id}','${n.id}')">&#8635; Reopen</button>`;
      return `<div class="qn-note-row${mode==='archived'?' archived':''}${self?' qn-is-self':''}" id="qn-row-${n.id}">
          ${avatar}
          <div class="qn-note-text-wrap">
            <div class="qn-note-top"><span class="qn-note-author ${aCls}">${esc(author||'Unknown')}</span>${who}<span class="qn-note-date">${esc(fmtD(n.ts))}</span>${statusPill}</div>
            <span class="qn-note-text">${esc(n.text)}</span>
            ${thread}<div id="qn-rb-${n.id}"></div>
            <div class="qn-acts">${actions}</div>
          </div>
        </div>`;
    }).join('');
    return `<div class="qn-group">
      <div class="qn-group-header" onclick="gotoDetail('${t.id}')">
        <span class="qn-list-title">${esc(t.title)}</span>
        <span class="qn-list-count has-open">${countLabel}</span>
      </div>
      <div class="qn-group-notes">${noteRows}</div>
    </div>`;
  }).join('');
  main.innerHTML=headingHtml+toggleHtml+groupsHtml+composeHtml;
  updateQuickNotesBadge();
}
function qnOpenReply(titleId,noteId){
  if(!getUserIdentity()){ ensureUserIdentity(()=>qnOpenReply(titleId,noteId)); return; }
  const box=document.getElementById('qn-rb-'+noteId); if(!box) return;
  box.innerHTML=`<div class="qn-reply-box"><textarea id="qn-rt-${noteId}" placeholder="Reply…"></textarea><div class="qn-reply-acts"><button type="button" class="btn btn-sm" onclick="renderQuickNotesList()">Cancel</button><button type="button" class="btn btn-primary btn-sm" onclick="qnSendReply('${titleId}','${noteId}')">Reply</button></div></div>`;
  const ta=document.getElementById('qn-rt-'+noteId); if(ta) ta.focus();
}
function qnSendReply(titleId,noteId){
  const ta=document.getElementById('qn-rt-'+noteId); if(!ta) return; const text=ta.value.trim(); if(!text) return;
  const t=getTitle(titleId); if(!t||!t.quickNotes) return; const n=t.quickNotes.find(x=>x.id===noteId); if(!n) return;
  if(!Array.isArray(n.replies)) n.replies=[];
  n.replies.push({id:uid(),ts:new Date().toISOString(),author:getUserIdentity()||'',text});
  saveTitle(titleId); // immediate, like posting a note
  renderQuickNotesList();
}
function qnNewNote(text,self){ return {id:uid(),ts:new Date().toISOString(),text,author:getUserIdentity(),archived:false,archivedTs:'',self:!!self,replies:[]}; }
// Round 53 compose box, Round 78: two buttons — "Post to <other>" and "Note to self".
function renderQnComposeHtml(){
  const titleOpts = data.titles.slice().sort((a,b)=>a.title.localeCompare(b.title)).map(t=>`<option value="${t.id}">${esc(t.title)}</option>`).join('');
  const who=getUserIdentity();
  const idLine = who
    ? `Posting as <b style="color:var(--text)">${esc(who)}</b> <button type="button" class="qn-identity-link" onclick="showIdentityModal()">change</button>`
    : `<button type="button" class="qn-identity-link" style="margin-left:0" onclick="showIdentityModal()">Set who's posting…</button>`;
  return `<div class="qn-compose-inline">
    <div style="font-size:.68rem;text-transform:uppercase;letter-spacing:.05em;color:var(--text3);font-weight:700;margin-bottom:8px">New note</div>
    <div class="qn-compose-inline-row">
      <select id="qn-tab-title-select">${titleOpts}</select>
      <span style="font-size:.76rem;color:var(--text3)">${idLine}</span>
    </div>
    <textarea id="qn-tab-text" placeholder="Write a note…" style="width:100%;min-height:60px;margin-bottom:8px"></textarea>
    <div class="qn-post-row"><button class="btn btn-sm qn-btn-self" onclick="saveQnTabNote(true)">Note to self</button><button class="btn btn-primary btn-sm" onclick="saveQnTabNote(false)">Post to ${esc(who?qnOther(who):'the other person')}</button></div>
  </div>`;
}
function saveQnTabNote(self){
  if(!getUserIdentity()){ ensureUserIdentity(()=>saveQnTabNote(self)); return; }
  const sel=document.getElementById('qn-tab-title-select');
  const textEl=document.getElementById('qn-tab-text');
  if(!sel||!textEl)return;
  const text=textEl.value.trim();
  if(!text)return;
  const t=getTitle(sel.value);if(!t)return;
  if(!t.quickNotes)t.quickNotes=[];
  t.quickNotes.push(qnNewNote(text,self));
  saveTitle(t.id);
  renderQuickNotesList();
}

// ─── ISBN DUPLICATE-PREVENTION (Round 7, item 3a) ───
// Normalises an ISBN for comparison — strips hyphens/spaces so
// "978-1-915316-62-2" and "9781915316622" are recognised as the same
// number (typed formatting shouldn't be able to sneak a real duplicate
// past the check).
function isbnNormalize(s){ return String(s||'').toUpperCase().replace(/[^0-9X]/g,''); }
// Returns the conflicting data.isbns record if `value` is already assigned
// to a title OTHER than titleId, or null if there's no conflict (blank
// value, no match, or the match is this same title — e.g. re-saving its
// own already-assigned ISBN shouldn't trip a false warning).
function findIsbnConflict(titleId, value){
  const norm=isbnNormalize(value);
  if(!norm) return null;
  return (data.isbns||[]).find(r=>r.assignedToTitleId && r.assignedToTitleId!==titleId && isbnNormalize(r.isbn)===norm) || null;
}
function onIsbnFieldInput(titleId,field,value){
  fc(titleId,'commercial.'+field,value);
  const warnEl=document.getElementById('isbn-dup-warn-'+titleId+'-'+field);
  if(!warnEl) return;
  const conflict=findIsbnConflict(titleId,value);
  warnEl.innerHTML = conflict
    ? '<span class="cover-url-warn">&#9888; Already assigned to “'+esc(conflict.assignedToTitleName||conflict.assignedToTitleId)+'” — check this isn\'t a duplicate.</span>'
    : '';
}
// On leaving the field with a conflict still present, require an explicit
// "yes, really" via confirm() rather than silently letting a duplicate
// through — reverts the field back to blank on Cancel. This is the
// "block/require confirmation" half of the brief; the inline warning above
// is the "warn" half, shown live as soon as a match appears.
function onIsbnFieldBlur(titleId,field,inputEl){
  const conflict=findIsbnConflict(titleId,inputEl.value);
  if(!conflict) return;
  const ok=confirm('The ISBN "'+inputEl.value.trim()+'" is already assigned to "'+(conflict.assignedToTitleName||conflict.assignedToTitleId)+'".\n\nUse it here too anyway, creating a duplicate?');
  if(!ok){
    inputEl.value='';
    fc(titleId,'commercial.'+field,'');
    const warnEl=document.getElementById('isbn-dup-warn-'+titleId+'-'+field);
    if(warnEl) warnEl.innerHTML='';
  }
}

// ─── ISBN ASSIGN FROM DETAIL ───
function openPool(titleId,field,label){
  assignCtx={titleId,field,label};
  document.getElementById('isbn-assign-label').textContent='Assigning to: '+label;
  document.querySelectorAll('input[name="isbnfmt"]').forEach(r=>{if(r.value==='')r.checked=true;});
  renderISBNPoolList();
  document.getElementById('isbn-pool-modal').classList.remove('hidden');
}
function renderISBNPoolList(){
  const fmtEl=document.querySelector('input[name="isbnfmt"]:checked');
  const fmt=fmtEl?fmtEl.value:'';
  let avail=data.isbns.filter(r=>!r.assignedToTitleId&&!r.legacyArchived);
  if(fmt)avail=avail.filter(r=>r.format===fmt||(!r.format&&fmt===''));
  const el=document.getElementById('isbn-pool-list');
  if(!avail.length){el.innerHTML='<p style="padding:12px;color:var(--text3);font-size:.85rem">No unassigned ISBNs available for this format.</p>';return;}
  // 2026-08-11 (item 4b) — root cause of "genuinely hard to read" (Team
  // Inbox/Assign from ISBN Pool.png): the ISBN <span> had no explicit
  // `color` set at all, so it fell through to body{color:var(--text-oncream)}
  // — the light cream tone meant for THIS app's dark page chrome — instead
  // of a colour meant for text on a light surface. This modal (.modal) is a
  // white surface, so that cream text rendered as pale, barely-visible
  // near-white-on-white. Fixed by giving it an explicit --text colour, same
  // as every other real value shown on a light card surface in this app.
  el.innerHTML=avail.map(r=>`<div style="padding:8px 12px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px;cursor:pointer" onclick="pickISBN('${esc(r.isbn)}')" onmouseover="this.style.background='var(--bg2)'" onmouseout="this.style.background=''">
    <span style="font-family:monospace;font-size:.85rem;color:var(--text)">${esc(r.isbn)}</span>
    <span class="isbn-badge isbn-badge-${(r.format||'other').toLowerCase()}">${r.format||'—'}</span>
  </div>`).join('');
}
function pickISBN(isbn){
  if(!assignCtx)return;
  fc(assignCtx.titleId,assignCtx.field,isbn);
  const rec=data.isbns.find(r=>r.isbn===isbn);
  // Round 63 (2026-10-09, David-approved): the ISBN takes the format of the
  // field it was assigned into (PBK/HBK/EBK). Only fills a BLANK format —
  // an existing, different format is never overwritten, just warned about.
  let fmtWarn='';
  if(rec){
    const t=getTitle(assignCtx.titleId);rec.assignedToTitleId=assignCtx.titleId;rec.assignedToTitleName=t?t.title:assignCtx.titleId;
    const fieldFmt=isbnFieldFormat(assignCtx.field);
    if(fieldFmt){
      const cur=(rec.format||'').trim().toUpperCase();
      if(!cur) rec.format=fieldFmt;
      else if(cur!==fieldFmt) fmtWarn='Heads up: '+isbn+' is listed as '+cur+' in the ISBN pool, but you assigned it to the '+fieldFmt+' field.\n\nThe assignment has been made; the pool format was left as '+cur+'. Check which is right.';
    }
    saveIsbn(rec);
  }
  const inputId=`f-${assignCtx.titleId}-${assignCtx.field.replace(/\./g,'-').replace('commercial-','')}`;
  const inp2=document.getElementById(inputId);if(inp2)inp2.value=isbn;
  document.getElementById('isbn-pool-modal').classList.add('hidden');
  debouncedSave(assignCtx.titleId);
  if(fmtWarn) alert(fmtWarn);
}
// Round 63 — maps a title ISBN field ('commercial.isbnPbk' or 'isbnPbk') to its pool format.
function isbnFieldFormat(field){
  const f=String(field||'').replace(/^commercial\./,'');
  return {isbnPbk:'PBK',isbnHbk:'HBK',isbnEbk:'EBK'}[f]||'';
}

// ─── ISBN MANAGER ACTIONS ───
function isbnAssign(isbn){
  const rec=data.isbns.find(r=>r.isbn===isbn);if(!rec)return;
  const titles=data.titles.map(t=>`<option value="${t.id}">${esc(t.title)}</option>`).join('');
  const d=document.createElement('div');d.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:250;display:flex;align-items:center;justify-content:center';
  d.innerHTML=`<div style="background:#fff;border-radius:8px;padding:24px;max-width:400px;width:100%;box-shadow:0 4px 18px rgba(0,0,0,.13)"><h3 style="font-family:var(--serif);font-weight:normal;margin-bottom:12px">Assign ${esc(isbn)}</h3><select id="isbn-assign-sel" style="width:100%;margin-bottom:14px">${titles}</select><div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn" onclick="this.closest('div[style]').remove()">Cancel</button><button class="btn btn-primary" onclick="confirmISBNAssign('${esc(isbn)}');this.closest('div[style]').remove()">Assign</button></div></div>`;
  document.body.appendChild(d);
}
function confirmISBNAssign(isbn){
  const sel=document.getElementById('isbn-assign-sel');if(!sel)return;
  const tid=sel.value;const t=getTitle(tid);if(!t)return;
  const rec=data.isbns.find(r=>r.isbn===isbn);if(!rec)return;
  rec.assignedToTitleId=tid;rec.assignedToTitleName=t.title;rec.legacyArchived=false;
  saveIsbn(rec);renderISBNs();
}
function isbnNielsen(isbn,checked){
  const rec=data.isbns.find(r=>r.isbn===isbn);if(rec){rec.nielsenNotified=checked;saveIsbn(rec);}
}
function openAddISBN(){
  document.getElementById('bulk-isbn-form').classList.add('hidden');
  document.getElementById('add-isbn-form').classList.remove('hidden');
}
function confirmAddISBN(){
  const v=document.getElementById('new-isbn-val').value.trim();if(!v)return;
  const fmt=document.getElementById('new-isbn-fmt').value;
  const rec={isbn:v,format:fmt,assignedToTitleId:'',assignedToTitleName:'',nielsenNotified:false,legacyArchived:false,_row:null};
  data.isbns.push(rec);saveIsbn(rec);renderISBNs();
}

// ─── ISBN BULK ADD (Round 7, item 3b) ───
// confirmAddISBN() above only ever handled one ISBN at a time — no way to
// load a fresh batch of 25/50 newly-purchased ISBNs in one go. This feeds
// the exact same data.isbns / saveIsbn() path as the single-add flow above,
// just looped over a pasted textarea (one ISBN per line) with one format
// selector shared across the whole batch, per the brief.
function openBulkAddISBN(){
  document.getElementById('add-isbn-form').classList.add('hidden');
  document.getElementById('bulk-isbn-form').classList.remove('hidden');
  const r=document.getElementById('bulk-isbn-result');if(r)r.textContent='';
}
function closeBulkAddISBN(){
  document.getElementById('bulk-isbn-form').classList.add('hidden');
  const ta=document.getElementById('bulk-isbn-vals');if(ta)ta.value='';
  const r=document.getElementById('bulk-isbn-result');if(r)r.textContent='';
}
function confirmBulkAddISBN(){
  const ta=document.getElementById('bulk-isbn-vals');
  const fmt=document.getElementById('bulk-isbn-fmt').value;
  const lines=(ta.value||'').split('\n').map(s=>s.trim()).filter(Boolean);
  if(!lines.length)return;
  // De-dupe against both the existing pool and other lines in this same
  // pasted batch (a normalised-ISBN comparison, same as findIsbnConflict())
  // — pasting a batch of 25/50 is exactly the situation where an accidental
  // repeat is easy to miss by eye.
  const existing=new Set((data.isbns||[]).map(r=>isbnNormalize(r.isbn)));
  const seenInBatch=new Set();
  let added=0, skipped=0;
  lines.forEach(v=>{
    const norm=isbnNormalize(v);
    if(!norm || existing.has(norm) || seenInBatch.has(norm)){ skipped++; return; }
    seenInBatch.add(norm);
    const rec={isbn:v,format:fmt,assignedToTitleId:'',assignedToTitleName:'',nielsenNotified:false,legacyArchived:false,_row:null};
    data.isbns.push(rec);saveIsbn(rec);
    added++;
  });
  // renderISBNs() rebuilds the whole ISBN Manager view (needed so the
  // newly-added rows show up in the table), which wipes/re-hides the bulk
  // form along with everything else — so the result message has to be
  // written AFTER the re-render, into the freshly-built DOM, with the form
  // reopened so the confirmation is actually visible rather than flashing
  // and vanishing.
  renderISBNs();
  document.getElementById('bulk-isbn-form').classList.remove('hidden');
  const resultEl=document.getElementById('bulk-isbn-result');
  if(resultEl) resultEl.textContent=added+' ISBN'+(added===1?'':'s')+' added'+(skipped?', '+skipped+' skipped (blank or already in the pool)':'')+'.';
}

// ─── FIELD CHANGE ───
function fc(titleId,path,value){
  const t=getTitle(titleId);if(!t)return;
  const parts=path.split('.');let obj=t;
  for(let i=0;i<parts.length-1;i++){if(!obj[parts[i]])obj[parts[i]]={};obj=obj[parts[i]];}
  obj[parts[parts.length-1]]=value;
  debouncedSave(titleId);updateSectionHeaders(titleId);
  if(SCB_CAPS[path]) updateScbCount(titleId,path,value); // Round 65
  if(path==='content.sellingPointsUK' && typeof spWordsUpdate==='function') spWordsUpdate(titleId); // Round 73
}
function stageChange(titleId,idx,field,value){
  const t=getTitle(titleId);if(!t)return;
  t.pipeline.stages[idx][field]=value;debouncedSave(titleId);updateSectionHeaders(titleId);
}
// Round 12, item 2d (2026-08-12) — Production Pipeline stage status set
// changed from 3 values to these exact 4, in this exact order, per David's
// brief. 'Not Required' is new — styled identically to 'Complete' (same
// sage/green, see .stage-not-required in index.html) since both mean
// "nothing outstanding here" in the pipeline view, distinct from Not
// Started/In Progress which still need attention. Every place elsewhere in
// this file that reads pipeline stage status for "is this stage done"
// purposes (dotColor, doneStages progress count in renderCard, the pipeline
// section's overall-complete check in getSectionStatus) is updated
// alongside this to treat 'Not Required' the same as 'Complete', per that
// same stated equivalence — not just the button colour.
const PIPELINE_STAGE_STATUSES=['Not Started','In Progress','Complete','Not Required'];
function cycleStage(titleId,idx){
  const t=getTitle(titleId);if(!t)return;
  const s=PIPELINE_STAGE_STATUSES;
  const cur=s.indexOf(t.pipeline.stages[idx].status);
  t.pipeline.stages[idx].status=s[(cur+1)%s.length];
  const btn=document.querySelector(`[data-stage-btn="${titleId}-${idx}"]`);
  if(btn){const ns=t.pipeline.stages[idx].status;btn.textContent=ns;btn.className='stage-btn stage-'+ns.toLowerCase().replace(/ /g,'-');}
  const strip=document.getElementById(`detail-strip-${titleId}`);
  if(strip)strip.innerHTML=t.pipeline.stages.map((ss,i)=>`<div class="detail-p-dot" style="background:${dotColor(ss.status)}" title="${esc(ss.name)}: ${esc(ss.status)}" onclick="cycleStage('${titleId}',${i})"></div>`).join('');
  // Round 10, item 1 — a stage moving off 'Not Started' is exactly the
  // trigger item 1 asks for; re-evaluate Status auto-derivation now. Full
  // renderDetail() only when Status itself actually changed as a result (a
  // rare, meaningful transition — same "full re-render on a rare/deliberate
  // change" reasoning used for onImprintChange/onStatusChange above); every
  // OTHER stage click keeps the lightweight per-element DOM patch above so
  // rapid cycling doesn't lose scroll position.
  if(applyStatusAutoRules(t)){
    debouncedSave(titleId);updateSectionHeaders(titleId);
    renderDetail();
    return;
  }
  debouncedSave(titleId);updateSectionHeaders(titleId);
}
function checklistChange(titleId,idx,checked){
  const t=getTitle(titleId);if(!t)return;
  t.productionNotes.checklist[idx].checked=checked;
  const item=document.getElementById(`chk-${titleId}-${idx}`)?.closest('.check-item');
  if(item)item.classList.toggle('done',checked);
  debouncedSave(titleId);updateSectionHeaders(titleId);
}
function onStreetDateChange(titleId,value){
  const t=getTitle(titleId);if(!t)return;
  t.dates.streetDate=value;
  if(t.dates.autoPrintDate){
    t.dates.printDate='';
    const pdInput=document.getElementById(`f-${titleId}-printDate`);
    if(pdInput){pdInput.value=effPrintDate(t);syncDateDisplay(pdInput);}
    updateDaysDisplay(titleId);
  }
  debouncedSave(titleId);updateSectionHeaders(titleId);
}
function onAutoPrint(titleId,checked){
  const t=getTitle(titleId);if(!t)return;
  t.dates.autoPrintDate=checked;
  const pdInput=document.getElementById(`f-${titleId}-printDate`);
  if(pdInput){pdInput.readOnly=checked;if(checked){pdInput.value=effPrintDate(t);syncDateDisplay(pdInput);}}
  updateDaysDisplay(titleId);debouncedSave(titleId);
}
// 2026-08-11 (item 3 fix) — this used to carry its OWN separate, simpler
// day-count calculation, completely independent of computeDayInfo() — so it
// neither knew about isPublished() (a published title with a stale past
// print date would still say "OVERDUE" here, even though the main Print
// Status badge said "Published") nor, now, about the new printStatusOverride
// lock: changing Street Date or the auto-calculate checkbox would silently
// blow this element's display back to a raw date calculation, stomping over
// a manual override David had just set, until the next full renderDetail().
// Fixed by making this just another caller of computeDayInfo() — the single
// source of truth every other Print-Status-reading surface in the app
// already uses (renderDates, renderCard, the print-timing filter, both
// exports) — instead of a second, drifting copy of the same logic.
function updateDaysDisplay(titleId){
  const t=getTitle(titleId);if(!t)return;
  const el=document.getElementById(`f-${titleId}-daysToprint`);
  if(el){
    const info=computeDayInfo(t);
    const colorVar={ok:'var(--sage)',notice:'var(--amber-border)','due-soon':'#B8722E',overdue:'var(--terra)',neutral:'var(--text3)'}[info.colorClass]||'var(--text3)';
    el.innerHTML=`<span style="color:${colorVar};font-weight:600">${esc(info.kind==='overdue'?'OVERDUE — '+info.label:info.label)}</span>`;
  }
  // Round 43 (2026-09-04), MOCKUP — keep the title block's read-only Print
  // Status pill (printStatusPill(t)) in lockstep with this same
  // computeDayInfo(t) value. Every existing call site of this function
  // (Print Status override change, Street Date change, the auto-calculate
  // print-date checkbox) is exactly the set of things that can move
  // computeDayInfo's answer, so hanging this off updateDaysDisplay rather
  // than adding parallel calls everywhere keeps it a single choke point —
  // same reasoning the function's own original design already used for the
  // Dates & Scheduling display just above.
  const pillEl=document.getElementById(`print-status-pill-${titleId}`);
  if(pillEl){
    const {label,bgVar,borderVar}=printStatusPillParts(t);
    pillEl.textContent=label;
    pillEl.style.background=`var(${bgVar})`;
    pillEl.style.color=`var(${borderVar})`;
  }
  // Round 43 (2026-09-04), MOCKUP — same live-update, for the short
  // "OVERDUE"/label span that sits inside the streetbox line right under
  // Street/Print dates (renderDetail's daysHtml/streetPrintHtml — only
  // rendered at all when there's something to say, see suppressGenericNoDate
  // there, so this can legitimately be absent).
  const streetboxEl=document.getElementById(`streetbox-days-${titleId}`);
  if(streetboxEl){
    const info=computeDayInfo(t);
    streetboxEl.className=`card-deadline ${info.colorClass}`;
    streetboxEl.textContent = info.kind==='overdue' ? 'OVERDUE' : info.label;
  }
}
// Item 3 — the new manual-override control (renderDates()'s
// #f-<id>-printStatusOverride select). Empty value = back to Auto (fully
// re-derived from Print Date every render, exactly as before this fix
// existed); any other value locks Print Status to that literal label until
// changed back, same "sticks until deliberately changed" contract as
// Status/statusAuto elsewhere in this app.
function onPrintStatusOverrideChange(titleId,value){
  const t=getTitle(titleId);if(!t)return;
  // Round 44 — routed through applyUnifiedStatus() now instead of setting
  // dates.printStatusOverride directly, so the legacy t.status field (still
  // read by isPublished()/Progress Report/the real Sheet export) stays in
  // lockstep with whatever's picked in this one merged control.
  applyUnifiedStatus(t, value);
  updateDaysDisplay(titleId);
  debouncedSave(titleId);updateSectionHeaders(titleId);
}
function updateSectionHeaders(titleId){
  const t=getTitle(titleId);if(!t)return;
  SECTION_KEYS.forEach(key=>{
    const el=document.getElementById(`asec-${titleId}-${key}`);if(!el)return;
    const hdr=el.querySelector('.accord-header');
    if(hdr){hdr.className='accord-header stripe-'+getSectionStatus(t,key);}
  });
}
function printerContactChange(titleId,idx,field,value){
  const t=getTitle(titleId);if(!t)return;
  t.print.printerContacts[idx][field]=value;debouncedSave(titleId);
}
function addPrinterContact(titleId){
  const t=getTitle(titleId);if(!t)return;
  // Round 61 — a brand-new contact always goes into the plain/"More
  // Contacts" list, never auto-featured (matches David's brief: "+ Add
  // Printer Contact" stays exactly where it is, adding into the More
  // Contacts list).
  t.print.printerContacts.push({name:'',email:'',priceRequested:'',notes:'',featured:false});debouncedSave(titleId);renderDetail();
}
function removePrinterContact(titleId,idx){
  const t=getTitle(titleId);if(!t)return;
  t.print.printerContacts.splice(idx,1);debouncedSave(titleId);renderDetail();
}
// Round 61 — More Contacts starts collapsed per title (moreContactsOpenIds
// itself declared up near other module state, top of file); this Set just
// tracks which titles have been expanded in this browser session (not
// persisted — reopening the app defaults back to collapsed, matching
// David's brief). Toggled directly via classList rather than a full
// renderDetail() so an open textarea/input mid-edit elsewhere in the box
// doesn't lose focus.
function toggleMoreContacts(titleId){
  if(moreContactsOpenIds.has(titleId)) moreContactsOpenIds.delete(titleId); else moreContactsOpenIds.add(titleId);
  const btn=document.getElementById('f-'+titleId+'-moreContactsToggle');
  const body=document.getElementById('f-'+titleId+'-moreContactsBody');
  if(btn) btn.classList.toggle('open');
  if(body) body.classList.toggle('open');
}

// ─── FILES & LINKS ACTIONS ───
// ─── ADD TITLE ───
function openAddTitle(){document.getElementById('add-title-modal').classList.remove('hidden');}
async function confirmAddTitle(){
  const titleVal=document.getElementById('new-title').value.trim();if(!titleVal)return;
  const t=defTitle({
    title:titleVal,
    subtitle:document.getElementById('new-subtitle').value.trim(),
    authors:document.getElementById('new-authors').value.trim(),
    imprint:document.getElementById('new-imprint').value
  });
  // Round 44 — the modal's Status field now speaks the same merged
  // vocabulary as everywhere else (see index.html's #new-status options),
  // so it's applied the same way as any other change to this control:
  // through applyUnifiedStatus(), not a raw t.status assignment. An empty
  // pick (the default "Not Scheduled") leaves the title on Auto, same as
  // defTitle()'s own untouched default.
  applyUnifiedStatus(t, document.getElementById('new-status').value);
  data.titles.push(t);
  document.getElementById('add-title-modal').classList.add('hidden');
  ['new-title','new-subtitle','new-authors'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  gotoDetail(t.id);
  await saveTitle(t.id); // append immediately (not debounced) so _row is assigned right away
}

// ─── DELETE TITLE (Round 9, item 2) ───
// Confirmed via code search before writing any of this: no delete/remove-
// title function existed anywhere in the app — a title could be created
// (confirmAddTitle above) but never removed, so a test title had nowhere
// to go. This is genuinely destructive and per-title (unlike e.g.
// removePrinterContact, which just drops one entry from a sub-list within
// a title), so it gets its own real confirmation modal rather than a
// single confirm() dialog — David has to type the title's exact name
// before the button even enables, the same friction pattern GitHub/similar
// tools use for "delete this repo"-class actions, specifically so it can't
// be triggered by one stray/fast click.
let pendingDeleteTitleId=null;
function openDeleteConfirm(titleId){
  const t=getTitle(titleId);if(!t)return;
  pendingDeleteTitleId=titleId;
  const body=document.getElementById('delete-confirm-body');
  if(body){
    body.innerHTML = `<p>You're about to permanently delete:</p>
      <p class="delete-confirm-title">"${esc(t.title)}"${t.authors?' — '+esc(contributorLabel(t)):''}</p>
      <p>This removes the ENTIRE title record from the live Sheet: every field on this page for this title — Content text, the production checklist, print/publicity/TOC notes, dates, ISBN values, cover and folder links, quick notes, everything. It does not touch the ISBN pool, the Blocks list, or any other separate tracker sheet — only this one title's row.</p>
      <p><strong>This cannot be undone from inside the app.</strong> To confirm, type the title exactly as shown above:</p>
      <input type="text" id="delete-confirm-input" placeholder="Type the title name to confirm" autocomplete="off" oninput="onDeleteConfirmInput()">`;
  }
  const confirmBtn=document.getElementById('confirm-delete-btn');
  if(confirmBtn){confirmBtn.disabled=true;confirmBtn.textContent='Delete Title';}
  document.getElementById('delete-confirm-modal').classList.remove('hidden');
  const input=document.getElementById('delete-confirm-input');
  if(input) input.focus();
}
function onDeleteConfirmInput(){
  const t=getTitle(pendingDeleteTitleId);if(!t)return;
  const el=document.getElementById('delete-confirm-input');
  const btn=document.getElementById('confirm-delete-btn');
  if(btn) btn.disabled = !el || el.value.trim()!==t.title.trim();
}
function closeDeleteConfirm(){
  document.getElementById('delete-confirm-modal').classList.add('hidden');
  pendingDeleteTitleId=null;
}
async function confirmDeleteTitle(){
  const titleId=pendingDeleteTitleId;
  const t=getTitle(titleId);if(!t)return;
  // Cancel any live debounce timer for the title about to be deleted — a
  // stray saveTitle() firing after the row is gone would either error
  // harmlessly (no _row) or, worse, write into whatever row now occupies
  // that index post-delete-shift. Same saveTimers map the 2026-08-11
  // debounce fix introduced (see debouncedSave()/flushPendingSave() above).
  clearTimeout(saveTimers[titleId]); delete saveTimers[titleId]; pendingSaveTitleIds.delete(titleId);
  const btn=document.getElementById('confirm-delete-btn');
  if(btn){btn.disabled=true;btn.textContent='Deleting…';}
  if(devMode){
    // Preview sandbox only — same guard used by saveTitle/saveIsbn, no
    // network write ever happens in devMode, so just drop it from the
    // in-memory array so the UI still demonstrates the flow.
    data.titles=data.titles.filter(x=>x.id!==titleId);
    closeDeleteConfirm();
    gotoTitles();
    return;
  }
  try{
    if(t._row){
      // The real Sheets-side delete — see sheetsDeleteRow above for why
      // this is a full deleteDimension row removal rather than a client-
      // side splice (which would just reappear on the next load/reload,
      // exactly the gap this brief called out).
      // Round 118 — delete the right row, and only if nobody changed it since BPH read it.
      await saveChains[titleId];
      const now = await locateTitleRow(t);
      if(now && !bphRowUnchanged(t, now)) throw new Error('this title has changed since BPH read it (reload BPH first)');
      if(now) await sheetsDeleteRow(CFG.TITLES_SHEET_ID, 'Titles', t._row);
    }
    // t._row can legitimately be unset only if a brand-new title's initial
    // saveTitle() append (confirmAddTitle above) somehow never completed —
    // in that case there's nothing on the Sheet to delete yet, so just
    // drop the local object.
    closeDeleteConfirm();
    gotoTitles();
    // Re-fetch everything from the Sheet so every remaining title's cached
    // _row is recomputed against the post-delete layout — deleteDimension
    // physically shifts every row below the deleted one up by one, which
    // would otherwise leave other titles' _row stale for the rest of this
    // session (see the long comment on sheetsDeleteRow).
    await loadAllData();
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent='Delete Title';}
    showReconnect('Delete failed: '+e.message+' — the title has NOT been removed from the Sheet.');
    console.error(e);
  }
}

// ─── MANAGE RELEASE BLOCKS (2026-08-20 round, item 4) ───
// David asked for a way to delete a release Block once it's empty (zero
// titles assigned). Checked first, per standard practice on this project,
// rather than assuming: Blocks are a real stored entity — the live "Blocks"
// tab (block_id/block_name/sortOrder/notes), not a label derived on the fly
// from title data (see the RELEASE BLOCKS section above, and Marcus Webb's
// 2026-07-27 live verification) — so "delete a block" is unambiguous: it's
// exactly one row removed from that tab, via the same sheetsDeleteRow()
// path DELETE TITLE already uses above.
//
// One real wrinkle found while checking the live data (see
// mia_check_blocks_and_counts.py output, 2026-08-20): as of today every one
// of the 6 live blocks has at least one title on it, so there is currently
// no empty block to delete against live — flagged to Thomas/David in the
// handoff report rather than silently skipping the feature. Verified this
// works end-to-end instead against dev-sample data (loadDevSampleData's 3
// sample titles carry no blockId at all, so all 5 sample blocks are
// genuinely empty there) — Delete is live and enabled for every one of
// them in that preview.
//
// UI: a "Manage Release Blocks…" link under the Block filter select (see
// index.html) opens a small modal listing EVERY block from data.blocks
// (not just the ones with titles — unlike the filter dropdown above, an
// empty block by definition never appears there), each with its live title
// count and a Delete button that's only enabled at zero.
function renderManageBlocksList(){
  const wrap=document.getElementById('manage-blocks-list'); if(!wrap) return;
  const counts={};
  data.titles.forEach(t=>{ if(t.blockId) counts[t.blockId]=(counts[t.blockId]||0)+1; });
  const sorted = sortBlocksNewestFirst(data.blocks||[]);
  if(!sorted.length){ wrap.innerHTML='<p style="color:var(--text3);font-size:.85rem">No release blocks exist yet.</p>'; return; }
  wrap.innerHTML = sorted.map(b=>{
    const n = counts[b.block_id]||0;
    const canDelete = n===0;
    return `<div class="manage-block-row">
      <div class="manage-block-name">${esc(b.block_name)}</div>
      <div class="manage-block-count">${n} title${n===1?'':'s'}</div>
      <button class="btn btn-sm" ${canDelete?'':'disabled'} title="${canDelete?'Delete this empty block':'Move every title off this block first'}" onclick="confirmDeleteBlock('${esc(b.block_id)}')">Delete</button>
    </div>`;
  }).join('');
}
function openManageBlocks(){
  renderManageBlocksList();
  document.getElementById('manage-blocks-modal').classList.remove('hidden');
}
function closeManageBlocks(){
  document.getElementById('manage-blocks-modal').classList.add('hidden');
}
async function confirmDeleteBlock(blockId){
  const b=(data.blocks||[]).find(x=>x.block_id===blockId); if(!b) return;
  const stillHasTitles = data.titles.some(t=>t.blockId===blockId);
  if(stillHasTitles){ window.alert('This block still has titles assigned to it — move them off first.'); return; }
  if(!window.confirm(`Delete the release block "${b.block_name}"? This cannot be undone.`)) return;
  if(devMode){
    // Preview sandbox only — same guard used by confirmDeleteTitle/
    // saveTitle/saveIsbn, no network write ever happens in devMode.
    data.blocks = data.blocks.filter(x=>x.block_id!==blockId);
    renderManageBlocksList(); populateBlockFilter();
    return;
  }
  try{
    if(b._row){
      // Real Sheets-side delete — see sheetsDeleteRow above (built for
      // DELETE TITLE) for why this is a full deleteDimension row removal,
      // not a client-side splice.
      // Round 118 — find the block again by its id, and check no title has since been put on it.
      const ids = await bphCheckRead('Blocks!A2:A200'), i = ids.findIndex(r=>r[0]===blockId);
      if(i>=0){
        const used = await bphCheckRead('Titles!'+colLetter(TITLE_COLS.indexOf('blockId'))+'2:'+colLetter(TITLE_COLS.indexOf('blockId'))+'2000');
        if(used.some(r=>r[0]===blockId)) throw new Error('a title has been moved onto this block since BPH read it (reload BPH first)');
        b._row = i+2;
        await sheetsDeleteRow(CFG.TITLES_SHEET_ID, 'Blocks', b._row);
      }
    }
    // Re-fetch so every remaining block's cached _row is recomputed against
    // the post-delete layout, same reasoning as confirmDeleteTitle's
    // loadAllData() call above (deleteDimension shifts every row below the
    // deleted one up by one).
    await loadAllData();
    renderManageBlocksList();
  }catch(e){
    // Round 31 — auth-aware message, matching saveTitle/addReleaseBlockName's
    // pattern, now that sheetsDeleteRow's real 401s are correctly detected
    // (see its comment above) rather than lumped in with every other
    // failure. The withAuthRetry inside sheetsDeleteRow already tried one
    // silent reconnect-and-retry before this ever reaches here, so if it's
    // still an auth failure at this point David does need an interactive
    // reconnect — the block genuinely has NOT been deleted, unchanged in
    // data.blocks, safe to just try Delete again once reconnected.
    const auth = isAuthFailure(e);
    showReconnect(
      (auth ? 'Delete failed: signed out / token expired.' : 'Delete failed: '+e.message)
      + ' — the block has NOT been removed from the Sheet.'
      + (auth ? ' Click Reconnect, then click Delete again.' : ''),
      auth
    );
    console.error(e);
  }
}

// ─── FILTERS ───
function onSearch(v){filters.search=v;renderTitles();}
function onFilterStatus(v){filters.status=v;renderTitles();}
function onFilterImprint(v){filters.imprint=v;renderTitles();}
function onFilterBlock(v){filters.block=v;renderTitles();}
// Round 44 — onFilterPrintTiming() removed, filter-printtiming <select>
// removed from index.html; filter-status/onFilterStatus() now covers both
// (see unifiedStateKey() above).
function onFilterSort(v){filters.sort=v;renderTitles();}
// Round 31 (2026-08-26) — Reset Filters, David request. Snaps every
// Dashboard filter control back to its default/unfiltered state in one
// click. populateBlockFilter()/renderTitles() both read straight off the
// `filters` object and (for Block) rebuild its own <option> "selected"
// state from filters.block — but the other five controls are plain HTML
// <select>/<input> elements whose DOM .value only ever changes on user
// interaction via their onchange handlers, never re-synced from `filters`
// on a normal render(). So resetting the object alone would silently leave
// stale selections showing in the sidebar while the actual filtered results
// went back to unfiltered underneath — each control's DOM value has to be
// reset explicitly here too.
function resetFilters(){
  filters = { status:'', imprint:'', search:'', block:'', sort:'alpha' };
  const searchEl=document.getElementById('hdr-search'); if(searchEl) searchEl.value='';
  const sortEl=document.getElementById('filter-sort'); if(sortEl) sortEl.value='alpha';
  const imprintEl=document.getElementById('filter-imprint'); if(imprintEl) imprintEl.value='';
  const statusEl=document.getElementById('filter-status'); if(statusEl) statusEl.value='';
  populateBlockFilter(); // rebuilds the Block <option> list against the now-cleared filters.block
  renderTitles();
}

// ─── ISBN LOCK MECHANISM (item 18 design decision) ───
// Default state: LOCKED (readonly) for every live ISBN field, every time
// the detail view loads — deliberately session-only, not persisted to the
// Sheet. Unlocking requires an explicit click + a confirm() dialog spelling
// out the risk, so overwriting a live, already-in-use ISBN needs a
// deliberate two-step action rather than one stray keystroke landing in an
// always-editable box. This is what replaces the old Backup ISBN fields as
// the actual accidental-overwrite protection — see build report for the
// full reasoning on why a lock-toggle was chosen over e.g. a confirm-on-
// every-keystroke prompt (far too disruptive for a field David might
// legitimately correct a typo in) or a permanent-audit-log approach
// (over-engineered for what's fundamentally a "did you mean to do that"
// guard).
function isbnLockRow(titleId,field){
  const row=isbnLocked[titleId];
  if(!row)return true; // default locked
  return row[field]!==false;
}
function toggleIsbnLock(titleId,field){
  const t=getTitle(titleId);if(!t)return;
  const currentlyLocked=isbnLockRow(titleId,field);
  if(currentlyLocked){
    const ok=confirm('This ISBN is likely already live/in use with distributors and retailers. Unlock to edit it?\n\nOnly do this if you specifically mean to change a real, assigned ISBN.');
    if(!ok)return;
  }
  if(!isbnLocked[titleId])isbnLocked[titleId]={};
  isbnLocked[titleId][field]=currentlyLocked?false:true;
  renderDetail();
}

// ─── COVER & FOLDER LINKS LOCK MECHANISM (Round 22, item 1) ───
// Same pattern as the ISBN lock above — session-only state, explicit
// unlock-toggle button, confirm()-gated when locking-to-unlocked — applied
// to Cover Image URL / Images Folder / Working Folder. The one deliberate
// difference from isbnLockRow(): ISBNs are always default-locked (a blank
// ISBN field is still something you'd want to deliberately unlock before
// typing into, per the original item-18 reasoning); these three link
// fields instead default to UNLOCKED while genuinely empty (a brand-new
// title needs to be able to just type/paste a first value straight in) and
// only flip to locked automatically once a real value is present — "once a
// value is set/established... it should lock", per David's ask this round.
function linkLockRow(titleId,field,hasValue){
  const row=linksLocked[titleId];
  if(row && row[field]!==undefined) return row[field];
  return !!hasValue;
}
function toggleLinkLock(titleId,field){
  const t=getTitle(titleId);if(!t)return;
  const hasValue=!!String(t[field]||'').trim();
  const currentlyLocked=linkLockRow(titleId,field,hasValue);
  if(currentlyLocked){
    const ok=confirm('This value is already set. Unlock to edit it?\n\nOnly do this if you specifically mean to change it.');
    if(!ok)return;
  }
  if(!linksLocked[titleId])linksLocked[titleId]={};
  linksLocked[titleId][field]=currentlyLocked?false:true;
  renderDetail();
}

// ─── QUICK NOTE CAPTURE (item 32) ───
// Fast, low-friction jot against any title — no formal edit flow. Lives
// outside the accordion entirely (floating button, always available in any
// view) and writes straight to that title's own quickNotes_json array, each
// entry timestamped. Recent notes for the selected title also show inline
// in the panel so David can see what he's already jotted without having to
// open the full detail view.
function populateQuickNoteTitles(){
  const sel=document.getElementById('qn-title-select');if(!sel)return;
  const cur=sel.value;
  sel.innerHTML=data.titles.slice().sort((a,b)=>a.title.localeCompare(b.title)).map(t=>`<option value="${t.id}">${esc(t.title)}</option>`).join('');
  if(view==='detail'&&selectedId) sel.value=selectedId;
  else if(cur) sel.value=cur;
  renderQuickNoteRecent();
}
function toggleQuickNote(){
  qnOpen=!qnOpen;
  const panel=document.getElementById('quick-note-panel');
  if(!panel)return;
  panel.classList.toggle('hidden',!qnOpen);
  if(qnOpen){ populateQuickNoteTitles(); renderIdentityLine(); document.getElementById('qn-text').focus(); }
}

// ─── IDENTITY (Round 53, 2026-09-10) ───
// BookHubAuth's OAuth token carries no email/profile info (see the
// identity-modal comment in index.html) — the app has no way to derive
// "David" vs "Jen" from the sign-in itself. Per-browser localStorage choice
// instead: asked once per device via #identity-modal, remembered after.
// Used to stamp `author` on every Quick Note (FAB + in-tab compose alike).
const IDENTITY_KEY = 'bookhub_identity';
let pendingIdentityCallback = null;
function getUserIdentity(){ try{ return localStorage.getItem(IDENTITY_KEY) || null; }catch(e){ return null; } }
// onReady is called once an identity is confirmed — immediately if one's
// already stored, otherwise after the modal resolves. Callers pass a
// zero-arg function that re-reads getUserIdentity() itself (simplest way to
// make save flows idempotent whether or not the modal actually had to show).
function ensureUserIdentity(onReady){
  if(getUserIdentity()){ onReady(); return; }
  pendingIdentityCallback = onReady;
  const modal=document.getElementById('identity-modal');
  if(modal) modal.classList.remove('hidden');
}
function showIdentityModal(){
  const cb=document.getElementById('kit-device-cb'); if(cb) cb.checked=kitDeviceOn(); // Round 82
  const modal=document.getElementById('identity-modal');
  if(modal) modal.classList.remove('hidden');
}
function setUserIdentity(name){
  try{ localStorage.setItem(IDENTITY_KEY, name); }catch(e){}
  const modal=document.getElementById('identity-modal');
  if(modal) modal.classList.add('hidden');
  renderIdentityLine();
  // The Quick Notes tab's own inline compose box (renderQnComposeHtml())
  // stamps the "posting as" line into a fresh string at render time rather
  // than a live-updating element like the FAB panel's — re-render the whole
  // list if that tab is open so it doesn't show a stale identity after a
  // change made from there.
  if(view==='quicknotes') renderQuickNotesList();
  const cb=pendingIdentityCallback; pendingIdentityCallback=null;
  if(cb) cb();
}
function renderIdentityLine(){
  const el=document.getElementById('qn-identity-line');if(!el)return;
  const who=getUserIdentity();
  el.innerHTML = who
    ? `Posting as <b style="color:var(--text2)">${esc(who)}</b> <button type="button" class="qn-identity-link" onclick="showIdentityModal()">change</button>`
    : `<button type="button" class="qn-identity-link" style="margin-left:0" onclick="showIdentityModal()">Set who's posting…</button>`;
  const pb=document.getElementById('qn-post-btn'); if(pb) pb.textContent='Post to '+(who?qnOther(who):'the other person');
}
function renderQuickNoteRecent(){
  const sel=document.getElementById('qn-title-select');
  const box=document.getElementById('qn-recent');
  if(!sel||!box)return;
  const t=getTitle(sel.value);
  // Item 6 (Round 3) — this "recent" preview (inside the floating capture
  // panel) only ever showed a jotting aid, never had its own archive UI, so
  // it now shows ACTIVE notes only — an addressed/archived note dropping
  // out of this quick preview too is the expected read-through of "archived
  // = dealt with", consistent with it also leaving the main Quick Notes list.
  const me=getUserIdentity(); const active=(t&&t.quickNotes)?t.quickNotes.filter(n=>!n.archived && qnCanSee(n,me)):[];
  if(!active.length){ box.innerHTML='<em>No quick notes yet for this title.</em>'; return; }
  box.innerHTML=active.slice().reverse().slice(0,5).map(n=>`<div class="qn-recent-item"><b>${esc(new Date(n.ts).toLocaleDateString('en-GB',{day:'numeric',month:'short'}))}</b> — ${esc(n.text)}</div>`).join('');
}
function saveQuickNote(self){
  // Round 53 (2026-09-10) — every note now needs an author (David/Jen) to
  // render in the per-book channel view. If this browser hasn't been told
  // who's using it yet, gate on the identity modal and re-call ourselves
  // once it's set — the textarea/select values are still sitting in the DOM
  // untouched, so nothing typed is lost while the modal is up.
  if(!getUserIdentity()){ ensureUserIdentity(()=>saveQuickNote(self)); return; }
  const sel=document.getElementById('qn-title-select');
  const textEl=document.getElementById('qn-text');
  if(!sel||!textEl)return;
  const text=textEl.value.trim();
  if(!text)return;
  const t=getTitle(sel.value);if(!t)return;
  if(!t.quickNotes)t.quickNotes=[];
  t.quickNotes.push(qnNewNote(text,self===true));
  textEl.value='';
  saveTitle(t.id); // immediate, not debounced — a quick note should feel saved instantly
  renderQuickNoteRecent();
  updateQuickNotesBadge();
  // If the note's title is the one currently open in detail view, refresh
  // it live too (quick notes aren't shown as their own accordion field
  // today, but this keeps behaviour honest if a future pass surfaces them
  // there — no stale state left behind).
  if(view==='detail'&&selectedId===t.id) renderDetail();
  if(view==='quicknotes') renderQuickNotesList();
}
// Round 53 (2026-09-10) — count of OPEN (unresolved) notes across every
// title, shown on the Quick Notes nav tab so David/Jen can see there's
// something waiting without opening the tab. Defensive against a
// hand-edited quickNotes_json cell (Jen has raw Sheet Editor access, see
// jen_wallis_book_production_hub_access memory) — a malformed/missing
// `archived` value is treated as still-open (unresolved) rather than
// silently dropped or throwing.
function qnWaitingOn(n,me){
  if(!me || !n) return true;
  const a=String(n.author||'').trim();
  if(qnIsSelf(n)) return a===me;      // my notes to self count for me; others' are hidden
  return !a || a!==me;                 // notes from the other person (or unknown) wait on me
}
function updateQuickNotesBadge(){
  const badge=document.getElementById('qn-tab-badge');if(!badge)return;
  // Round 77 (2026-10-15, David-approved) — count only notes waiting on the viewer: open notes
  // from the other person (or of unknown author), plus your own "David > …" / "Jen > …" notes to
  // yourself. Your own notes to the other person don't count. No identity set yet = count all.
  const me=getUserIdentity();
  let count=0;
  (data.titles||[]).forEach(t=>{
    (t.quickNotes||[]).forEach(n=>{ if(n && n.archived) return; if(qnWaitingOn(n,me)) count++; });
  });
  badge.textContent=String(count);
  badge.style.display = count>0 ? '' : 'none';
}
// Item 6 (Round 3) — David's live refinement: checking a note off in the
// Quick Notes list is an ARCHIVE action, not an in-place strikethrough/done
// toggle. The note is never deleted — it moves out of the Active list into
// a separate Archived view (toggle in renderQuickNotesList above) so David
// can still look back at what's been addressed. archived/archivedTs live on
// the same note object inside quickNotes_json (no new Sheet column needed —
// this is all inside the existing JSON blob), so nothing about the Sheet
// schema changes for this.
// Round 53 (2026-09-10, David-locked-in decision) — this IS the "Mark
// Resolved" action: explicit only, never triggered implicitly by a reply
// from the other party. Underlying archived/archivedTs fields are unchanged
// from the original Active/Archived design — "Resolved" is just the label
// this round puts on the same mechanism, so no Sheet schema change.
function archiveQuickNote(titleId,noteId){
  const t=getTitle(titleId);if(!t||!t.quickNotes)return;
  const n=t.quickNotes.find(x=>x.id===noteId);if(!n)return;
  n.archived=true;n.archivedTs=new Date().toISOString();
  saveTitle(titleId); // immediate, same "feels instant" rule as saveQuickNote()
  renderQuickNotesList();
  renderQuickNoteRecent();
  updateQuickNotesBadge();
}
function restoreQuickNote(titleId,noteId){
  const t=getTitle(titleId);if(!t||!t.quickNotes)return;
  const n=t.quickNotes.find(x=>x.id===noteId);if(!n)return;
  n.archived=false;n.archivedTs='';
  saveTitle(titleId);
  renderQuickNotesList();
  renderQuickNoteRecent();
  updateQuickNotesBadge();
}

// ─── ROUND 6, ITEMS 2/3 — FULL-RECORD EXPORT (HTML + Word/RTF) ───
// Round 4 built "View HTML Output" for Content & Marketing's 6 fields only.
// David wants everything in the sheet viewable this way, one file, each
// box's own heading/subheading structure preserved (matching the
// accordion's own section labels) — so this is expanded to the entire
// title record, plus a new Word (.rtf) export alongside it.
//
// getSectionExportFields() is the single shared source of what goes into
// BOTH exports — one field list per accordion section (SECTION_KEYS order,
// same labels as SECTION_LABELS), each entry tagged with a `kind` so each
// exporter knows how to render it:
//   'html'  — already-stored real HTML (the three rich-text fields from
//             richTa()) — passed through as-is for the HTML export (source
//             preserved exactly, same as round 4); converted tag-by-tag to
//             RTF bold/italic/paragraph runs for the Word export (see
//             htmlFragmentToRtfParagraphs() — a deliberately small
//             converter that handles the actual tags richTa's toolbar can
//             produce: <b>/<strong>, <i>/<em>, <p>/<div>, <br> — not a
//             general-purpose HTML-to-RTF library, since nothing here needs
//             more than that).
//   'text'  — a single plain value (ISBN, a date, a checkbox as Yes/No,
//             multi-line notes) — shown as-is, escaped, no synthetic markup.
//   'list'  — newline-separated items (Selling Points) — rendered as a real
//             <ul>/<li> for the HTML export (matching round 4's exact
//             treatment), bullet-prefixed lines for Word.
//   'quote' — newline-separated items (Quotes) — <blockquote> per line for
//             HTML (matching round 4), curly-quoted lines for Word.
function getSectionExportFields(t,key,blockNameById){
  switch(key){
    case 'dates':{
      const pd=effPrintDate(t);
      const info=computeDayInfo(t);
      return [
        ['Release Block','text', blockNameById[t.blockId]||t.blockId||''],
        ['Soft Date','text', formatDate(t.dates.softDate)],
        ['Street Date','text', formatDate(t.dates.streetDate)],
        ['Print Date','text', formatDate(pd)+(t.dates.autoPrintDate&&pd?' (auto: To the Printer order-by date)':'')],
        ['Release Note','text', t.dates.releaseNote||''],
        // Round 44 — label renamed from 'Print Status' to match the merged
        // field's new name in renderDates() (this already read
        // computeDayInfo(t) — the correct, single source of truth — so no
        // value change needed here, just the label).
        ['Status','text', info.label]
      ];
    }
    case 'commercial':{
      const c=t.commercial,p=t.price;
      return [
        ['ISBN (PBK)','text', c.isbnPbk],['ISBN (HBK)','text', c.isbnHbk],['ISBN (EBK)','text', c.isbnEbk],
        ['Cover Price PBK (UK)','text', p.pbkGBP],['Cover Price PBK (US)','text', p.pbkUSD],['Cover Price EBK','text', p.ebkUSD],['Cover Price HBK','text', p.hbkGBP],
        ['Trim Size','text', c.trimSize],['Pages','text', pagesOut(t,'')],['Pages Breakdown','text', c.pagesBreakdown],
        ['Category UK','text', c.categoryUK],['Category USA','text', c.categoryUSA],
        ['Nielsen Notified','text', c.nielsenNotified?'Yes':'No'],
        ['Illustrations','text', illusOut(t)]
      ];
    }
    case 'content':{
      const c=t.content;
      return [
        ['Full Description','html', c.fullDescription],
        ['Jacket Blurb','html', c.jacketBlurb],
        ['Brief Description','html', c.briefDescription],
        ['Sales Handle','text', c.salesHandle],
        ['Selling Points UK','list', c.sellingPointsUK],['Selling Points USA','list', c.sellingPointsUSA],
        ['Quotes','quote', c.quotes],
        ['Target Audience','text', c.targetAudience],
        ['Keywords / Metadata','text', c.keywords],
        // Round 62 — moved here from 'toc'; 'table' kind = real <table> in the
        // HTML export, Title<tab>ISBN lines in the Word export.
        ['Competing Titles','table', c.competingTitles]
      ];
    }
    case 'author':{
      const a=t.authorInfo;
      return [
        ['Contributor Role','text', a.contributorRole||'Author(s)'],
        ['Author Bio','html', a.bio],
        ['Author Hometown','text', a.hometown],
        // Round 11, item 7 — renamed/repositioned in the UI (see
        // renderAuthor() above); label matched here so exports read the same.
        ['Contributor(s)','html', a.otherContributors],
        ['Socials & Societies','html', a.socials],
        ['Previous Publications','html', a.previousPublications]
      ];
    }
    case 'pipeline':{
      const byName={}; t.pipeline.stages.forEach(s=>byName[s.name]=s);
      return PIPELINE_GROUPS.map(g=>[g.label,'text', g.stages.map(name=>{
        const s=byName[name]; if(!s) return name+': —';
        let line=name+': '+s.status;
        if(s.expectedDate) line+=' (Expected: '+formatDate(s.expectedDate)+')';
        if(s.notes) line+=' — '+s.notes;
        return line;
      }).join('\n')]);
    }
    case 'print':{
      const p=t.print;
      const contacts=(p.printerContacts||[]).filter(pc=>pc.name||pc.email).map(pc=>pc.name+(pc.email?' — '+pc.email:'')).join('\n');
      return [
        ['Print Estimate / Quotes','html', p.printEstimate],
        ['SCB eBook Cover Spec','text', p.scbEbookCoverSpec],
        ['For LSI Notes','html', p.forLsiNotes],
        ['Printer Contacts','text', contacts]
      ];
    }
    case 'poTracker':{
      // Deliberately excludes the two live-fetched tables (print-estimate /
      // PO & Invoice Tracker matches) — those come from separate Sheets on
      // demand and would need fresh network calls at export time; this
      // export is a snapshot of what's actually stored against the title
      // itself. Manual fields (which ARE this title's own stored data) are
      // included in full.
      const key=t.commercial.isbnPbk||t.commercial.isbnHbk||'';
      return [
        ['PO Tracker ISBN Key (auto)','text', key],
        ['Manual Override (title/tab name)','text', t.poTrackerTitleOverride],
        ['Manual PO/Invoice Notes','html', t.poManualNotes]
      ];
    }
    case 'publicity': return [
      // Round 12, item 1 — label matched to the renamed UI field (see
      // renderPublicity() above) so exports read the same, same pattern as
      // the Contributor(s) rename precedent (item 7, Round 11) above.
      // Round 80 — hidden old statement box dropped from exports (Selling Points UK/USA export from Content & Marketing).
      ['Marketing Notes UK','html', t.publicity.marketingUK],['Marketing Notes USA','html', t.publicity.marketingUSA]
    ];
    case 'toc': return [
      ['Table of Contents','html', t.toc.tableOfContents],
      ['How I Came to Write This Book','html', t.toc.howICameToWriteThis],
      ['Excerpt','html', t.toc.excerpt]
    ];
    case 'productionNotes':{
      const checklistText=(t.productionNotes.checklist||[]).map(c=>'['+(c.checked?'x':' ')+'] '+c.text).join('\n');
      return [
        ['Checklist','text', checklistText],
        ['Proofing Notes','html', t.productionNotes.proofingNotes],
        ['Typesetting Notes','html', t.productionNotes.typesettingNotes]
      ];
    }
    case 'futureEdition': return [
      ['Info & Changes for Future Edition','html', t.futureEdition.infoAndChanges],
      ['Print-Ready Files','text', t.futureEdition.printReadyFilesStatus]
    ];
    default: return [];
  }
}

// ── HTML export ──
function exportFieldToHtmlFragment(kind,value){
  const esc2=s=>esc(s||'');
  if(kind==='html') return value||'';
  if(kind==='table'){
    const rows=(Array.isArray(value)?value:[]).filter(r=>r&&(r.title||r.isbn));
    return rows.length ? `<table>\n<thead><tr><th>Title</th><th>ISBN</th></tr></thead>\n<tbody>\n${rows.map(r=>`<tr><td>${esc2(r.title)}</td><td>${esc2(r.isbn)}</td></tr>`).join('\n')}\n</tbody>\n</table>` : '';
  }
  if(kind==='list'){
    const items=(value||'').split('\n').map(s=>s.trim()).filter(Boolean);
    return items.length ? `<ul>${items.map(s=>`<li>${esc2(s)}</li>`).join('')}</ul>` : ''; // empty → falls through to fieldBlock's "—" placeholder, not a bare <ul></ul>
  }
  if(kind==='quote'){
    const items=(value||'').split('\n').map(s=>s.trim()).filter(Boolean);
    return items.length ? items.map(s=>`<blockquote>${esc2(s)}</blockquote>`).join('\n') : '';
  }
  return value||'';
}
function buildFullTitleSectionsHtml(t){
  const blockNameById={}; (data.blocks||[]).forEach(b=>{ blockNameById[b.block_id]=b.block_name; });
  const esc2=s=>esc(s||'');
  const fieldBlock=(label,fragment)=>`<div class="src-field">
<h3>${esc2(label)}</h3>
<pre>${fragment?esc(fragment):'<span class="empty-field">—</span>'}</pre>
</div>`;
  // Round 44 (2026-09-05) — the Status line below now reads
  // printStatusPillParts(t).label (the same merged/precise value shown in
  // the title-block pill) instead of the coarser legacy t.status bucket, so
  // e.g. "Print Ready" or "Delayed/On Hold" shows in this export rather
  // than being flattened to "In Progress".
  const headerSection=`<section class="src-section">
<h2 class="src-section-title">Title Record</h2>
${fieldBlock('Title', t.title)}
${fieldBlock('Subtitle', t.subtitle)}
${fieldBlock((t.authorInfo.contributorRole||'Author(s)'), t.authors)}
${fieldBlock('Displays As', contributorLabel(t))}
${fieldBlock('Imprint', imprintName(t.imprint))}
${fieldBlock('Status', printStatusPillParts(t).label)}
</section>`;
  const keyContactsSection=`<section class="src-section">
<h2 class="src-section-title">Key Contacts</h2>
${fieldBlock('Author Liaison', t.authorLiaison)}
${fieldBlock('PR Contact', t.publicity.prContact)}
</section>`;
  const sectionsHtml=SECTION_KEYS.map(key=>{
    const fields=getSectionExportFields(t,key,blockNameById);
    const fieldsHtml=fields.map(([label,kind,value])=>fieldBlock(label,exportFieldToHtmlFragment(kind,value))).join('\n');
    return `<section class="src-section">
<h2 class="src-section-title">${esc2(SECTION_LABELS[key])}</h2>
${fieldsHtml}
</section>`;
  }).join('\n');
  return headerSection+'\n'+keyContactsSection+'\n'+sectionsHtml;
}
// Item 21/Round 2, expanded Round 6 — full-record HTML output view. Opened
// in a new tab as a self-contained document rather than a modal, since the
// whole point is to copy it out to somewhere else. Items 4/5 (Round 4)'s
// escaped-source-under-a-real-heading pattern (light cream background,
// each field's own <h3>/<pre>, tags visible as literal text so copy-paste
// preserves exact markup) is unchanged — just applied to every section
// (SECTION_KEYS order, matching the accordion) instead of only Content &
// Marketing's 6 fields, with an outer <h2> per accordion box on top of the
// existing per-field <h3>.
function openHtmlOutput(titleId){
  const t=getTitle(titleId);if(!t)return;
  const esc2=s=>esc(s||'');
  const sections=buildFullTitleSectionsHtml(t);
  const sourceViewHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${esc2(t.title)} — Full Record (HTML Source)</title>
<style>
body{font-family:Georgia,serif;background:#FAF7EF;color:#1c1c1c;margin:0;padding:32px 24px 60px}
h1.doc-title{font-size:1.5rem;margin:0 0 6px;color:#1c1c1c}
p.hint{color:#555;margin:0 0 32px;font-size:.9rem;max-width:720px}
.src-section{max-width:760px;margin:0 0 40px}
h2.src-section-title{font-size:1.05rem;color:#1c1c1c;font-weight:700;border-bottom:2px solid #1c1c1c;padding-bottom:6px;margin:0 0 18px}
.src-field{max-width:720px;margin:0 0 24px;padding-bottom:20px;border-bottom:1px solid #ddd7c6}
.src-field:last-child{border-bottom:none}
h3{font-size:.82rem;text-transform:uppercase;letter-spacing:.05em;color:#7a7362;margin:0 0 10px;font-weight:700}
pre{white-space:pre-wrap;word-break:break-word;font-family:'SFMono-Regular',Consolas,'Courier New',monospace;font-size:13px;line-height:1.6;margin:0;color:#1c1c1c;background:#fff;border:1px solid #e4dfd0;border-radius:4px;padding:10px 12px}
.empty-field{color:#aaa;font-style:italic;font-family:Georgia,serif}
</style>
</head><body>
<h1 class="doc-title">${esc2(t.title)}${t.subtitle?' — '+esc2(t.subtitle):''}</h1>
<p class="hint">Full title record — literal HTML source under each rich-text field (tags included, select/copy exactly as shown), plain values everywhere else — one section per box, in the same order as the app (Round 6, item 2).</p>
${sections}
</body></html>`;
  const blob=new Blob([sourceViewHtml],{type:'text/html'});
  const url=URL.createObjectURL(blob);
  window.open(url,'_blank','noopener');
}

// ── Word (.rtf) export ──
// .rtf chosen over .docx (brief left the choice to judgement): a .docx is a
// zip of several XML parts, which needs either a zip library or hand-rolled
// zip encoding — a real dependency this build-step-free, no-library app
// doesn't have. RTF is a plain text format Word/Google Docs/LibreOffice all
// open natively, and is simple enough to generate by hand with just string
// concatenation, so it's the one that actually fits "simplest to generate
// client-side without a build step/library".
function rtfEscapeText(s){
  return String(s||'').replace(/\\/g,'\\\\').replace(/\{/g,'\\{').replace(/\}/g,'\\}')
    .replace(/[\u0080-\uffff]/g, ch=>{ let code=ch.charCodeAt(0); if(code>32767) code-=65536; return '\\u'+code+'?'; });
}
function decodeEntities(s){
  return String(s||'').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
}
// Small, deliberately-scoped HTML→RTF converter for richTa()'s output —
// only handles the tags its Bold/Italic/¶ toolbar (document.execCommand)
// actually produces: <p>/<div> (paragraphs), <b>/<strong>, <i>/<em>, <br>.
// Anything else gets its tags stripped and the text kept, rather than
// erroring — a safety net for older plain-text data with no tags at all.
function inlineHtmlToRtf(raw){
  const L='\x01',BO='\x02',BC='\x03',IO='\x04',IC='\x05';
  let s=String(raw||'');
  s=s.replace(/<br\s*\/?>/gi,L);
  s=s.replace(/<(?:b|strong)[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi,(_,inner)=>BO+inner+BC);
  s=s.replace(/<(?:i|em)[^>]*>([\s\S]*?)<\/(?:i|em)>/gi,(_,inner)=>IO+inner+IC);
  s=s.replace(/<[^>]+>/g,'');
  s=decodeEntities(s);
  s=rtfEscapeText(s);
  s=s.split(L).join('\\line ').split(BO).join('{\\b ').split(BC).join('}').split(IO).join('{\\i ').split(IC).join('}');
  return s;
}
// Round 64 — rewritten as an in-order block walk so the new toolbar's
// header (<h3> → a bold paragraph) and bullet lists (<ul> → "• " lines) reach
// the Word export, and lists now sit where they are in the text instead of
// being appended after all the prose (the old documented simplification).
function htmlFragmentToRtfParagraphs(html){
  if(!html || !String(html).replace(/<[^>]+>/g,'').trim()) return [];
  const doc=new DOMParser().parseFromString('<!doctype html><body>'+String(html)+'</body>','text/html');
  const out=[]; let loose='';
  const pushLoose=()=>{ if(loose.replace(/<[^>]+>/g,'').trim()) out.push(inlineHtmlToRtf(loose)); loose=''; };
  Array.from(doc.body.childNodes).forEach(n=>{
    if(n.nodeType===3){ loose+=bphEscText(n.nodeValue); return; }
    if(n.nodeType!==1) return;
    const tag=n.tagName.toUpperCase();
    if(tag==='P'||tag==='DIV'||tag==='BLOCKQUOTE'){ pushLoose(); out.push(inlineHtmlToRtf(n.innerHTML)); return; }
    if(/^H[1-6]$/.test(tag)){ pushLoose(); out.push(inlineHtmlToRtf('<b>'+n.innerHTML.replace(/<\/?(?:b|strong)\b[^>]*>/gi,'')+'</b>')); return; }
    if(tag==='UL'||tag==='OL'){ pushLoose(); let i=0; Array.from(n.children).filter(li=>li.tagName==='LI').forEach(li=>{ i++; out.push((tag==='OL'?i+'.  ':'•  ')+inlineHtmlToRtf(li.innerHTML)); }); return; }
    loose+=n.outerHTML;
  });
  pushLoose();
  return out.filter(p=>p.trim()!=='');
}
function plainTextToRtfParagraphs(text){
  return String(text||'').split(/\n+/).map(l=>l.trim()).filter(Boolean).map(l=>rtfEscapeText(l));
}
function exportFieldToRtfParagraphs(kind,value){
  // plainToRichHtml() (see richTa() above) — a field that's now 'html' kind
  // (Round 11, item 5's newly-converted fields) may still hold RAW, un-
  // migrated plain multi-line text from before this round (nothing rewrites
  // the Sheet until David next edits that specific field). Without this,
  // htmlFragmentToRtfParagraphs() would see no <p>/<br> structure at all and
  // collapse the whole value into a single run-on RTF paragraph, silently
  // losing the line breaks in the Word export specifically (the live UI and
  // the HTML "source" export both already handle this fine — richTa()
  // applies the same wrap for display, and the HTML export's <pre> block
  // preserves raw newlines natively either way). Same normalization, same
  // "already has real tags → left untouched" guard, just applied here too
  // so the Word export can't silently regress on legacy data.
  if(kind==='html') return htmlFragmentToRtfParagraphs(plainToRichHtml(value));
  if(kind==='table') return (Array.isArray(value)?value:[]).filter(r=>r&&(r.title||r.isbn)).map(r=>rtfEscapeText(r.title||'')+'\\tab '+rtfEscapeText(r.isbn||''));
  if(kind==='list') return (value||'').split('\n').map(s=>s.trim()).filter(Boolean).map(s=>'\u2022  '+rtfEscapeText(s));
  if(kind==='quote') return (value||'').split('\n').map(s=>s.trim()).filter(Boolean).map(s=>'\u201c'+rtfEscapeText(s)+'\u201d');
  return plainTextToRtfParagraphs(value);
}
// Round 7, item 1 — running footer for the Word export. RTF footers are
// declared with a {\footer ...} group; placed here, right after the font
// table and before any body content, it applies to every page of the
// document (no per-section overrides are used elsewhere in this file, so
// there's only ever the one section to apply it to). \chpgn is the RTF
// control word that inserts the actual current page number at render/print
// time in Word — simpler and more universally supported across RTF readers
// than a {\field{\*\fldinst PAGE}} field code, and gives the same result.
// Creation date is computed once, at export time (i.e. "the date the file
// was created" per the brief) — not tied to any field on the title itself.
function rtfFooterGroup(){
  const year=new Date().getFullYear();
  const created=new Date().toLocaleDateString('en-GB',{day:'numeric',month:'long',year:'numeric'});
  // Only the human-readable text pieces go through rtfEscapeText — the
  // control words (\tab, \chpgn, \pard etc.) must stay as literal,
  // unescaped RTF or rtfEscapeText's backslash-doubling would corrupt them
  // (e.g. \chpgn becoming the literal text "\chpgn" instead of a real page
  // number field).
  const copyrightText=rtfEscapeText('\u00a9 Headpress '+year+'. All rights reserved.');
  const createdText=rtfEscapeText('Created '+created);
  return '{\\footer\\pard\\qc\\fs16 '+copyrightText+'\\tab\\tab Page \\chpgn\\tab\\tab '+createdText+'\\par}\n';
}
function buildTitleRtf(t){
  const blockNameById={}; (data.blocks||[]).forEach(b=>{ blockNameById[b.block_id]=b.block_name; });
  const h1=s=>'{\\pard\\sa240\\b\\fs36 '+rtfEscapeText(s)+'\\par}\n';
  const h2=s=>'{\\pard\\sb320\\sa200\\b\\fs28\\ul '+rtfEscapeText(s)+'\\par}\n';
  const h3=s=>'{\\pard\\sb160\\sa60\\b\\fs22 '+rtfEscapeText(s)+'\\par}\n';
  const bodyOf=(kind,value)=>{
    const paras=exportFieldToRtfParagraphs(kind,value);
    if(!paras.length) return '{\\pard\\sa200\\fs22\\i - \\i0\\par}\n';
    return paras.map(p=>'{\\pard\\sa200\\fs22 '+p+'\\par}\n').join('');
  };
  let out='{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\fswiss Calibri;}}\\viewkind4\\uc1\\fs22\\f0\n';
  out+=rtfFooterGroup();
  out+=h1(t.title+(t.subtitle?' \u2014 '+t.subtitle:''));
  out+=bodyOf('text', contributorLabel(t)||'—');
  // Round 44 — same swap as the HTML export above: precise merged label
  // instead of the coarser legacy t.status bucket.
  out+=bodyOf('text','Imprint: '+imprintName(t.imprint)+'   |   Status: '+printStatusPillParts(t).label);
  out+=h2('Key Contacts');
  out+=h3('Author Liaison'); out+=bodyOf('text', t.authorLiaison);
  out+=h3('PR Contact'); out+=bodyOf('text', t.publicity.prContact);
  SECTION_KEYS.forEach(key=>{
    out+=h2(SECTION_LABELS[key]);
    getSectionExportFields(t,key,blockNameById).forEach(([label,kind,value])=>{
      out+=h3(label);
      out+=bodyOf(kind,value);
    });
  });
  out+='}';
  return out;
}
// Downloads the .rtf directly (no new tab — a Word file isn't meant to be
// read in-browser) named after the title, sanitised of characters Windows
// filenames can't contain.
function downloadWordFile(titleId){
  const t=getTitle(titleId);if(!t)return;
  const rtf=buildTitleRtf(t);
  const blob=new Blob([rtf],{type:'application/rtf'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;
  a.download=(t.title||'title').trim().replace(/[\\/:*?"<>|]+/g,'_').slice(0,120)+'.rtf';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 4000);
}

// ─── PROGRESS REPORT (Round 24, 2026-08-20) — replaces "Push To Todoist"
// entirely, per David's explicit ask (old feature was noisy/not useful).
// Built to match the David-approved mockup: _mockups/
// ProgressReport_Mockup_2026-08-20_v3.html — one row per title (Book Title /
// Pipeline Notes / Print Deadline / Street Date), Street-Date-primary sort
// with a Print-Deadline fallback, dated titles grouped above a divider from
// pipeline-note-only titles, 4-way filter, colour-coded overdue/soon dates,
// and Copy/Export + Print.
//
// Deliberately reuses this app's OWN daysUntil()/formatDate()/
// calcAutoPrint()/isPublished() rather than a second, parallel
// implementation (the mockup used its own pure-UTC date math to sidestep
// the known live calcAutoPrint() timezone/DST edge case — see that
// function's own history — without fixing the underlying bug). Using the
// same helpers here means this report's day-counts always agree with the
// same title's badge everywhere else in the Hub, including inheriting that
// same known edge case rather than quietly diverging with a second "more
// correct" version just for this one screen. Flagged in the build report,
// not silently fixed here either.
//
// Inclusion/exclusion: a title is excluded outright if isPublished(t) is
// true (status==='Complete' — legacy 'Completed'/'Released' literals are
// remapped to it at load, see normalizeStatus(), Round 27). Note this means
// a title whose Street Date has passed can
// vanish from this report the moment applyStatusAutoRules() auto-flips its
// status to 'Complete' on next load, even if it still has real outstanding
// pipeline notes — that's existing app-wide behaviour (not new here), but
// worth knowing if a title unexpectedly disappears.
let reportFilter = 'all';
// Round 50 (2026-09-07) — which of the two sub-views the merged Progress
// Report/Calendar page is currently showing ('report' | 'calendar'). See
// setReportMode()/renderReport() below.
let reportMode = 'report';

// Round 50 (2026-09-07) — same override-awareness computeDayInfo()/
// isPublished() already have (a manual printStatusOverride wins over any
// date-vs-today math), now applied to THIS function too. Bug, confirmed
// live: reportRows() computed printDays/streetDays purely off dates vs
// today, blind to printStatusOverride, so a title David had explicitly
// moved into a later-stage manual status could still show as OVERDUE here
// even though the whole point of setting that override is "this title isn't
// running off the auto date-math any more" — confirmed on "Last Orgy By the
// Cemetery" (Status: Print Ready), which showed two OVERDUE flags despite
// David having already marked it print-ready. Same 4-value set as
// hasAttention()/attentionLabel() already treat as "later-stage" —
// 'Not Scheduled'/'In Progress' deliberately excluded: those are EARLY-stage
// overrides (see the Round 44 PRINT_STATUS_OVERRIDES comment) where a missed
// Print/Street date is still exactly the meaningful "you're behind" signal
// this report exists to surface.
const REPORT_LATE_STAGE_OVERRIDES = new Set(['Print Ready','In Print','Delayed/On Hold','Cancelled']);
function reportRows(){
  return data.titles
    .filter(t => !isPublished(t))
    .map(t => {
      const effPrint = effPrintDate(t);
      const pipelineDated = (t.pipeline.stages||[])
        .filter(s => s.status!=='Complete' && s.status!=='Not Required' && s.expectedDate)
        .slice()
        .sort((a,b) => a.expectedDate<b.expectedDate?-1:a.expectedDate>b.expectedDate?1:0);
      const pipelineNotes = pipelineDated.map(s => s.notes ? `${formatDate(s.expectedDate)} – ${s.name} – ${s.notes}` : `${formatDate(s.expectedDate)} – ${s.name}`);
      const earliestPipelineDate = pipelineDated.length ? pipelineDated[0].expectedDate : null;
      const lateStageOverride = REPORT_LATE_STAGE_OVERRIDES.has(t.dates.printStatusOverride);
      return {
        id: t.id, title: t.title,
        printDate: effPrint, printAuto: !!t.dates.autoPrintDate, printDays: daysUntil(effPrint),
        streetDate: t.dates.streetDate, streetDays: daysUntil(t.dates.streetDate),
        lateStageOverride, printStatusOverride: t.dates.printStatusOverride||'',
        pipelineNotes, earliestPipelineDays: daysUntil(earliestPipelineDate)
      };
    })
    .filter(r => r.printDate || r.streetDate || r.pipelineNotes.length);
}

function reportByTitle(a,b){ return a.title.localeCompare(b.title); }

function getReportRows(filter){
  const rows = reportRows();
  if(filter==='street'){
    return { flat: rows.filter(r=>r.streetDate).sort((a,b)=>a.streetDays-b.streetDays||reportByTitle(a,b)) };
  }
  if(filter==='print'){
    return { flat: rows.filter(r=>r.printDate).sort((a,b)=>a.printDays-b.printDays||reportByTitle(a,b)) };
  }
  if(filter==='pipeline'){
    return { flat: rows.filter(r=>r.pipelineNotes.length).sort((a,b)=>a.earliestPipelineDays-b.earliestPipelineDays||reportByTitle(a,b)) };
  }
  // all — Group A: has Street and/or Print Deadline, Street-Date-primary
  // sort (overdue floats to top, Print Deadline used as fallback placement
  // when no Street Date). Group B: no Street/Print date but has an
  // outstanding pipeline note — sorts to the bottom, by that note's own
  // date, soonest/most-overdue first.
  const groupA = rows.filter(r => r.streetDate || r.printDate).sort((a,b) => {
    const ka = a.streetDate ? a.streetDays : a.printDays;
    const kb = b.streetDate ? b.streetDays : b.printDays;
    return ka - kb || reportByTitle(a,b);
  });
  const groupB = rows.filter(r => !r.streetDate && !r.printDate && r.pipelineNotes.length)
    .sort((a,b) => a.earliestPipelineDays - b.earliestPipelineDays || reportByTitle(a,b));
  return { groupA, groupB };
}

function reportDateColorClass(days){
  if(days===null) return '';
  if(days<0) return 'rpt-overdue';
  if(days<=30) return 'rpt-warn';
  return 'rpt-normal';
}
function reportDayWord(n){ return n===1 ? 'DAY' : 'DAYS'; }
function reportRelLabel(days){
  if(days===null) return '';
  if(days<0){ const n=Math.abs(days); return `OVERDUE ${n} ${reportDayWord(n)}`; }
  if(days===0) return 'TODAY';
  if(days===1) return 'TOMORROW';
  return `IN ${days} ${reportDayWord(days)}`;
}
// Round 50 — overrideLabel param: when the row's title carries a late-stage
// manual printStatusOverride (see REPORT_LATE_STAGE_OVERRIDES above), the
// override wins outright, same as computeDayInfo() — the date still shows
// (useful reference), but its colour/sub-label reflects the manual status
// instead of a raw days-vs-today OVERDUE/soon computation that override was
// specifically set to move past.
function reportDateCell(dateStr, days, auto, overrideLabel){
  if(!dateStr) return '<span class="rpt-dash">—</span>';
  if(overrideLabel){
    const sub = `<span class="rpt-date-sub">${esc(overrideLabel.toUpperCase())}</span>`;
    const autoNote = auto ? ' <span class="rpt-dash" style="font-style:italic;font-weight:400">(auto-calc)</span>' : '';
    return `<span class="rpt-normal">${esc(formatDate(dateStr))}${autoNote}${sub}</span>`;
  }
  const cls = reportDateColorClass(days);
  const sub = days!==null ? `<span class="rpt-date-sub">${esc(reportRelLabel(days))}</span>` : '';
  const autoNote = auto ? ' <span class="rpt-dash" style="font-style:italic;font-weight:400">(auto-calc)</span>' : '';
  return `<span class="${cls}">${esc(formatDate(dateStr))}${autoNote}${sub}</span>`;
}
function reportNotesCell(notes){
  if(!notes || !notes.length) return '<span class="rpt-dash">—</span>';
  return notes.map(n => `<div class="rpt-note-line">${esc(n)}</div>`).join('');
}
// Round 117 — a passed print deadline reads "Print ordered" once every needed printing has a PO (Street Date unaffected).
function reportPrintOrdered(r){ return !r.lateStageOverride && r.printDays!==null && r.printDays<0 && pjPrintOrdered(getTitle(r.id)); }
function reportRowHtml(r){
  const overrideLabel = r.lateStageOverride ? r.printStatusOverride : null;
  return `<tr>
      <td class="rpt-col-title"><button class="rpt-item-title" onclick="gotoDetail('${esc(r.id)}')">${esc(r.title)}</button></td>
      <td class="rpt-col-notes">${reportNotesCell(r.pipelineNotes)}</td>
      <td class="rpt-col-date">${reportDateCell(r.printDate, r.printDays, r.printAuto, overrideLabel || (reportPrintOrdered(r)?'Print ordered':null))}</td>
      <td class="rpt-col-date">${reportDateCell(r.streetDate, r.streetDays, false, overrideLabel)}</td>
    </tr>`;
}
function reportSummaryHtml(){
  // Headline count is scoped to titles with a Print Deadline and/or Street
  // Date (the two colour-coded columns) — pipeline-only titles (Group B)
  // aren't reflected here since neither of their columns is colour-coded.
  // Round 50 — lateStageOverride titles excluded from both counts too, same
  // reasoning as reportDateCell()'s override branch above: an
  // already-overdue-looking date on a title David has explicitly moved past
  // the auto date-math shouldn't inflate the "N overdue" headline either.
  const dated = reportRows().filter(r => (r.streetDate || r.printDate) && !r.lateStageOverride);
  let overdue = 0, soon = 0;
  dated.forEach(r => {
    const days = [reportPrintOrdered(r) ? null : r.printDays, r.streetDays].filter(d => d !== null);
    if(days.some(d => d < 0)) overdue++;
    else if(days.some(d => d >= 0 && d <= 30)) soon++;
  });
  return `<span class="rpt-summary-chip"><span class="rpt-summary-dot rpt-overdue-dot"></span>${overdue} overdue</span>`+
    `<span class="rpt-summary-chip"><span class="rpt-summary-dot rpt-warn-dot"></span>${soon} within 30 days</span>`;
}

// ─── RELEASE SCHEDULE block (Round 39, 2026-08-30, David-approved build) ───
// Built for real off the David-approved mockup (release-schedule-preview.html,
// round 2 — flag badge removed since this is now a permanent feature, not a
// proposal under review). Renders ABOVE the existing report table (see
// renderReport() below) per David's own reasoning: this block stays compact
// (one row per In Progress title with a real Release Block assigned) while
// the table below only grows as Pipeline Notes content accumulates.
//
// Scope: status === 'In Progress' AND a real blockId assigned — excludes
// both an unset blockId and the 'not-yet-assigned' placeholder block (see
// the {block_id:'not-yet-assigned', block_name:'Not Yet Assigned'} entry in
// data.blocks, and the blockId/dates.releaseBlock migration comment above
// releaseBlockSelectHtml()). Recomputed live from data.titles on every
// render — not a snapshot — so the count/rows always reflect current data.
// Sorted soonest Street Date first (rows without a Street Date are excluded
// outright, since "Deadline (Street Date)" is the whole point of this
// table — there's nothing to schedule against otherwise).
//
// Margin/date colour classes deliberately reuse reportDateColorClass() (the
// same overdue/warn/normal logic driving every other date in this report)
// rather than a second parallel threshold, so "overdue" means the same
// thing here as everywhere else on this screen.
// Round 52 (2026-09-09, David request) — override-awareness fix. This block
// (Round 39) was built BEFORE Round 50 added lateStageOverride handling to
// reportRows()/reportRowHtml() (the table further down) — that round fixed
// the exact same class of bug there ("Last Orgy By the Cemetery" showing
// OVERDUE despite a manual Print Status override) but never touched this
// separate Release Schedule block above it, so it kept computing raw
// days-vs-today off streetDate/streetDays with no idea a manual override
// (Print Ready/In Print/Delayed-On Hold/Cancelled) had been set. Confirmed
// live: David set "Last Orgy By the Cemetery"'s Print Status to "In Print"
// (Dates & Scheduling) — its underlying Street Date (2026-08-21) is genuine,
// unchanged data, not stale — but this block still rendered it as
// "−19 days (overdue)" because it never looked at the override at all.
// Fix ports the exact same lateStageOverride pattern reportRows()/
// reportDateCell() already use: the row stays visible (still useful to see
// which block a title landed in) but the date/margin cells show the
// override label instead of a raw overdue calculation once one applies —
// same REPORT_LATE_STAGE_OVERRIDES set, same 'rpt-normal' neutral styling,
// so this block can no longer contradict the table below it on the same
// title.
function scheduleRows(){
  const blockNameById={}; (data.blocks||[]).forEach(b=>{ blockNameById[b.block_id]=b.block_name; });
  return data.titles
    .filter(t => t.status==='In Progress' && t.blockId && t.blockId!=='not-yet-assigned' && t.dates.streetDate)
    .map(t => ({
      id: t.id, title: t.title,
      blockLabel: blockNameById[t.blockId] || t.dates.releaseBlock || t.blockId,
      streetDate: t.dates.streetDate, streetDays: daysUntil(t.dates.streetDate),
      lateStageOverride: REPORT_LATE_STAGE_OVERRIDES.has(t.dates.printStatusOverride),
      printStatusOverride: t.dates.printStatusOverride||''
    }))
    .sort((a,b) => a.streetDays-b.streetDays || reportByTitle(a,b));
}
function scheduleDateCell(dateStr, days, overrideLabel){
  if(overrideLabel) return `<span class="rpt-normal">${esc(formatDate(dateStr))}</span>`;
  const cls = reportDateColorClass(days);
  return `<span class="${cls}">${esc(formatDate(dateStr))}</span>`;
}
function scheduleMarginCell(days, overrideLabel){
  if(overrideLabel) return `<span class="rpt-normal">${esc(overrideLabel.toUpperCase())}</span>`;
  const cls = reportDateColorClass(days);
  const num = days<0 ? ('−'+Math.abs(days)) : String(days);
  const unitWord = Math.abs(days)===1 ? 'day' : 'days';
  const unit = days<0 ? `${unitWord} (overdue)` : unitWord;
  return `<span class="${cls}"><span class="sched-margin-num">${num}</span><span class="sched-margin-unit">${esc(unit)}</span></span>`;
}
function scheduleRowHtml(r){
  const overrideLabel = r.lateStageOverride ? r.printStatusOverride : null;
  return `<tr>
      <td class="sched-col-title"><button class="sched-item-title" onclick="gotoDetail('${esc(r.id)}')">${esc(r.title)}</button></td>
      <td class="sched-col-block">${esc(r.blockLabel)}</td>
      <td class="sched-col-date">${scheduleDateCell(r.streetDate, r.streetDays, overrideLabel)}</td>
      <td class="sched-col-margin">${scheduleMarginCell(r.streetDays, overrideLabel)}</td>
    </tr>`;
}
function scheduleBlockHtml(){
  const rows = scheduleRows();
  // Round 53 (2026-09-10, David-approved mockup: _mockups/
  // progress_report_section_labels_mockup_2026-09-10.html) — "Title" →
  // "Book Title", to match the Pipeline table's own first column below.
  const body = rows.length
    ? `<div class="rpt-table-card schedule-card"><div class="rpt-table-scroll"><table class="schedule-table">
        <thead><tr><th>Book Title</th><th>Release Block</th><th>Deadline (Street Date)</th><th>Margin</th></tr></thead>
        <tbody>${rows.map(scheduleRowHtml).join('')}</tbody>
      </table></div></div>`
    : `<div class="rpt-table-card schedule-card"><div class="rpt-empty">No In Progress titles have a Release Block assigned right now.</div></div>`;
  return `
    <div class="sched-block-wrap">
      <div class="sched-block-head"><h3>Release Schedule</h3></div>
      <div class="sched-block-sub">In Progress titles with a Release Block assigned &middot; ${rows.length} title${rows.length===1?'':'s'} &middot; sorted soonest Street Date first</div>
      ${body}
    </div>`;
}

// Round 50 (2026-09-07, David-approved mockup: _mockups/
// progress_report_calendar_merge_mockup_2026-09-07.html — "Progress
// Report/Calendar mockup - good call, I'm happy with that.") — the
// standalone Calendar nav tab is gone; Calendar is now a view TOGGLE inside
// this page instead, reusing the exact Active/Archived pill-toggle pattern
// (.qn-mode-toggle/.qn-mode-btn) Quick Notes already established, per the
// mockup's own design reasoning: Report and Calendar aren't a LIST of
// destinations (which is what earns a sidebar, e.g. Order Tracker's), they're
// two different SHAPES of the same underlying date data, and there are only
// ever two of them. Report opens first (matches what the old standalone
// "Progress Report" tab did); Calendar is one click away via the toggle, not
// buried further than it used to be. Nothing inside either view changes —
// same 4-way filter/Copy-Export/Print/Popout on the Report side, same
// Prev/Next/Today/Print Month/Print Year/Sync to Google Calendar (Round 33)
// on the Calendar side — only the entry point moved. Both sub-views are
// always rendered into their own container (#view-report/#view-calendar);
// setReportMode() below just toggles which one is visible, so switching
// modes is instant and never re-fetches anything.
function renderReport(){
  const main=document.getElementById('main');
  document.body.dataset.reportMode = reportMode; // read by the @media print rules in index.html — see the Round 50 comment there
  main.innerHTML = `
    <div class="rpt-page-head">
      <h2 style="font-family:var(--serif);font-weight:normal;font-size:1.3rem">Progress Report</h2>
      <div class="rpt-summary-line" id="rpt-summary-line">${reportSummaryHtml()}</div>
    </div>
    <div class="qn-mode-toggle" role="group" aria-label="Progress Report view">
      <button type="button" class="qn-mode-btn ${reportMode==='report'?'active':''}" id="mode-report-btn" onclick="setReportMode('report')">Report</button>
      <button type="button" class="qn-mode-btn ${reportMode==='calendar'?'active':''}" id="mode-cal-btn" onclick="setReportMode('calendar')">Calendar</button>
    </div>
    <div id="view-report" class="${reportMode==='report'?'':'hidden'}">
      ${scheduleBlockHtml()}
      <!-- Round 53 (2026-09-10, David-approved mockup: _mockups/
           progress_report_section_labels_mockup_2026-09-10.html) — "Pipeline
           Notes" had no heading of its own before this; added here in the
           same structural weight as Release Schedule's own heading just
           above, but sage-toned (not the orange Release Schedule reuses) so
           the two read as matched siblings, not identical blocks. -->
      <div class="pipeline-block-head"><h3>Pipeline</h3></div>
      <div class="pipeline-block-sub">Titles with open Pipeline Notes, filterable below</div>
      <div class="rpt-toolbar">
        <div class="filter-group" role="group" aria-label="Filter">
          <!-- Order per David's explicit confirmation (2026-08-20): All,
               Street Date, Print Deadline, Pipeline Notes — All leftmost.
               Differs from the v3 mockup file's own button order
               (Street/Print/All/Pipeline); this live build follows David's
               later word over the mockup. -->
          <button class="filter-btn ${reportFilter==='all'?'active':''}" onclick="setReportFilter('all')">All</button>
          <button class="filter-btn ${reportFilter==='street'?'active':''}" onclick="setReportFilter('street')">Street Date</button>
          <button class="filter-btn ${reportFilter==='print'?'active':''}" onclick="setReportFilter('print')">Print Deadline</button>
          <button class="filter-btn ${reportFilter==='pipeline'?'active':''}" onclick="setReportFilter('pipeline')">Pipeline Notes</button>
        </div>
        <div class="rpt-toolbar-right">
          <button class="btn btn-primary btn-sm" onclick="openReportExport()">Copy / Export</button>
          <button class="btn btn-sm" onclick="window.print()">Print</button>
          ${isPopoutReport
            ? `<button class="btn btn-sm" id="rpt-popout-refresh-btn" onclick="refreshPopoutReport()">&#8635; Refresh</button>`
            : `<button class="btn btn-sm" onclick="openReportPopout()">Open in New Window</button>`}
        </div>
      </div>
      <div class="rpt-table-card">
        <div class="rpt-table-scroll">
          <table class="report-table">
            <thead>
              <tr><th>Book Title</th><th>Pipeline Notes</th><th>Print Deadline</th><th>Street Date</th></tr>
            </thead>
            <tbody id="rpt-tbody"></tbody>
          </table>
        </div>
        <div id="rpt-empty" class="rpt-empty" style="display:none">Nothing matches this filter right now.</div>
      </div>
    </div>
    <div id="view-calendar" class="${reportMode==='calendar'?'':'hidden'}"></div>`;
  renderReportTable();
  renderCalendar();
}
function setReportFilter(f){ reportFilter=f; renderReport(); }
// Round 50 — pure visibility toggle, no re-render: both sub-views are
// already fully built (renderReport() above always renders both), so
// switching modes is just a class flip, not a rebuild.
function setReportMode(mode){
  reportMode = mode;
  document.body.dataset.reportMode = mode;
  const repBtn=document.getElementById('mode-report-btn'), calBtn=document.getElementById('mode-cal-btn');
  if(repBtn) repBtn.classList.toggle('active', mode==='report');
  if(calBtn) calBtn.classList.toggle('active', mode==='calendar');
  const vr=document.getElementById('view-report'), vc=document.getElementById('view-calendar');
  if(vr) vr.classList.toggle('hidden', mode!=='report');
  if(vc) vc.classList.toggle('hidden', mode!=='calendar');
  // Calendar's 7-column month grid wants the wider 1280px cap Order Tracker
  // uses; Report's table is happy at the narrower 1100px width — see
  // .main-report-cal in index.html and the matching main.className logic in
  // render() (which only runs on a full view change, hence this direct
  // class toggle here too for the same-page mode switch).
  const main=document.getElementById('main');
  if(main) main.classList.toggle('main-report-cal', mode==='calendar');
}
function renderReportTable(){
  const result = getReportRows(reportFilter);
  const tbody = document.getElementById('rpt-tbody');
  const empty = document.getElementById('rpt-empty');
  let bodyRows = [];
  let totalCount = 0;
  if(result.flat){
    totalCount = result.flat.length;
    bodyRows = result.flat.map(reportRowHtml);
  } else {
    totalCount = result.groupA.length + result.groupB.length;
    bodyRows = result.groupA.map(reportRowHtml);
    if(result.groupB.length){
      bodyRows.push(`<tr class="rpt-group-divider"><td colspan="4">No Street/Print Date — by Pipeline Note</td></tr>`);
      bodyRows = bodyRows.concat(result.groupB.map(reportRowHtml));
    }
  }
  if(!totalCount){
    tbody.innerHTML = '';
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';
  tbody.innerHTML = bodyRows.join('');
}

// ─── PROMO CALENDAR (Round 53, 2026-09-10, David-approved mockup:
// _mockups/newsletter_promo_calendar_mockup_2026-09-10.html — "loved it") ───
// Per-title 6-email newsletter drip schedule (Announcement / Excerpt /
// Trailer / Q&A / 30 Days Out / Street Date), replacing the old standalone,
// hand-dated "Newsletter Promo Calendar" Google Sheet. Every date below is
// COMPUTED from each title's own real Street Date at render time — never
// hand-typed — so it can't drift the way the old Sheet did.
//
// Round 56 (2026-09-10, David correction) — scope selector filters by each
// title's actual `blockId` field again (its Release Block assignment),
// NOT a date-range computed from the block's name. Round 54's original
// version filtered by real Street Date falling inside the block's parsed
// date range specifically to route around a data-quality problem found
// while building the mockup — but that approach had a real side effect
// David didn't want: "Last Orgy By the Cemetery" missed its Street Date
// (2026-08-21, now in the past) and dropped out of its block entirely once
// Round 55 added a past-date exclusion on top. David's call: a title that's
// already past its date still belongs in its ORIGINAL Release Block — the
// block is a fixed assignment, not a live date-membership test. So: back
// to blockId, and the past-date exclusion from Round 55 is gone.
//
// The actual data-quality claim from Round 54's comment here was RE-CHECKED
// properly this round (a precise row-boundary scan against the real Sheet,
// not the looser proximity-based check used originally) and turned out to
// be WRONG on 2 of its 3 claimed titles — JACKsploitation! (already
// correctly 2026-h2) and No Diggin' Here (already correctly
// not-yet-assigned) were fine all along. The real, verified correction list
// is much smaller: Born To Lose (blank blockId, should be 2026-h1), The
// Devils (not-yet-assigned, should be 2027-1-2-february-july — it has a
// real 2027-07-01 Street Date), and Last Orgy By the Cemetery itself
// (currently 2026-h1, should be 2026-h2 — this is what made it look "in
// the wrong place" in the first place, independent of the date-exclusion
// issue above). None of these three are written to the Sheet by this
// commit — flagged to Thomas/Marcus as an actual data fix, not guessed at
// or worked around in code a second time.
//
// Persistence: Round 57 (2026-09-10) — the Sent checkbox and Notes field
// are now written to the real `promoCalendar_json` column (Titles!AR),
// added by Marcus and verified clean before wiring this up. Same
// one-JSON-blob-per-title pattern as quickNotes_json (see TITLE_COLS /
// rowToTitle() / titleToRow()) — {"<emailIndex>":{"sent":bool,"notes":str}}
// — read/written through the exact same saveTitle() path every other
// per-title field already uses, not a separate mechanism. No longer
// localStorage-only, no longer per-device.
const PROMO_EMAIL_STEPS = [
  {label:'Announcement', offsetDays:-150},
  {label:'Excerpt', offsetDays:-100},
  {label:'Trailer', offsetDays:-70},
  {label:'Q&A', offsetDays:-45},
  {label:'30 Days Out', offsetDays:-30},
  {label:'Street Date', offsetDays:0},
];
// Round 56 — block list for the scope selector now reuses the SAME
// sortBlocksNewestFirst() comparator that already drives the All Titles
// filter sidebar and the per-title Release Block dropdown (see
// getReleaseBlocks()/populateBlockFilter() above) — this is the "check
// whether the other views share a selector component" fix: they do, via
// this shared function, and it was already newest-first there. Promo
// Calendar's own block-name date parsing is gone along with the date-range
// scoping above, so it just needed to start calling the same shared
// comparator instead of sorting oldest-first on its own.
function promoScopeBlocks(){
  return sortBlocksNewestFirst((data.blocks||[]).filter(b=>b.block_id!=='not-yet-assigned'));
}
function promoDefaultBlockId(){
  const blocks = promoScopeBlocks();
  return blocks.length ? blocks[0].block_id : null; // newest first — see above
}
// Round 57 (2026-09-10) — wired to the real promoCalendar_json Sheet column
// (Marcus's column, verified clean) instead of localStorage. Same per-title
// JSON-blob pattern as quickNotes_json: t.promoCalendar is
// {"<emailIndex>":{"sent":bool,"notes":str}}, parsed in rowToTitle() and
// serialized back in titleToRow() — this file just needs to mutate that
// in-memory object and call saveTitle(), the same write path every other
// per-title edit already uses (immediate, not debounced, same "feels
// instant" rule saveQuickNote() documents — a checkbox tick or leaving a
// Notes field are both explicit, deliberate actions, not per-keystroke
// typing).
function setPromoBlockId(id){ promoBlockId=id; renderPromoCalendar(); }
function promoToggleSent(titleId,i,checked){
  const t=getTitle(titleId); if(!t) return;
  if(!t.promoCalendar) t.promoCalendar={};
  const key=String(i);
  t.promoCalendar[key] = Object.assign({sent:false,notes:''}, t.promoCalendar[key], {sent:checked});
  saveTitle(t.id);
  renderPromoCalendar();
}
function promoNoteChange(titleId,i,value){
  const t=getTitle(titleId); if(!t) return;
  if(!t.promoCalendar) t.promoCalendar={};
  const key=String(i);
  t.promoCalendar[key] = Object.assign({sent:false,notes:''}, t.promoCalendar[key], {notes:value});
  saveTitle(t.id);
}
function promoDateColorClass(days){
  if(days<0) return 'overdue';
  if(days<=30) return 'soon';
  return 'future';
}
function renderPromoCalendar(){
  const main=document.getElementById('main');
  const blocks = promoScopeBlocks();
  if(!promoBlockId) promoBlockId = promoDefaultBlockId();
  if(!blocks.length || !promoBlockId){
    main.innerHTML = `<h1 style="font-size:1.5rem;font-weight:700;color:var(--text-oncream);margin-bottom:10px">Promo Calendar</h1>
      <div class="pc-empty">No Release Blocks found (see the Manage Release Blocks modal on All Titles to add one).</div>`;
    return;
  }
  const activeBlock = blocks.find(b=>b.block_id===promoBlockId) || blocks[0];
  // Round 56 (2026-09-10, David correction) — scoped by each title's own
  // blockId assignment again, not a date-range test. Round 55's "exclude
  // titles whose Street Date has passed" rule is gone too, per David: "Last
  // Orgy missed its deadline but still belongs in the original Release
  // Block" — a title that's already past its date still belongs wherever
  // it was assigned; a fixed assignment, not a live membership test. A
  // title still needs a real Street Date to compute the 6 email slots
  // against, so that part of the filter stays.
  const scopeTitles = data.titles
    .filter(t=>t.blockId===activeBlock.block_id && t.dates && t.dates.streetDate)
    .map(t=>({t, street:new Date(t.dates.streetDate)}))
    .filter(x=>!isNaN(x.street))
    .sort((a,b)=>a.street-b.street);
  const optionsHtml = blocks.map(b=>`<option value="${esc(b.block_id)}" ${b.block_id===activeBlock.block_id?'selected':''}>${esc(b.block_name)}</option>`).join('');
  let overdueCount=0, soonCount=0, sentCount=0, totalCount=0;
  const cardsHtml = scopeTitles.length ? scopeTitles.map(({t,street})=>{
    const rowsHtml = PROMO_EMAIL_STEPS.map((step,i)=>{
      const target = new Date(street); target.setDate(target.getDate()+step.offsetDays);
      const days = daysUntil(target.toISOString().slice(0,10));
      // Round 57 — read straight off the title's own promoCalendar object
      // (Sheet-backed), no separate global state lookup needed now that
      // this isn't one shared localStorage blob keyed by titleId::i.
      const rowState = (t.promoCalendar && t.promoCalendar[String(i)]) || {};
      totalCount++;
      let statusCls, statusLabel, dateCls;
      if(rowState.sent){ statusCls='st-sent'; statusLabel='Sent'; dateCls='future'; sentCount++; }
      else{
        dateCls = promoDateColorClass(days);
        if(days<0){ statusCls='st-overdue'; statusLabel='Overdue'; overdueCount++; }
        else if(days<=30){ statusCls='st-scheduled'; statusLabel='Scheduled'; soonCount++; }
        else { statusCls='st-notstarted'; statusLabel='Not started'; }
      }
      const dateLabel = target.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'});
      const noteVal = esc(rowState.notes||'');
      return `<tr>
        <td><input type="checkbox" class="pc-row-check" title="Check once this email has actually gone out" ${rowState.sent?'checked':''} onchange="promoToggleSent('${t.id}',${i},this.checked)"></td>
        <td class="pc-email-label">${esc(step.label)} <span class="pc-email-num">#${i+1}</span></td>
        <td class="pc-date ${dateCls}">${esc(dateLabel)}</td>
        <td><span class="pc-status ${statusCls}">${esc(statusLabel)}</span></td>
        <td><input type="text" class="pc-notes-field" placeholder="Add a note…" value="${noteVal}" onchange="promoNoteChange('${t.id}',${i},this.value)"></td>
      </tr>`;
    }).join('');
    // Round 55 (2026-09-10, David bug report) — was reading t.author, a
    // field that does not exist on the title object (every title record
    // uses `authors`, plural — see rowToTitle()/contributorLabel() and
    // every other real usage in this file). t.author was always undefined,
    // so this fell through to the 'Author TBC' placeholder on EVERY title,
    // not just genuinely author-less ones — confirmed a real code bug, not
    // blank Sheet data. contributorLabel() reused here for the same
    // "Edited by X" / "X (Author & Editor)" formatting every other author
    // display in the app already uses, rather than raw t.authors.
    const author = contributorLabel(t);
    return `<div class="pc-title-card">
      <div class="pc-title-head">
        <div class="imp-bar" style="background:var(--imprint-${imprintKey(t.imprint)})"></div>
        <div class="pc-title-main">
          <button type="button" class="pc-title-link" onclick="gotoDetail('${t.id}')">${esc(t.title)}</button>
          <span class="pc-title-author">${esc(author||'Author TBC')}</span>
        </div>
      </div>
      <div class="rpt-table-scroll"><table class="pc-table">
        <colgroup><col style="width:36px"><col style="width:15%"><col style="width:12%"><col style="width:13%"><col></colgroup>
        <thead><tr><th>Sent?</th><th>Email</th><th>Target date</th><th>Status</th><th>Notes</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table></div>
    </div>`;
  }).join('') : `<div class="pc-empty">No titles assigned to "${esc(activeBlock.block_name)}" have a Street Date set yet.</div>`;
  main.innerHTML = `
    <h1 style="font-size:1.5rem;font-weight:700;color:var(--text-oncream);margin-bottom:6px">Promo Calendar</h1>
    <div class="pc-page-sub">Newsletter drip schedule per title — announcement through street date. Dates are computed live from each title's own Street Date, not hand-typed.</div>
    <div class="pc-hint">Check the box once an email has actually gone out — it flips that row's Status to <b>Sent</b> (uncheck to revert). Notes are saved as you leave the field.</div>
    <div class="pc-scope-row">
      <select class="pc-block-select" onchange="setPromoBlockId(this.value)">${optionsHtml}</select>
    </div>
    <div class="pc-summary-line">
      <span class="pc-chip"><span class="pc-dot" style="background:var(--terra)"></span> <b>${overdueCount}</b> email${overdueCount===1?'':'s'} overdue</span>
      <span class="pc-chip"><span class="pc-dot" style="background:var(--amber-border)"></span> <b>${soonCount}</b> due within 30 days</span>
      <span class="pc-chip"><span class="pc-dot" style="background:var(--sage-border)"></span> <b>${sentCount}</b> sent</span>
      <span class="pc-chip"><b>${totalCount}</b> emails tracked total (${scopeTitles.length} title${scopeTitles.length===1?'':'s'} &times; 6)</span>
    </div>
    ${cardsHtml}
    <div class="pc-legend">
      <span><span class="pc-dot" style="background:var(--terra)"></span> Overdue</span>
      <span><span class="pc-dot" style="background:var(--amber-border)"></span> Due &le;30 days</span>
      <span><span class="pc-dot" style="background:var(--neutral-dot)"></span> Not started</span>
      <span><span class="pc-dot" style="background:var(--sage-border)"></span> Sent</span>
    </div>`;
}

// ── Copy / Export ──
function reportExportLine(r){
  const lines = [];
  lines.push(r.title);
  if(r.pipelineNotes.length) r.pipelineNotes.forEach(n => lines.push('  Pipeline: ' + n));
  else lines.push('  Pipeline: —');
  // Round 50 — same override-awareness as reportDateCell(): a late-stage
  // manual status overrides the raw days-vs-today (OVERDUE)/(soon) tag here
  // too, so Copy/Export never disagrees with what the on-screen table shows.
  const statusTag = r.lateStageOverride ? ` (${r.printStatusOverride.toUpperCase()})` : '';
  lines.push('  Print Deadline: ' + (r.printDate ? `${formatDate(r.printDate)}${r.lateStageOverride?statusTag:(reportPrintOrdered(r)?' (PRINT ORDERED)':r.printDays<0?' (OVERDUE)':r.printDays<=30?' (soon)':'')}${r.printAuto?' (auto-calc)':''}` : '—'));
  lines.push('  Street Date: ' + (r.streetDate ? `${formatDate(r.streetDate)}${r.lateStageOverride?statusTag:(r.streetDays<0?' (OVERDUE)':r.streetDays<=30?' (soon)':'')}` : '—'));
  lines.push('');
  return lines;
}
function buildReportExportText(){
  const filterLabel = {all:'All', street:'Street Date', print:'Print Deadline', pipeline:'Pipeline Notes'}[reportFilter];
  const lines = [];
  lines.push('BOOK PRODUCTION HUB — PROGRESS REPORT');
  lines.push('As of ' + formatDate(new Date().toDateString()));
  lines.push('Filter: ' + filterLabel);
  lines.push('');
  const result = getReportRows(reportFilter);
  if(result.flat){
    if(!result.flat.length){ lines.push('(nothing matches this filter)'); return lines.join('\n'); }
    result.flat.forEach(r => lines.push(...reportExportLine(r)));
  } else {
    if(!result.groupA.length && !result.groupB.length){ lines.push('(nothing matches this filter)'); return lines.join('\n'); }
    result.groupA.forEach(r => lines.push(...reportExportLine(r)));
    if(result.groupB.length){
      lines.push('-- NO STREET/PRINT DATE — BY PIPELINE NOTE --');
      lines.push('');
      result.groupB.forEach(r => lines.push(...reportExportLine(r)));
    }
  }
  return lines.join('\n');
}
function openReportExport(){
  document.getElementById('report-export-text').value = buildReportExportText();
  document.getElementById('report-export-modal').classList.remove('hidden');
}
function closeReportExport(){ document.getElementById('report-export-modal').classList.add('hidden'); }
function copyReportExport(){
  const ta = document.getElementById('report-export-text');
  ta.select();
  navigator.clipboard.writeText(ta.value).then(()=>{
    const btn = document.querySelector('#report-export-modal .modal-footer .btn-primary');
    if(btn){ const orig = btn.textContent; btn.textContent = 'Copied!'; setTimeout(()=>btn.textContent=orig,1500); }
  }).catch(()=>{ document.execCommand('copy'); });
}

// ─── PROGRESS REPORT POPOUT WINDOW (Round 25, 2026-08-20, David request) ───
// David wants the Progress Report visible in its own window alongside the
// main Hub (e.g. second monitor / split-screen) while he works through
// individual title records. Implementation: the popout is this exact same
// page, reopened in a new browser window with ?popout=report on the URL —
// NOT a second, parallel rendering path. init() above detects that flag,
// forces view='report' and adds the popout-mode body class (CSS below
// hides #app-header/#app-footer/nav/quick-note fab so it reads as a clean
// reference window). This means the popout gets every future report change
// "for free" — it can never drift out of sync with the real
// renderReport()/reportRows() logic the way a hand-duplicated version could.
// Manual refresh ONLY, per David's explicit confirmation — no
// polling/auto-sync between the two windows. Deliberately simple: the
// Refresh button just re-runs the same loadAllData() the main window uses.
function openReportPopout(){
  const url = location.origin + location.pathname + '?popout=report';
  const left = Math.max(0, (window.screenX||0) + 80);
  const top = Math.max(0, (window.screenY||0) + 60);
  const w = window.open(url, 'bookhub-progress-report-popout',
    `width=1000,height=760,left=${left},top=${top},resizable=yes,scrollbars=yes`);
  if(!w){
    alert('This browser blocked the popout window. Please allow popups for this site (Book Production Hub) and try again.');
  } else {
    w.focus();
  }
}
async function refreshPopoutReport(){
  const btn = document.getElementById('rpt-popout-refresh-btn');
  if(btn){ btn.disabled = true; btn.innerHTML = '&#8635; Refreshing…'; }
  await loadAllData(); // re-pulls Sheets data + calls render() -> renderReport()
  const freshBtn = document.getElementById('rpt-popout-refresh-btn'); // re-query: loadAllData()'s render() rebuilt #main
  if(freshBtn){ freshBtn.disabled = false; freshBtn.innerHTML = '&#8635; Refresh'; }
}

// ─── CALENDAR (Round 32, 2026-08-26, David request) ───
// Follows the feasibility assessment given earlier the same day: no schema
// changes needed (dates.softDate/streetDate/printDate/autoPrintDate already
// exist per title), in-app calendar built first as the foundation, print
// stylesheet on top of it — Google Calendar sync is a separate, later piece
// (Marcus Webb's lane, one-way push only), not part of this build.
//
// Monday-first month grid, weekends visually muted (see .cal-cell.weekend
// in index.html), multiple titles on one date stack as small colour/tag
// -coded entries with a "+N more" overflow past 3 (print always shows the
// full list — see .cal-cell-extra print override). Click any entry to jump
// straight to that title's record (gotoDetail — nav consistent with every
// other cross-reference in this app, e.g. the Progress Report's title
// links).
function calPrevMonth(){ calMonth--; if(calMonth<0){ calMonth=11; calYear--; } renderCalendar(); }
function calNextMonth(){ calMonth++; if(calMonth>11){ calMonth=0; calYear++; } renderCalendar(); }
function calToday(){ const n=new Date(); calYear=n.getFullYear(); calMonth=n.getMonth(); renderCalendar(); }

// Monday-first grid of Date objects for one month. Always at least 5 weeks
// (35 cells); a 6th week is included only when the month genuinely spans
// one (the trailing all-next-month week is dropped otherwise) so most
// months don't carry a blank extra row.
function calGridDays(year, month){
  const first = new Date(year, month, 1);
  const firstDow = (first.getDay()+6)%7; // Mon=0 .. Sun=6
  const start = new Date(year, month, 1-firstDow);
  let cells = [];
  for(let i=0;i<42;i++){
    const dt = new Date(start.getFullYear(), start.getMonth(), start.getDate()+i);
    cells.push({dt, inMonth: dt.getMonth()===month, dow: (dt.getDay()+6)%7});
  }
  if(cells.slice(35).every(c=>!c.inMonth)) cells = cells.slice(0,35);
  return cells;
}
// A title's three date fields, resolved (print date honours autoPrintDate,
// same as everywhere else this app reads it — see renderDates()/reportRows()).
function calTitleDateEntries(t){
  const d=t.dates;
  const pd = effPrintDate(t);
  return [['soft',d.softDate],['street',d.streetDate],['print',pd]]
    .filter(([,ds])=>ds)
    .map(([type,ds])=>({type, dt:new Date(ds)}))
    .filter(e=>!isNaN(e.dt));
}
function calendarEntriesForMonth(year, month){
  const out=[];
  data.titles.forEach(t=>{
    calTitleDateEntries(t).forEach(e=>{
      if(e.dt.getFullYear()===year && e.dt.getMonth()===month){
        out.push({titleId:t.id, title:t.title, day:e.dt.getDate(), type:e.type});
      }
    });
  });
  return out;
}
// Round 36 (2026-08-26, David request) — "Month Name (N)" label format,
// e.g. "January (1)", used on both print outputs (Print Month heading and
// the Year Planner's per-row month labels) per David's explicit format ask.
function calMonthNumLabel(month){
  const name = new Date(2000,month,1).toLocaleDateString('en-GB',{month:'long'});
  return `${name} (${month+1})`;
}
const CAL_TYPE_LABEL = {soft:'Soft', street:'Street', print:'Print'};
// Round 33 (2026-08-26, David feedback) — spelled out in full (was So/St/Pr);
// the abbreviations read as unclear at a glance.
const CAL_TYPE_TAG = {soft:'SOFT', street:'STREET', print:'PRINT'};
function calEntryHtml(e){
  return `<button type="button" class="cal-entry cal-entry-${e.type}" onclick="gotoDetail('${esc(e.titleId)}')" title="${esc(CAL_TYPE_LABEL[e.type])} Date — ${esc(e.title)}"><span class="cal-entry-tag">${CAL_TYPE_TAG[e.type]}</span><span class="cal-entry-title">${esc(e.title)}</span></button>`;
}
// Screen: stack up to 3 entries, "+N more" toggles the rest inline. Print
// (see @media print in index.html) always shows every entry and hides the
// toggle — paper has no hover/click, so nothing should stay hidden on it.
function calCellEntriesHtml(dayEntries){
  if(!dayEntries.length) return '';
  const MAX=3;
  if(dayEntries.length<=MAX) return dayEntries.map(calEntryHtml).join('');
  const shown = dayEntries.slice(0,MAX).map(calEntryHtml).join('');
  const extra = dayEntries.slice(MAX).map(calEntryHtml).join('');
  return `${shown}<div class="cal-more-wrap"><button type="button" class="cal-more-btn" onclick="this.parentElement.classList.toggle('open')">+${dayEntries.length-MAX} more</button><div class="cal-cell-extra">${extra}</div></div>`;
}
function calLegendHtml(){
  return `<div class="cal-legend">
    <span class="cal-legend-item"><span class="cal-legend-swatch cal-entry-soft"></span>Soft Date</span>
    <span class="cal-legend-item"><span class="cal-legend-swatch cal-entry-street"></span>Street Date</span>
    <span class="cal-legend-item"><span class="cal-legend-swatch cal-entry-print"></span>Print Date</span>
  </div>`;
}
// Round 50 (2026-09-07) — retargeted from #main to #view-calendar: Calendar
// is now a sub-view rendered inside the merged Progress Report page (see
// renderReport() above) rather than owning the whole page itself. Internal
// logic (grid math, entries, toolbar, Sync to Google Calendar) is otherwise
// untouched — reused as-is, not rebuilt, per the mockup's own framing that
// nothing inside either view should change, only the entry point. The
// on-screen "Calendar" <h2> is dropped (Progress Report's own page-head
// title already covers it now, immediately above the Report/Calendar
// toggle); the PRINT-only month heading (.cal-print-month-head) is kept —
// still needed so Print Month still states which month it is on paper (see
// its own Round 36 comment below), independent of whichever screen title is
// or isn't showing above it.
function renderCalendar(){
  const container=document.getElementById('view-calendar');
  if(!container) return; // not on the Report view (or its Calendar mode not yet rendered) — nothing to draw into
  const monthLabel = new Date(calYear,calMonth,1).toLocaleDateString('en-GB',{month:'long',year:'numeric'});
  const entries = calendarEntriesForMonth(calYear,calMonth);
  const byDay={};
  entries.forEach(e=>{ (byDay[e.day]=byDay[e.day]||[]).push(e); });
  const dowNames=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const head = dowNames.map((n,i)=>`<div class="cal-dow-head${i>=5?' weekend':''}">${n}</div>`).join('');
  const cells = calGridDays(calYear,calMonth).map(c=>{
    const dayEntries = c.inMonth ? (byDay[c.dt.getDate()]||[]) : [];
    // Round 35 (2026-08-26, David request) — box outline around any day
    // that has at least one entry, so days with content stand out from
    // empty ones at a glance. Screen and print both pick this up (see
    // .cal-cell.has-entries in index.html).
    const cls=['cal-cell']; if(!c.inMonth) cls.push('outside'); if(c.dow>=5) cls.push('weekend'); if(dayEntries.length) cls.push('has-entries');
    return `<div class="${cls.join(' ')}"><div class="cal-cell-daynum">${c.dt.getDate()}</div><div class="cal-cell-entries">${calCellEntriesHtml(dayEntries)}</div></div>`;
  }).join('');
  container.innerHTML = `
    <div class="cal-page-head">
      <!-- Round 36 (2026-08-26, David bug report) — Print Month had NO month
           name anywhere on the printed page: the only place the current
           month showed was .cal-month-label inside .cal-toolbar, and the
           toolbar is explicitly hidden in print (display:none!important,
           see @media print in index.html — toolbar controls are
           meaningless on paper). This heading is the fix: screen-hidden
           (.cal-print-month-head, display:none by default), shown only in
           print — so the printed page always states which month it is.
           Format per David's explicit ask, item 3: "Month Name (N)". -->
      <h2 class="cal-print-month-head">${esc(calMonthNumLabel(calMonth))} ${calYear}</h2>
      ${calLegendHtml()}
    </div>
    <div class="cal-toolbar">
      <div class="cal-nav">
        <button type="button" class="btn btn-sm" onclick="calPrevMonth()">&larr; Prev</button>
        <div class="cal-month-label">${esc(monthLabel)}</div>
        <button type="button" class="btn btn-sm" onclick="calNextMonth()">Next &rarr;</button>
        <button type="button" class="btn btn-sm" onclick="calToday()">Today</button>
      </div>
      <div class="cal-toolbar-right">
        <button type="button" class="btn btn-sm" onclick="printCalendarMonth()">Print Month</button>
        <button type="button" class="btn btn-sm" onclick="printCalendarYear()">Print Year Planner</button>
        <button type="button" class="btn btn-primary btn-sm" id="gcal-sync-btn" onclick="onGcalSyncClick()">Sync to Google Calendar</button>
      </div>
    </div>
    <div class="cal-sync-status" id="gcal-sync-status">${esc(typeof gcalLastSyncLabel==='function'?gcalLastSyncLabel():'')}</div>
    <div class="cal-grid">${head}${cells}</div>
    <div id="cal-year-print"></div>`;
}
function printCalendarMonth(){ window.print(); }

// ── Year print — redesigned Round 36 (2026-08-26, David request) as a
// row-per-month DESK PLANNER, replacing the old grid-of-mini-months
// layout entirely. David's own framing: he wants "a year/six months
// planner that can sit on my desk" — a physical at-a-glance reference,
// not just a compact overview — and specifically questioned whether the
// old dense 3x2 grid-of-tiny-month-grids actually made it easy to spot
// which days had events. His suggestion, which this implements: one row
// per month, days running left to right, rather than a small grid-shaped
// mini-month.
//
// Design choice: rows run by DAY-OF-MONTH (1..31), not weekday-aligned.
// A weekday-aligned row-per-month layout is a contradiction — each
// month's 1st falls on a different weekday, so aligning by weekday would
// stagger every row's starting column differently, which is exactly the
// dense/hard-to-scan problem being fixed. A day-of-month ruler (this is
// the standard "wall planner" format sold in office supply stores) keeps
// every row starting at column 1, so a given calendar date is always the
// same column down the whole page — genuinely scannable "what's on the
// 15th all year" at a glance, which is the point of a desk planner.
// Weekend shading is still per-cell (each cell knows its real date), so
// the familiar diagonal weekend banding real printed planners have shows
// up naturally — expected, not a bug.
//
// Scope: single page, all 12 months, landscape A4 — tested at this
// density via the print-CSS-as-screen-CSS technique and it holds up
// legibly (each day cell is ~8mm wide, well clear of the shape marks),
// so there's no need for the old 2-page 6-month split. Shape-per-date-
// type marks (circle/square/triangle) are unchanged from the previous
// year view — already B&W-print-safe and working, so kept as-is.
function calPlannerDayCellHtml(year, month, day, daysInMonth, byDay){
  if(day>daysInMonth) return '<div class="cal-pl-cell cal-pl-blocked"></div>';
  const dow = (new Date(year,month,day).getDay()+6)%7; // Mon=0..Sun=6
  const types = Array.from(byDay[day]||[]);
  const dots = types.map(t=>`<span class="cal-mini-dot cal-mini-dot-${t}"></span>`).join('');
  const cls=['cal-pl-cell']; if(dow>=5) cls.push('weekend');
  return `<div class="${cls.join(' ')}"><span class="cal-pl-daynum">${day}</span><span class="cal-pl-dots">${dots}</span></div>`;
}
function calPlannerRowHtml(year, month, monthEntries){
  const byDay={};
  monthEntries.forEach(e=>{ (byDay[e.day]=byDay[e.day]||new Set()).add(e.type); });
  const daysInMonth = new Date(year,month+1,0).getDate();
  const cells = Array.from({length:31},(_,i)=>calPlannerDayCellHtml(year,month,i+1,daysInMonth,byDay)).join('');
  // Month label format per David's explicit ask (item 3): "Month Name (N)".
  return `<div class="cal-pl-row"><div class="cal-pl-label">${esc(calMonthNumLabel(month))}</div>${cells}</div>`;
}
function calPlannerHeaderRowHtml(){
  const cells = Array.from({length:31},(_,i)=>`<div class="cal-pl-cell cal-pl-headcell">${i+1}</div>`).join('');
  return `<div class="cal-pl-row cal-pl-headrow"><div class="cal-pl-label"></div>${cells}</div>`;
}
// Shaped legend for the year-print view — circle/square/triangle so the
// legend itself still reads correctly if photocopied/printed in B&W.
function calYearLegendHtml(){
  return `<div class="cal-year-legend">
    <span class="cal-year-legend-item"><span class="cal-year-legend-swatch soft"></span>Soft Date (circle)</span>
    <span class="cal-year-legend-item"><span class="cal-year-legend-swatch street"></span>Street Date (square)</span>
    <span class="cal-year-legend-item"><span class="cal-year-legend-swatch print"></span>Print Date (triangle)</span>
  </div>`;
}
function calYearPlannerHtml(year){
  const byMonth = Array.from({length:12},()=>[]);
  data.titles.forEach(t=>{
    calTitleDateEntries(t).forEach(e=>{
      if(e.dt.getFullYear()===year) byMonth[e.dt.getMonth()].push({day:e.dt.getDate(), type:e.type});
    });
  });
  const rows = byMonth.map((entries,i)=>calPlannerRowHtml(year,i,entries)).join('');
  return `<div class="cal-year-page cal-planner-page">
    <div class="cal-year-print-head"><h2>${year} — Year Planner</h2>${calYearLegendHtml()}</div>
    <div class="cal-planner-grid">${calPlannerHeaderRowHtml()}${rows}</div></div>`;
}
function printCalendarYear(){
  const container=document.getElementById('cal-year-print');
  if(!container) return;
  container.innerHTML = calYearPlannerHtml(calYear);
  document.body.classList.add('cal-printing-year');
  calYearPrintStyleEl = document.createElement('style');
  calYearPrintStyleEl.textContent = '@media print{@page{size:A4 landscape;margin:10mm}}';
  document.head.appendChild(calYearPrintStyleEl);
  window.print();
}
window.addEventListener('afterprint', function(){
  if(document.body.classList.contains('cal-printing-year')){
    document.body.classList.remove('cal-printing-year');
    if(calYearPrintStyleEl){ calYearPrintStyleEl.remove(); calYearPrintStyleEl=null; }
  }
});

// ─── INIT ───
window.addEventListener('DOMContentLoaded', init);
function init(){
  setSyncStatus('none');
  // Round 25 (2026-08-20) — popout window: strip the Hub chrome and land
  // straight on the report. The auth overlay/sign-in flow underneath is
  // untouched — this is a genuinely separate window with its own JS memory
  // (google-auth.js's token is deliberately never persisted, see that
  // file's header comment), so it signs in independently of the main
  // window. That's expected, not a bug — flagged in the delivery report.
  if(isPopoutReport){
    document.body.classList.add('popout-mode');
    view = 'report';
  }
  if(!CFG.GOOGLE_CLIENT_ID){
    document.getElementById('auth-error').style.display='block';
    document.getElementById('auth-error').textContent = 'GOOGLE_CLIENT_ID is not set in config.js yet — sign-in is disabled until David creates the OAuth Web application Client ID in Google Cloud Console (see MARCUS_BookProductionHubInfra_2026-07-10.md §3) and pastes it in. Use "Load sample data" below to preview the UI in the meantime.';
    document.getElementById('auth-signin-btn').disabled = true;
  }
  render(); // draws the (empty) shell behind the auth overlay
}
