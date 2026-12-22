import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import {
  getFirestore, collection, deleteField, doc, getDoc, onSnapshot, serverTimestamp, setDoc, writeBatch,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { firebaseConfig, requireSignIn } from './firebase-config.js';
import {
  dutyFor, effectiveSettings, lastDoneFrom, matchesRule, milesMismatch, mostUrgent, readingsNear, resolveItems,
  truckMaintenance, visitServices,
} from './maintenance.js';
import { JOBS, itemKeysFor } from './services.js';
import {
  TIRE_POSITIONS, milesOn, positionName, tireStatus, tiresOverLimit, TIRE_MILES_LIMIT,
} from './trailers.js';
import {
  DRIVE_MILES_LIMIT, STEER_MILES_LIMIT, TRUCK_TIRE_POSITIONS, isSteer, limitFor, truckPositionName,
  truckTireStatus, truckTiresOverLimit,
} from './truck-tires.js';
import { itemName } from './item-names.js';
import {
  KIT_TAGS, kitCategory, kitKey, shoppingList, upcomingWork,
} from './parts.js';
import {
  activeLang, agoText, clockText, dateText, dateTimeText, getLang, setLang, t, useEnglish,
} from './i18n.js';
import {
  QUIET_DAYS, atShop, codeId, codeText, faultSummary, quietDays,
} from './signals.js';
import { downloadLog, downloadTruckRecord } from './records.js';
import {
  POOL_KINDS, SHOP_KINDS, accuracy, auditQueue, costEvents, daysBetween, inWindow, isWork, itemKey, landedCosts,
  lineKind, needsApproval, openItems, receiptItems, receiptMatch, receiptWork, repairText, shopShare, spending,
} from './items.js';
import { fleetBreakdown, periodsFor, pieSlices, spendByKind, tireReport, trendMonths, unitBreakdown, unmatchedItems, workKind } from './analytics.js';
import { complianceList, groupRenewal, nextInspection, splitEvenly, unitCompliance } from './compliance.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (id) => document.getElementById(id);
const fmt = new Intl.NumberFormat('en-US');

let vehicles = [];
let schedules = new Map(); // scheduleId -> maintenanceSchedules doc
let records = {}; // vehicleId -> serviceRecords doc
let assignments = null; // meta/schedules doc: year/model groups
let savedSettings = {}; // meta/settings doc: fleet setup toggles
let dutyDocs = {}; // vehicleId -> dutyCycles doc ({ current, state, metrics, override })
let statusDocs = {}; // vehicleId -> vehicleStatus doc ({ outOfService, reason, since })
// Repairs to do when a truck or trailer is next in the yard (repairTodos
// docs: { vehicleId, vehicleName, unitType, text, status: open|done|removed,
// createdBy, createdAt, doneAt, doneBy, logId }). An open one counts like
// overdue maintenance.
let repairTodos = [];
const openTodos = (vehicleId) => repairTodos.filter((x) => x.vehicleId === vehicleId && x.status === 'open')
  .sort((a, b) => (a.createdMs ?? 0) - (b.createdMs ?? 0));
const dutyModels = () => assignments?.dutyModels ?? {};
const settings = () => effectiveSettings(assignments?.settings, savedSettings);
const company = () => ({ name: savedSettings.companyName ?? '', usdot: savedSettings.usdot ?? '' });
// Trailer tire miles limit: set in the Settings tab, or the default.
const tireLimit = () => Number(savedSettings.tireMilesLimit) || TIRE_MILES_LIMIT;
// Truck tire limits (steer / drive): set in the Settings tab, or the defaults.
const truckTireLimits = () => ({
  steer: Number(savedSettings.tireMilesSteer) || STEER_MILES_LIMIT,
  drive: Number(savedSettings.tireMilesDrive) || DRIVE_MILES_LIMIT,
});
let serviceLog = []; // serviceLog docs: visits (services and repairs) and duty changes
let visitsByTruck = new Map(); // vehicleId -> that truck's serviceLog entries
let trailers = []; // trailers docs
let compliance = {}; // compliance docs by unit id: inspection and registration (compliance.js)
let trailerMilesById = {}; // trailerId -> trailerMiles doc (GPS miles)
let truckTireStarts = {}; // vehicleId -> truckTires doc (where tire miles start)
let openTrailerId = null; // trailer shown in the detail dialog
let trSortKey = 'lastReportedAt'; // most recently reported first
let trSortDir = -1;
let openTruckId = null; // truck shown in the detail dialog
let lastSyncIso = null; // meta/sync lastRun, for "Updated X ago"
let work = null; // the open "Record work" form ({ vehicleId, jobs, extra, unticked, repair, days })
let truckFilter = 'all'; // Trucks tab status buttons (TRUCK_FILTERS)
let sortKey = 'name';
let sortDir = 1;
let partsList = []; // parts docs: the shelf (oil, filters, tires, batteries…)
let kits = {}; // meta/kits doc: { [kitKey]: { [tag]: [{ part, qty }] } }
let receipts = []; // receipts docs (createdMs from createdAt)
let itemUses = []; // itemUses docs: which repair each bought item went into (items.js)
let aiMemory = {}; // meta/aiMemory doc: { notes } admin writes for the AI
let unsubscribers = [];

function show(section) {
  for (const id of ['loading', 'signed-out', 'not-allowed', 'fleet']) $(id).hidden = id !== section;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// "2026-10-05" or an ISO timestamp -> "Oct 5, 2026"
function niceDate(value) {
  if (!value) return '—';
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date(value);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// No signal: a truck or trailer that hasn't reported in QUIET_DAYS (3) days,
// one rule everywhere. Local trucks aren't in Samsara, so they never report.
function isQuiet(v) {
  if (v.local) return false;
  return (quietDays(v.lastReportedAt) ?? Infinity) >= QUIET_DAYS;
}

function timeAgo(iso) {
  if (!iso) return '—';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${Math.max(mins, 0)} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

const STATUS_RANK = { overdue: 0, soon: 1, ok: 2 };
const STATUS_WORD = { overdue: 'OVERDUE', soon: 'DUE SOON', ok: 'OK' };
const STATUS_LABEL = {
  overdue: 'Overdue', soon: 'Due soon', ok: 'OK', done: 'Done', 'n/a': 'N/A',
  'as-needed': 'As needed', 'no-record': 'Waiting for sync',
};

// Attaches each truck's maintenance rows and its most urgent item.
function withMaintenance(v) {
  // The service log is the source of truth for "last done"; serviceRecords
  // only holds each item's launch-day tracking start.
  const last = lastDoneFrom(visitsByTruck.get(v.id), records[v.id]?.items);
  const rows = truckMaintenance(v, schedules, last, new Date(), settings(), dutyModels(), dutyDocs[v.id]);
  // Out-of-service trucks aren't counted as due until they're back.
  const shop = statusDocs[v.id]?.outOfService ? statusDocs[v.id] : null;
  const next = shop ? undefined : mostUrgent(rows);
  const rank = next ? STATUS_RANK[next.status] : shop ? 4 : 3;
  // From Samsara: dash lamps and fault codes, parked in the yard, device gone quiet.
  // Fault readings older than a week (a truck that stopped reporting) are kept
  // for the popup but don't flag the truck.
  const allFaults = faultSummary(v.faults);
  const stale = allFaults && (quietDays(allFaults.time) ?? Infinity) > FRESH_FAULT_DAYS;
  const faults = stale ? null : allFaults;
  const oldFaults = stale ? allFaults : null;
  const here = !v.local && atShop(v.location);
  const quiet = v.local ? null : quietDays(v.lastReportedAt);
  // Tires: miles on each position, and the ones over their limit.
  const tires = truckTireStatus(visitsByTruck.get(v.id), v.odometerMiles, truckTireStarts[v.id]);
  const wornTires = truckTiresOverLimit(tires, truckTireLimits());
  // Needs service (one rule for the shop list and the admin count): something
  // due, a STOP lamp or check engine light, a tire over its limit, or out of
  // service. An emissions or protect lamp alone shows but doesn't count.
  // A repair someone set for its next visit counts too.
  const todos = openTodos(v.id);
  const needsService = Boolean(rows.some(DUE) || shop || faults?.stop || faults?.lamps?.includes('warning') || wornTires.length || todos.length);
  return {
    ...v, rows, next, shop, faults, oldFaults, here, quiet, tires, wornTires, todos, needsService, nextRank: rank * 10 + Math.max(-5, Math.min(5, next?.urgency ?? 5)),
  };
}

const FRESH_FAULT_DAYS = 7;

const plural = (n, word) => `${fmt.format(n)} ${word}${Math.abs(n) === 1 ? '' : 's'}`;

// The dimension (miles / hours / days) that runs out first, as short text.
function limitingText(r) {
  const options = [];
  if (r.milesLeft != null) {
    options.push({ ratio: r.milesLeft / (r.item.intervalMiles || r.item.firstDueMiles), n: r.milesLeft, unit: 'mi' });
  }
  if (r.hoursLeft != null) options.push({ ratio: r.hoursLeft / r.item.intervalHours, n: r.hoursLeft, unit: 'h' });
  if (r.daysLeft != null) options.push({ ratio: r.daysLeft / (r.item.intervalMonths * 30.4), n: r.daysLeft, unit: 'day' });
  const o = options.sort((a, b) => a.ratio - b.ratio)[0];
  if (!o) return STATUS_LABEL[r.status];
  const amount = o.unit === 'day' ? plural(Math.abs(o.n), 'day') : `${fmt.format(Math.abs(o.n))} ${o.unit}`;
  return o.n < 0 ? `${amount} overdue` : `in ${amount}`;
}

const CATEGORY_LABEL = { engine: 'Engine', chassis: 'Chassis', regulatory: 'DOT' };

// "ENGINE" / "CHASSIS" / "DOT" tag shown before a schedule's name.
function categoryTag(schedule) {
  return el('span', `cat-tag cat-${schedule.category}`, CATEGORY_LABEL[schedule.category] ?? schedule.category);
}

function dutyLabel(model, duty) {
  return dutyModels()[model]?.options.find((o) => o.id === duty)?.label ?? duty;
}

// Duty models that apply to a truck, from its schedules, engine first.
function truckDutyModels(v) {
  const ids = (v.scheduleIds ?? []).map((id) => schedules.get(id)).filter((s) => s?.dutyModel);
  return [...new Set(ids.map((s) => s.dutyModel))];
}

function intervalText(item) {
  const parts = [];
  if (item.intervalMiles) parts.push(`${fmt.format(item.intervalMiles)} mi`);
  if (item.intervalHours) parts.push(`${fmt.format(item.intervalHours)} h`);
  if (item.intervalMonths) parts.push(plural(item.intervalMonths, 'month'));
  const every = parts.length ? `Every ${parts.join(' / ')}` : '';
  const first = item.firstDueMiles ? `${item.intervalMiles ? 'First' : 'Once'} at ${fmt.format(item.firstDueMiles)} mi` : '';
  return [first, every].filter(Boolean).join(' · ') || 'As needed';
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function statusDot(status) {
  return el('span', `dot dot-${status}`);
}

// Natural sort so "T-9" comes before "T-10".
function compare(a, b) {
  const x = a[sortKey];
  const y = b[sortKey];
  if (x == null || x === '') return 1;
  if (y == null || y === '') return -1;
  if (typeof x === 'number' && typeof y === 'number') return (x - y) * sortDir;
  return String(x).localeCompare(String(y), undefined, { numeric: true }) * sortDir;
}

// The status buttons above the trucks table: each shows a count and, when
// tapped, shows only those trucks.
const TRUCK_FILTERS = [
  { id: 'all', label: 'All', test: () => true },
  // The same count as the shop view's "N trucks need service".
  { id: 'service', label: 'Needs service', test: (v) => v.needsService },
  { id: 'overdue', label: 'Overdue', test: (v) => v.next?.status === 'overdue' },
  { id: 'soon', label: 'Due soon', test: (v) => v.next?.status === 'soon' },
  { id: 'out', label: 'Out of service', test: (v) => Boolean(v.shop) },
  { id: 'quiet', label: 'No signal 3+ days', test: (v) => v.quiet != null && v.quiet >= QUIET_DAYS },
];

// A row of count buttons under the search box (Trucks and Trailers tabs).
// `optional` filters only show when they have something (or are selected).
function statusFilter(filters, counts, current, onPick, label, optional = []) {
  const shown = filters.filter((f) => !optional.includes(f.id) || counts[f.id] || current === f.id);
  const bar = el('div', 'status-filter');
  bar.style.setProperty('--n', shown.length);
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', label);
  for (const f of shown) {
    const b = el('button', `sf-${f.id}${counts[f.id] ? ' has' : ''}${current === f.id ? ' active' : ''}`);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(current === f.id));
    b.append(el('span', 'sf-n', fmt.format(counts[f.id])), el('span', 'sf-label', f.label));
    b.addEventListener('click', () => onPick(f.id));
    bar.append(b);
  }
  return bar;
}

function render() {
  const q = $('search').value.trim().toLowerCase();
  const all = vehicles.map(withMaintenance);
  const searched = all.filter((v) => !q || [v.name, v.make, v.model, v.year, v.vin].join(' ').toLowerCase().includes(q));
  const counts = Object.fromEntries(TRUCK_FILTERS.map((f) => [f.id, searched.filter(f.test).length]));
  const active = TRUCK_FILTERS.find((f) => f.id === truckFilter) ?? TRUCK_FILTERS[0];
  const visible = searched.filter(active.test).sort(compare);
  $('summary').replaceChildren(statusFilter(TRUCK_FILTERS, counts, truckFilter, (id) => { truckFilter = id; render(); }, 'Show trucks', ['out', 'quiet']));

  $('rows').replaceChildren(...visible.map(row));
  $('empty').hidden = visible.length > 0;
  $('rows').closest('.table-wrap').hidden = visible.length === 0;
  $('empty').textContent = !vehicles.length
    ? 'No trucks in the database yet. On GitHub, run Actions → "Sync Samsara to Firestore".'
    : active.id === 'all' ? 'No trucks match.'
      : `No ${active.label.toLowerCase()} trucks${q ? ' match the search' : ''}.`;

  for (const th of document.querySelectorAll('th[data-sort]')) {
    th.classList.toggle('sorted', th.dataset.sort === sortKey);
    th.dataset.dir = sortDir === 1 ? 'asc' : 'desc';
  }

  if (openTruckId) renderTruck(all.find((v) => v.id === openTruckId));
  if (openTrailerId) renderTrailer();
  renderSchedules();
  renderSetup();
  renderLog();
  renderTrailers();
  renderShop();
  renderParts();
  renderAnalytics();
  renderCompliance();
  renderAdminToday();
}

// ---- Trailers tab --------------------------------------------------------

const isMoving = (c) => (c.speedMph ?? 0) >= 3;

let trailerFilter = 'all'; // Trailers tab count buttons
const TRAILER_FILTERS = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'work', label: 'Needs service', test: (c) => c.needsWork },
  { id: 'yard', label: 'In yard', test: (c) => !isQuiet(c) && trailerInYard(c) },
  { id: 'moving', label: 'Moving', test: (c) => !isQuiet(c) && isMoving(c) },
  { id: 'quiet', label: 'No signal 3+ days', test: (c) => isQuiet(c) },
];

function renderTrailers() {
  if (currentTab() !== 'trailers') return;
  const q = $('tr-search').value.trim().toLowerCase();
  const worn = new Set(trailerList().filter((x) => x.worn.length || x.todos.length).map((x) => x.c.id));
  const searched = trailers
    .map((c) => ({ ...c, miles: trailerMilesById[c.id]?.miles ?? null, needsWork: worn.has(c.id) }))
    .filter((c) => !q || [c.name, c.location, c.trackerModel, c.trackerSerial].join(' ').toLowerCase().includes(q));
  const counts = Object.fromEntries(TRAILER_FILTERS.map((f) => [f.id, searched.filter(f.test).length]));
  const active = TRAILER_FILTERS.find((f) => f.id === trailerFilter) ?? TRAILER_FILTERS[0];
  const visible = searched
    .filter(active.test)
    .sort((a, b) => {
      const x = a[trSortKey];
      const y = b[trSortKey];
      if (x == null || x === '') return 1;
      if (y == null || y === '') return -1;
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * trSortDir;
      return String(x).localeCompare(String(y), undefined, { numeric: true }) * trSortDir;
    });
  $('tr-summary').replaceChildren(statusFilter(TRAILER_FILTERS, counts, trailerFilter, (id) => { trailerFilter = id; renderTrailers(); }, 'Show trailers', ['quiet']));

  $('tr-rows').replaceChildren(...visible.map((c) => {
    const tr = el('tr');
    tr.className = ['clickable', isQuiet(c) && 'quiet'].filter(Boolean).join(' ');
    tr.tabIndex = 0;
    tr.addEventListener('click', () => openTrailer(c.id));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') openTrailer(c.id); });
    const loc = el('td', 'wrap-cell');
    if (c.latitude != null && c.longitude != null) {
      const a = el('a', null, c.location || `${c.latitude.toFixed(4)}, ${c.longitude.toFixed(4)}`);
      Object.assign(a, {
        href: `https://www.google.com/maps?q=${c.latitude},${c.longitude}`,
        target: '_blank',
        rel: 'noopener',
      });
      a.addEventListener('click', (e) => e.stopPropagation());
      loc.append(a);
    } else {
      loc.textContent = c.location || '—';
    }
    const statusText = isMoving(c) ? `Moving · ${Math.round(c.speedMph)} mph` : 'Parked';
    const status = el('td', 'hide-sm');
    status.append(el('span', `dot ${isMoving(c) ? 'dot-ok' : ''}`), document.createTextNode(statusText));
    // On phones the status column is hidden and shown under the unit name instead.
    const unit = el('td', 'strong', c.name || '—');
    const st = compliance[c.id]?.status;
    if (st === 'out' || st === 'sold') unit.append(' ', el('span', 'cp-tag', st === 'sold' ? 'Sold' : 'Out of service'));
    const unitStatus = el('div', 'item-meta show-sm');
    unitStatus.append(el('span', `dot ${isMoving(c) ? 'dot-ok' : ''}`), document.createTextNode(statusText));
    unit.append(unitStatus);
    tr.append(
      unit,
      el('td', 'num', c.miles == null ? '—' : fmt.format(Math.round(c.miles))),
      loc,
      status,
      el('td', 'muted-cell', timeAgo(c.lastReportedAt)),
      el('td', 'muted-cell hide-sm', [c.trackerModel, c.trackerSerial].filter(Boolean).join(' · ') || '—'),
    );
    return tr;
  }));
  $('tr-empty').hidden = visible.length > 0;
  $('tr-rows').closest('.table-wrap').hidden = visible.length === 0;
  $('tr-empty').textContent = trailers.length
    ? (q ? 'No trailers match.' : `No trailers: ${active.label.toLowerCase()}.`)
    : 'No trailers in the database yet. They are added by the next sync.';

  for (const th of document.querySelectorAll('th[data-trsort]')) {
    th.classList.toggle('sorted', th.dataset.trsort === trSortKey);
    th.dataset.dir = trSortDir === 1 ? 'asc' : 'desc';
  }
}

// ---- Service log tab -------------------------------------------------------

const isoDay = (d) => d.toLocaleDateString('en-CA'); // YYYY-MM-DD in local time

// Presets fill in the From/To dates; editing either date switches to "Custom range".
function applyLogPeriod() {
  const period = $('log-period').value;
  for (const id of ['log-from', 'log-to']) $(id).closest('.field').hidden = period !== 'custom';
  if (period === 'custom') return;
  $('log-to').value = period === 'all' ? '' : isoDay(new Date());
  $('log-from').value = period === 'all' ? '' : isoDay(new Date(Date.now() - Number(period) * DAY_MS));
}

function renderLogUnits() {
  const select = $('log-unit');
  const chosen = select.value;
  const names = new Map(vehicles.map((v) => [v.id, v.name]));
  for (const e of serviceLog) if (!names.has(e.vehicleId)) names.set(e.vehicleId, e.vehicleName || e.vehicleId);
  const options = [...names].sort((a, b) => String(a[1]).localeCompare(String(b[1]), undefined, { numeric: true }));
  select.replaceChildren(
    Object.assign(el('option', null, 'All units'), { value: '' }),
    ...options.map(([id, name]) => Object.assign(el('option', null, name), { value: id })),
  );
  select.value = names.has(chosen) ? chosen : '';
}

// Log entries matching the Log tab's filters, newest first.
function filteredLog() {
  const from = $('log-from').value;
  const to = $('log-to').value;
  const unit = $('log-unit').value;
  const rows = serviceLog
    .filter((e) => (!from || e.date >= from) && (!to || e.date <= to) && (!unit || e.vehicleId === unit))
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.loggedAtMs ?? 0) - (a.loggedAtMs ?? 0));
  return { from, to, unit, rows };
}

// Shows "Preparing…" on a button while a PDF is built.
async function withBusy(btn, fn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Preparing PDF…';
  try {
    await fn();
  } catch (err) {
    showAppError(`Could not make the PDF: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function dutyText(v) {
  const models = truckDutyModels(v);
  if (!models.length) return '';
  const model = models[0];
  const d = dutyDocs[v.id] ?? {};
  const duty = d.override?.[model] ?? d.current?.[model] ?? dutyModels()[model]?.default;
  const how = d.override?.[model] ? 'set by hand' : d.current?.[model] ? 'set from Samsara usage' : 'default';
  return `${dutyModels()[model]?.label ?? ''}: ${dutyLabel(model, duty)} (${how})`;
}

function exportTruck(v, btn, from = '', to = '') {
  const entries = serviceLog
    .filter((e) => e.vehicleId === v.id && e.type !== 'duty' && (!from || e.date >= from) && (!to || e.date <= to))
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  return withBusy(btn, () => downloadTruckRecord({
    vehicle: v,
    rows: v.rows.filter((r) => r.status !== 'n/a'),
    intervalText,
    entries,
    dutyText: v.local && !v.scheduleIds?.length ? 'Local truck (not in Samsara); no schedule assigned yet' : dutyText(v),
    company: company(),
    compliance: compliance[v.id] ?? null,
    from,
    to,
  }));
}

function exportLog(btn) {
  const { from, to, unit, rows } = filteredLog();
  const v = unit && vehicles.find((x) => x.id === unit);
  // One truck selected: its full maintenance record for the period.
  if (v) return exportTruck(withMaintenance(v), btn, from, to);
  return withBusy(btn, () => downloadLog({ entries: rows.filter((e) => e.type !== 'duty'), company: company(), from, to }));
}

function renderLog() {
  if (currentTab() !== 'log') return;
  renderLogUnits();
  const { rows, unit } = filteredLog();
  $('log-pdf').textContent = unit && vehicles.some((x) => x.id === unit)
    ? 'Download maintenance record (PDF)'
    : 'Download PDF';

  const services = rows.filter((e) => e.type !== 'duty');
  const dutyChanges = rows.length - services.length;
  // Automatic duty-cycle changes are hidden unless asked for: they'd bury the real work.
  const showAuto = $('log-auto').checked;
  const shown = showAuto ? rows : services;
  const trucks = new Set(services.filter((e) => e.assetType !== 'trailer').map((e) => e.vehicleId)).size;
  const trailerCount = new Set(services.filter((e) => e.assetType === 'trailer').map((e) => e.vehicleId)).size;
  const units = [trucks && plural(trucks, 'truck'), trailerCount && plural(trailerCount, 'trailer')].filter(Boolean).join(' and ');
  $('log-summary').textContent = [
    services.length && `${plural(services.length, 'service')} on ${units}`,
    dutyChanges && `${plural(dutyChanges, 'automatic change')}${showAuto ? '' : ' (hidden)'}`,
  ].filter(Boolean).join(' · ');
  $('log-empty').hidden = shown.length > 0;
  $('log-rows').closest('.table-wrap').hidden = shown.length === 0;
  $('log-empty').textContent = serviceLog.length
    ? 'No services match these filters.'
    : 'No services recorded yet. Open a truck and use "Record work".';

  $('log-rows').replaceChildren(...shown.map((e) => {
    const tr = el('tr');
    const unitCell = el('td', 'strong');
    const link = el('button', 'link-btn', e.vehicleName || e.vehicleId);
    link.type = 'button';
    link.addEventListener('click', () => {
      if (e.assetType === 'trailer') openTrailer(e.vehicleId);
      else if (vehicles.some((v) => v.id === e.vehicleId)) openTruck(e.vehicleId);
    });
    unitCell.append(link);
    const service = el('td', 'wrap-cell', e.itemName || e.itemId);
    if (e.type === 'duty') service.prepend(el('span', 'badge badge-auto', 'Auto'), ' ');
    if (e.type === 'repair') service.prepend(el('span', 'badge badge-repair', 'Repair'), ' ');
    const done = visitServices(e).map(itemNameFor).filter(Boolean);
    if (done.length) service.append(el('div', 'item-meta', `Marked done: ${done.join(', ')}`));
    const extra = [e.loggedBy && `Logged by ${e.loggedBy}`].filter(Boolean);
    if (extra.length) service.append(el('div', 'item-meta', extra.join(' · ')));
    if (e.note) service.append(el('div', 'item-meta show-sm', `"${e.note}"`));
    tr.append(
      el('td', null, e.date ? niceDate(e.date) : 'Not written'),
      unitCell,
      service,
      el('td', e.miles == null ? 'num empty' : 'num', e.miles == null ? '—' : fmt.format(e.miles)),
      el('td', 'num hide-sm', e.hours == null ? '—' : fmt.format(e.hours)),
      el('td', 'wrap-cell muted-cell hide-sm', e.note || ''),
    );
    return tr;
  }));
}

// ---- Schedules tab ---------------------------------------------------------

// The shop view is the main page; the rest is the admin side.
const TABS = ['shop', 'inventory', 'today', 'trucks', 'trailers', 'parts', 'analytics', 'compliance', 'schedules', 'log', 'settings', 'kits'];
// The inventory person's page is the admin Parts tab, in the shop look.
const viewOf = (tab) => (tab === 'inventory' ? 'parts' : tab);
const VIEWS = TABS.filter((x) => x !== 'inventory');

// ---- Popups and the Back button ---------------------------------------------
// Each popup adds a history step, so the phone's Back button closes the top
// popup instead of leaving the page. Closing a popup with its own button (or
// Esc) takes that step back off.
let ignorePop = 0;
let closingFromBack = false;
function showDialog(dlg) {
  if (dlg.open) return;
  dlg.showModal();
  history.pushState({ dialog: dlg.id }, '');
}
for (const id of ['work', 'truck', 'schedule', 'pdlg']) {
  $(id).addEventListener('close', () => {
    if (closingFromBack || history.state?.dialog !== id) return;
    ignorePop += 1;
    history.back();
  });
}
addEventListener('popstate', () => {
  if (ignorePop) { ignorePop -= 1; return; }
  const top = ['pdlg', 'work', 'truck', 'schedule'].map((id) => $(id)).find((d) => d.open);
  if (!top) return;
  closingFromBack = true;
  top.close();
  closingFromBack = false;
});

// ---- Roles: Mechanic, Inventory, Admin ------------------------------------------
// The switch at the top right. Mechanic is open; Inventory and Admin each
// have a password (any capitals). Not real security (anyone can read them
// here): it only keeps each person on their own pages. Each device remembers
// a password once it's typed, and the admin one opens Inventory too.
// Each role has its own address (deploy-pages.yml serves the same app at
// each): aslog.dev (mechanic), /parts or /receipts (inventory), /admin, and
// /analytics (the office's Analytics only).
const ROLES = ['mechanic', 'inventory', 'admin'];
const ROLE_HOME = { mechanic: '/', inventory: '/receipts', admin: '/admin' };
const ROLE_LOCKS = {
  inventory: { password: 'antonio', key: 'aslog.inventory' },
  // Admin also opens with the buyer's password, typed on the admin page.
  admin: { password: 'Covington', also: ['antonio'], key: 'aslog.admin' },
};
// The office's own password for aslog.dev/analytics; it opens that page only.
// The buyer's password opens it too (their Analytics ↗ tab).
const ANALYTICS_LOCK = { password: 'andrea', key: 'aslog.analyticsPage' };
const remembered = (key) => { try { return localStorage.getItem(key) === 'yes'; } catch { return false; } };
const adminUnlocked = () => remembered(ROLE_LOCKS.admin.key);
const roleUnlocked = (role) => role === 'mechanic' || adminUnlocked() || (role === 'inventory' && remembered(ROLE_LOCKS.inventory.key))
  || (role === 'admin' && ANALYTICS_PAGE && (remembered(ANALYTICS_LOCK.key) || remembered(ROLE_LOCKS.inventory.key)));
const roleOfTab = (tab) => (tab === 'shop' ? 'mechanic' : tab === 'inventory' ? 'inventory' : 'admin');
const PAGE = (() => {
  const last = location.pathname.replace(/\/+$/, '').split('/').pop();
  return last === 'analytics' ? 'analytics' : last === 'admin' ? 'admin' : last === 'parts' || last === 'receipts' ? 'inventory' : 'mechanic';
})();
const ANALYTICS_PAGE = PAGE === 'analytics';
const ADMIN_TABS = TABS.filter((x) => x !== 'shop' && x !== 'inventory');
// The tab this page shows: its own view, or on /admin the admin tab in the hash.
function wantedTab() {
  if (PAGE === 'analytics') return 'analytics';
  if (PAGE === 'inventory') return 'inventory';
  const hash = location.hash.slice(1);
  if (PAGE === 'admin') return ADMIN_TABS.includes(hash) ? hash : 'today';
  return 'shop';
}
// Admin uses the office's Analytics page (aslog.dev/analytics), not a copy.
if (PAGE === 'admin' && location.hash === '#analytics') location.replace('/analytics');
// Old links to aslog.dev/#inventory or /#trucks go to the new addresses.
if (PAGE === 'mechanic') {
  const hash = location.hash.slice(1);
  if (hash === 'inventory') location.replace('/receipts');
  else if (hash === 'analytics') location.replace('/analytics');
  else if (ADMIN_TABS.includes(hash)) location.replace(`/admin#${hash}`);
}
let lockRole = null; // the role the password popup is for
let lastAllowedHash = ''; // where Cancel goes back to

function askPassword(role) {
  lockRole = role;
  const dlg = $('admin-lock');
  $('admin-lock-title').textContent = ANALYTICS_PAGE ? 'Analytics' : t('lockTitle', t('roles')[role]);
  $('admin-pass').placeholder = t('adminPassword');
  $('admin-pass-error').hidden = true;
  $('admin-pass-error').textContent = t('adminWrong');
  $('admin-pass-ok').textContent = t('adminOpen');
  $('admin-pass-cancel').textContent = t('cancel');
  $('admin-pass').value = '';
  if (!dlg.open) dlg.showModal();
  $('admin-pass').focus();
}

function currentTab() {
  const tab = wantedTab();
  if (!TABS.includes(tab)) return 'shop';
  // Locked: stay on the last page this device could open (behind the password box).
  return roleUnlocked(roleOfTab(tab)) ? tab : lastAllowedHash.slice(1) || 'shop';
}

// The role switch: three buttons on a wide screen, a menu on a phone.
function renderRoleSwitch() {
  const role = roleOfTab(currentTab());
  $('role-current').textContent = t('roles')[role];
  for (const b of document.querySelectorAll('#role-menu button')) {
    b.textContent = t('roles')[b.dataset.role];
    b.classList.toggle('active', b.dataset.role === role);
    b.setAttribute('aria-pressed', String(b.dataset.role === role));
  }
}
function pickRole(role) {
  $('role-switch').classList.remove('open');
  $('role-current').setAttribute('aria-expanded', 'false');
  if (role === roleOfTab(currentTab())) return;
  location.href = ROLE_HOME[role];
}

function showTab() {
  const tab = currentTab();
  for (const x of VIEWS) $(`${x}-view`).hidden = x !== viewOf(tab);
  // Mechanic and Inventory: the shop look, EN/ES. Admin: English, admin tabs.
  const shop = roleOfTab(tab) !== 'admin';
  useEnglish(!shop);
  document.body.classList.toggle('shop-mode', shop);
  $('admin-nav').hidden = shop;
  $('lang').hidden = !shop;
  lastAllowedHash = tab === 'shop' ? '' : `#${tab}`;
  renderRoleSwitch();
  // Admin's five groups; the open group's sections show in the bar under them.
  let group = null;
  for (const a of document.querySelectorAll('#admin-nav a[data-tabs]')) {
    const on = a.dataset.tabs.split(' ').includes(tab);
    if (on) group = a;
    a.classList.toggle('active', on);
    a.setAttribute('aria-current', on ? 'page' : 'false');
  }
  const sections = group ? group.dataset.tabs.split(' ') : [];
  const pages = group?.dataset.links ? group.dataset.links.split(' ') : [];
  $('admin-subnav').hidden = shop || sections.length + pages.length < 2;
  $('admin-subnav').replaceChildren(...sections.map((x) => {
    const a = el('a', x === tab ? 'active' : '', SECTION_NAMES[x] ?? x);
    a.href = `#${x}`;
    if (x === tab) a.setAttribute('aria-current', 'page');
    return a;
  }), ...pages.map((path) => Object.assign(el('a', null, `${SECTION_NAMES[path] ?? path} ↗`), { href: path })));
  // On a phone the tab row scrolls; keep the open tab in view.
  document.querySelector('.tabs a.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

const SECTION_NAMES = {
  trucks: 'Trucks', trailers: 'Trailers', compliance: 'Inspections', '/analytics': 'Analytics', parts: 'Parts',
  settings: 'Settings', schedules: 'Schedules', kits: 'Parts & kits',
};

const yearRange = (min, max) => (min === max ? `${min}` : `${min}–${max}`);

// Titled by the model years actually in the fleet (falls back to the rule's range).
function groupTitle(match, trucks) {
  const years = trucks.map((v) => Number(v.year)).filter(Boolean);
  const range = years.length
    ? yearRange(Math.min(...years), Math.max(...years))
    : yearRange(match.yearMin, match.yearMax);
  return `${range} ${titleCase(match.make)} ${match.model.length <= 4 ? match.model : titleCase(match.model)}`;
}

function scheduleTable(schedule, duty = null) {
  const wrap = el('div', 'sched-block');
  const head = el('div', 'sched-head');
  const h3 = el('h3');
  h3.append(categoryTag(schedule), el('span', null, schedule.name));
  head.append(h3);
  const link = el('a', 'muted', 'Manual');
  Object.assign(link, { href: schedule.sourceUrl, target: '_blank', rel: 'noopener', title: schedule.sourceTitle });
  head.append(link);
  wrap.append(head);

  const table = el('table', 'sched-table');
  const thead = el('thead');
  const hr = el('tr');
  ['Service', 'Interval', 'Details'].forEach((h) => hr.append(el('th', null, h)));
  thead.append(hr);
  const tbody = el('tbody');
  for (const item of resolveItems(schedule, settings(), duty)) {
    const tr = el('tr');
    const nameCell = el('td', 'strong', item.name);
    if (item.adjusted) nameCell.append(el('span', 'badge', 'Adjusted'));
    tr.append(nameCell, el('td', 'interval-cell', intervalText(item)));
    const details = el('td', 'details-cell');
    if (item.notes) details.append(el('div', 'item-meta', item.notes));
    if (item.tasks?.length) {
      const d = el('details', 'item-tasks');
      d.append(el('summary', null, `${item.tasks.length} tasks`));
      const ul = el('ul');
      item.tasks.forEach((t) => ul.append(el('li', null, t)));
      d.append(ul);
      details.append(d);
    }
    tr.append(details);
    tbody.append(tr);
  }
  table.append(thead, tbody);
  const scroll = el('div', 'table-wrap');
  scroll.append(table);
  wrap.append(scroll);
  return wrap;
}

function renderSetup() {
  if (currentTab() !== 'settings') return;
  for (const [id, key] of [['company-name', 'companyName'], ['company-usdot', 'usdot']]) {
    if (document.activeElement !== $(id)) $(id).value = savedSettings[key] ?? '';
  }
  const limits = truckTireLimits();
  for (const [id, value] of [['tire-limit', tireLimit()], ['tire-limit-steer', limits.steer], ['tire-limit-drive', limits.drive]]) {
    if (document.activeElement !== $(id)) $(id).value = value;
  }
  const defs = assignments?.settings ?? [];
  $('fleet-setup').hidden = defs.length === 0;
  const current = settings();

  const save = async (d, value, buttons) => {
    buttons.forEach((b) => { b.disabled = true; });
    try {
      await setDoc(doc(db, 'meta', 'settings'), { [d.id]: value, updatedAt: serverTimestamp() }, { merge: true });
    } catch (err) {
      showAppError(`Could not save the setting: ${err.message}`);
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  };

  $('setup-toggles').replaceChildren(...defs.map((d) => {
    if (d.type === 'miles') return milesSetting(d, current[d.id], save);
    // Same layout as every other setting: label (and what it applies to), the
    // control (two equal buttons), then the help text.
    const row = el('div', 'setting-row');
    const label = el('div', 'setting-label', d.question ?? d.label);
    label.append(el('span', 'chip', d.appliesTo));
    const seg = el('div', 'choice-pair');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', d.question ?? d.label);
    const buttons = [true, false].map((value) => {
      const text = d.choices?.[value ? 'on' : 'off'] ?? (value ? 'Yes' : 'No');
      const b = el('button', current[d.id] === value ? 'active' : '', text);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(current[d.id] === value));
      return b;
    });
    buttons.forEach((b, i) => b.addEventListener('click', () => {
      const value = i === 0;
      if (current[d.id] === value) return;
      const text = d.choices?.[value ? 'on' : 'off'] ?? (value ? 'Yes' : 'No');
      if (confirm(`Change "${d.question ?? d.label}" to "${text}" for ALL trucks?`)) save(d, value, buttons);
    }));
    seg.append(...buttons);
    row.append(label, seg, el('p', 'setting-help', d.description));
    return row;
  }));
}

// A setting that's either the manufacturer's numbers or the shop's own, in
// thousands of miles (the oil change interval): two buttons, then the miles.
function milesSetting(d, value, save) {
  const row = el('div', 'setting-row');
  const label = el('div', 'setting-label', d.question ?? d.label);
  label.append(el('span', 'chip', d.appliesTo));
  const custom = Number(value) > 0;
  const seg = el('div', 'choice-pair');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', d.question ?? d.label);
  const [maker, own] = [d.choices?.on ?? 'Manufacturer', d.choices?.off ?? 'Custom'].map((text, i) => {
    const on = i === 1 ? custom : !custom;
    const b = el('button', on ? 'active' : '', text);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(on));
    return b;
  });
  seg.append(maker, own);
  // Custom: every N thousand miles.
  const milesRow = el('div', 'miles-row');
  const input = Object.assign(el('input'), {
    type: 'number', inputMode: 'numeric', min: 5, max: 150, step: 1, value: custom ? Number(value) / 1000 : 30,
  });
  input.setAttribute('aria-label', `${d.question ?? d.label} (thousand miles)`);
  const apply = Object.assign(el('button', 'btn', 'Save'), { type: 'button' });
  milesRow.append(el('span', null, 'Every'), input, el('span', null, 'thousand miles'), apply);
  milesRow.hidden = !custom;
  input.addEventListener('input', () => input.setCustomValidity(''));
  maker.addEventListener('click', () => {
    if (!custom) return;
    if (confirm(`Use each manufacturer's oil change interval for ALL trucks again?`)) save(d, null, [maker, own, apply]);
  });
  own.addEventListener('click', () => {
    maker.classList.remove('active');
    own.classList.add('active');
    milesRow.hidden = false;
    input.focus();
  });
  apply.addEventListener('click', () => {
    const k = Number(input.value);
    if (!(k >= 5 && k <= 150)) {
      input.setCustomValidity('Thousands of miles, 5 to 150 (30 = every 30,000 mi)');
      input.reportValidity();
      return;
    }
    const miles = Math.round(k) * 1000;
    if (miles === Number(value)) return;
    if (confirm(`Change oil changes to every ${miles.toLocaleString('en-US')} mi for ALL trucks, in place of the manufacturer's interval?`)) save(d, miles, [maker, own, apply]);
  });
  row.append(label, seg, milesRow, el('p', 'setting-help', d.description));
  return row;
}

let openGroupKey = null; // year/model group shown in the schedule popup
let groupDutyView = {}; // dutyModel -> duty shown in the schedule popup

function scheduleGroups() {
  const groups = assignments.assignments.map((a) => ({
    ...a,
    key: a.schedules.join('|') + JSON.stringify(a.match),
    trucks: vehicles
      .filter((v) => matchesRule(v, a.match))
      .sort((x, y) => String(x.name).localeCompare(String(y.name), undefined, { numeric: true })),
  }));
  // Most trucks first; ties keep their order (oldest model first).
  return groups.sort((a, b) => b.trucks.length - a.trucks.length);
}

function groupEngine(g) {
  return g.schedules.map((id) => schedules.get(id)).find((s) => s?.category === 'engine');
}

function renderSchedules() {
  if (currentTab() !== 'schedules' && !openGroupKey) return;
  const groupsEl = $('sched-groups');
  if (!assignments || !schedules.size) {
    $('sched-intro').textContent = 'Loading schedules…';
    groupsEl.replaceChildren();
    return;
  }
  $('sched-intro').textContent = 'Tap a model to see its schedule.';

  const groups = scheduleGroups();
  groupsEl.replaceChildren(...groups.map((g) => {
    const b = el('button', `group-row${g.trucks.length ? '' : ' group-empty'}`);
    b.type = 'button';
    const main = el('span', 'group-main');
    main.append(el('span', 'group-name', groupTitle(g.match, g.trucks)));
    for (const category of ['engine', 'chassis']) {
      const sched = g.schedules.map((id) => schedules.get(id)).find((s) => s?.category === category);
      if (!sched) continue;
      const line = el('span', 'group-line');
      line.append(categoryTag(sched), el('span', 'muted', sched.name));
      main.append(line);
    }
    b.append(main, el('span', 'chip', g.trucks.length ? plural(g.trucks.length, 'truck') : 'None'), el('span', 'chev', '›'));
    b.addEventListener('click', () => openGroup(g.key));
    return b;
  }));

  if (openGroupKey) renderGroup(groups.find((g) => g.key === openGroupKey));
}

function openGroup(key) {
  openGroupKey = key;
  groupDutyView = {};
  renderSchedules();
  showDialog($('schedule'));
}

function renderGroup(g) {
  if (!g) { $('schedule').close(); return; }
  $('s-title').textContent = groupTitle(g.match, g.trucks);
  $('s-sub').textContent = [
    groupEngine(g)?.name,
    `Applies to ${yearRange(g.match.yearMin, g.match.yearMax)} models`,
    g.notes,
  ].filter(Boolean).join(' · ');

  const body = $('s-body');
  body.replaceChildren();
  const engine = groupEngine(g);
  const engineDuty = (v) => (engine?.dutyModel ? dutyFor(engine, dutyModels(), dutyDocs[v.id]) : null);
  if (g.trucks.length) {
    const chips = el('div', 'truck-chips');
    for (const v of g.trucks) {
      const duty = engineDuty(v);
      const label = [v.name, v.year, duty && dutyLabel(engine.dutyModel, duty)].filter(Boolean).join(' · ');
      const b = el('button', 'chip chip-btn', label);
      b.type = 'button';
      b.addEventListener('click', () => { $('schedule').close(); openTruck(v.id); });
      chips.append(b);
    }
    body.append(chips);
  } else {
    body.append(el('p', 'muted', 'No trucks in the fleet match this group right now.'));
  }
  for (const id of g.schedules) {
    const schedule = schedules.get(id);
    if (!schedule) continue;
    const model = schedule.dutyModel && dutyModels()[schedule.dutyModel];
    if (!model) {
      body.append(scheduleTable(schedule));
      continue;
    }
    // Show the duty cycle most of this group's trucks are on, switchable.
    if (!groupDutyView[schedule.dutyModel]) {
      const counts = {};
      for (const v of g.trucks) {
        const d = dutyFor(schedule, dutyModels(), dutyDocs[v.id]);
        counts[d] = (counts[d] ?? 0) + 1;
      }
      groupDutyView[schedule.dutyModel] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? model.default;
    }
    const shown = groupDutyView[schedule.dutyModel];
    const table = scheduleTable(schedule, shown);
    const seg = el('div', 'segmented');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', model.label);
    for (const o of model.options) {
      const n = g.trucks.filter((v) => dutyFor(schedule, dutyModels(), dutyDocs[v.id]) === o.id).length;
      const b = el('button', o.id === shown ? 'active' : '', n ? `${o.label} · ${n}` : o.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(o.id === shown));
      b.addEventListener('click', () => { groupDutyView[schedule.dutyModel] = o.id; renderSchedules(); });
      seg.append(b);
    }
    // The switcher sits right under the schedule's heading.
    const rule = el('p', 'item-meta seg-rule', model.options.find((o) => o.id === shown)?.rule ?? '');
    table.querySelector('.sched-head').after(seg, rule);
    body.append(table);
  }
  body.append(el('p', 'muted footnote', `Duty cycle: ${assignments.dutyCycle}. ${assignments.notes}`));
}

function titleCase(s) {
  return s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

function cell(text, className = '') {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function nextCell(v) {
  const td = el('td', 'next-cell');
  if (v.shop) {
    td.append(el('span', 'badge badge-shop', 'Out of service'), el('span', 'next-when', v.shop.reason || ''));
    return td;
  }
  if (!v.next) {
    td.append(el('span', 'muted-cell', v.scheduleIds?.length ? 'Waiting for sync' : 'No schedule'));
    return td;
  }
  td.append(statusDot(v.next.status), el('span', 'next-name', v.next.item.name), el('span', `next-when when-${v.next.status}`, limitingText(v.next)));
  return td;
}

// A dash lamp's name in the current language (the code name if a label is missing).
const lampName = (lamp) => t('lamp')?.[lamp] ?? lamp;
const SHORT_LAMP = { stop: 'STOP', warning: 'Check eng.', emissions: 'Emissions', protect: 'Protect' };

// Truck number plus small flags from Samsara: lamps, in the yard, no signal.
function nameCell(v) {
  const td = cell(v.name || '—', 'strong nowrap pin');
  const flags = signalBadges(v, { short: true });
  if (flags.length) {
    const div = el('div', 'name-flags');
    div.append(...flags);
    td.append(div);
  }
  return td;
}

// `lampsOnly`: the shop list's section headings already say in yard / no signal.
function signalBadges(v, { short = false, lampsOnly = false } = {}) {
  const out = [];
  for (const lamp of v.faults?.lamps ?? []) {
    // Red for STOP, yellow for check engine, gray for the rest (emissions, protect).
    const kind = lamp === 'stop' ? 'stop' : lamp === 'warning' ? 'lamp' : 'minor';
    const badge = el('span', `sig sig-${kind}`, short ? SHORT_LAMP[lamp] : lampName(lamp));
    badge.title = lampName(lamp);
    out.push(badge);
  }
  if (lampsOnly) return out;
  if (v.here) out.push(el('span', 'sig sig-here', t('atShop')));
  if (v.quiet != null && v.quiet >= QUIET_DAYS && !v.shop) out.push(el('span', 'sig sig-quiet', short ? `No signal ${v.quiet}d` : t('noSignal', v.quiet)));
  return out;
}

// Lamps and the codes that matter, for the truck popup and the Record work form.
function faultsBox(v, { showMinor = true } = {}) {
  const f = v.faults ?? (showMinor ? v.oldFaults : null);
  if (!f) return null;
  const box = el('div', 'faults-box');
  box.append(el('div', 'section-title', t('activeFaults')));
  if (f.lamps.length) {
    const lamps = el('div', 'fault-lamps');
    f.lamps.forEach((l) => lamps.append(el('span', `sig sig-${l === 'stop' ? 'stop' : 'lamp'}`, lampName(l))));
    box.append(lamps);
  }
  const ul = el('ul', 'fault-list');
  f.major.forEach((c) => ul.append(el('li', null, codeText(c))));
  if (f.major.length) box.append(ul);
  if (f.minor.length) {
    if (showMinor) {
      const more = el('details', 'fault-minor');
      more.append(el('summary', null, t('minorCodes', f.minor.length)));
      const ul2 = el('ul', 'fault-list');
      f.minor.forEach((c) => ul2.append(el('li', null, codeText(c))));
      more.append(ul2);
      box.append(more);
    } else {
      box.append(el('p', 'muted', t('minorCodes', f.minor.length)));
    }
  }
  if (f.time) box.append(el('p', 'item-meta', `Samsara · ${agoText(f.time)}`));
  return box;
}

function row(v) {
  const tr = document.createElement('tr');
  tr.className = ['clickable', isQuiet(v) && 'quiet'].filter(Boolean).join(' ');
  tr.tabIndex = 0;
  tr.addEventListener('click', () => openTruck(v.id));
  tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') openTruck(v.id); });
  const miles = v.odometerMiles == null ? '—' : fmt.format(v.odometerMiles);
  const milesCell = cell(miles, 'num strong');
  if (v.odometerSource === 'gps') milesCell.title = 'GPS odometer (no ECU reading)';
  tr.append(
    nameCell(v),
    nextCell(v),
    milesCell,
    cell(v.year || '—'),
    cell(titleCase(v.make || '—'), 'nowrap'),
    cell(titleCase(v.model || '—'), 'nowrap'),
    cell(v.engineHours == null ? '—' : fmt.format(v.engineHours), 'num'),
    cell(v.local ? 'Local truck' : timeAgo(v.lastReportedAt), 'muted-cell nowrap'),
  );
  return tr;
}

// ---- Truck detail dialog -------------------------------------------------

function openTruck(id) {
  openTruckId = id;
  render();
  showDialog($('truck'));
}

// "Repairs for next visit" on a truck's or trailer's page. Anyone (admin or
// mechanic) adds one; it puts the unit on the yard list when it's back, like
// overdue maintenance. Done or Remove closes it; Record work can close it too.
// v: { id, name, local, todos, unitType }
function todoSection(v) {
  const box = el('div', 'todo-box');
  box.append(el('h3', 'section-title', t('todoTitle')));
  for (const x of v.todos) {
    const row = el('div', 'todo-row');
    const text = el('div', 'todo-text');
    text.append(el('span', null, x.text), el('span', 'todo-meta', [x.createdBy, x.createdMs ? dateText(new Date(x.createdMs).toLocaleDateString('en-CA')) : null].filter(Boolean).join(' · ')));
    const done = Object.assign(el('button', 'btn btn-ghost todo-btn', t('todoDone')), { type: 'button' });
    done.addEventListener('click', () => closeTodo(x, 'done'));
    const remove = Object.assign(el('button', 'link-btn todo-remove', t('todoRemove')), { type: 'button' });
    remove.addEventListener('click', () => closeTodo(x, 'removed'));
    row.append(text, done, remove);
    box.append(row);
  }
  const form = el('form', 'todo-add');
  const input = Object.assign(el('input'), { type: 'text', placeholder: t('todoPlaceholder'), maxLength: 200 });
  input.setAttribute('aria-label', t('todoPlaceholder'));
  const add = Object.assign(el('button', 'btn todo-add-btn', t('todoAdd')), { type: 'submit' });
  form.append(input, add);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    add.disabled = true;
    try {
      const ref = doc(collection(db, 'repairTodos'));
      await setDoc(ref, {
        id: ref.id, vehicleId: v.id, vehicleName: v.name, unitType: v.unitType ?? 'truck', text, status: 'open',
        createdBy: rememberedName() || null, createdAt: serverTimestamp(),
      });
    } catch (err) {
      add.disabled = false;
      showAppError(t('couldNotSave', err.message));
    }
  });
  box.append(form);
  if (!v.todos.length) box.append(el('p', 'muted todo-hint', v.local ? t('todoHintLocal') : t('todoHint')));
  return box;
}

async function closeTodo(x, status, extra = {}) {
  try {
    await setDoc(doc(db, 'repairTodos', x.id), { status, doneAt: serverTimestamp(), doneBy: rememberedName() || null, ...extra }, { merge: true });
    showUndo(t(status === 'done' ? 'todoClosed' : 'todoRemoved', x.text), () => setDoc(doc(db, 'repairTodos', x.id), { status: 'open', doneAt: null, doneBy: null, logId: null }, { merge: true }));
  } catch (err) {
    showAppError(t('couldNotSave', err.message));
  }
}

function dutySection(v, models) {
  const dutyDoc = dutyDocs[v.id] ?? {};
  const section = el('details', 'duty');
  const engineModel = models[0];
  const engineDuty = dutyDoc.override?.[engineModel] ?? dutyDoc.current?.[engineModel] ?? dutyModels()[engineModel]?.default;
  const summary = el('summary', 'duty-summary');
  summary.append(el('span', 'section-title', 'How it\'s used'), el('span', null, dutyLabel(engineModel, engineDuty)));
  section.append(summary);
  const m = dutyDoc.metrics;
  section.append(el('p', 'muted duty-metrics', m
    ? `Last ${m.windowDays} days: ${fmt.format(m.annualMiles)} mi/yr · ${m.mpg ?? '—'} MPG · ${m.idlePct ?? '—'}% idle. Set automatically from Samsara.`
    : 'Not enough Samsara data yet, so the normal OTR schedule is used.'));

  for (const model of models) {
    const def = dutyModels()[model];
    const auto = dutyDoc.current?.[model];
    const override = dutyDoc.override?.[model];
    const effective = override ?? auto ?? def.default;
    const row = el('label', 'duty-row');
    row.append(el('span', 'duty-model', def.label));
    const select = el('select');
    select.append(Object.assign(
      el('option', null, `Auto: ${dutyLabel(model, auto ?? def.default)}${auto ? '' : ' (default)'}`),
      { value: '' },
    ));
    for (const o of def.options) select.append(Object.assign(el('option', null, `Always ${o.label}`), { value: o.id }));
    select.value = override ?? '';
    select.addEventListener('change', async () => {
      const choice = select.value ? dutyLabel(model, select.value) : 'automatic';
      if (!confirm(`Set ${v.name} to "${choice}"? This changes when its services are due.`)) {
        select.value = override ?? '';
        return;
      }
      select.disabled = true;
      try {
        await setDoc(doc(db, 'dutyCycles', v.id), {
          vehicleId: v.id,
          override: { [model]: select.value || deleteField() },
        }, { merge: true });
      } catch (err) {
        showAppError(`Could not save: ${err.message}`);
      } finally {
        select.disabled = false;
      }
    });
    row.append(select);
    section.append(row);

    const st = dutyDoc.state?.[model];
    if (!override && st?.pending && st.pendingSince) {
      const on = new Date(new Date(st.pendingSince).getTime() + 14 * DAY_MS).toLocaleDateString();
      section.append(el('p', 'item-meta', `Switching to ${dutyLabel(model, st.pending)} on ${on} if it holds.`));
    }
    const rule = def.options.find((o) => o.id === effective)?.rule;
    if (rule) section.append(el('p', 'item-meta', `${dutyLabel(model, effective)}: ${rule}`));
  }
  return section;
}

function lastText(last) {
  if (!last) return 'No record yet';
  const what = last.source === 'baseline' ? 'Tracking started' : 'Last done';
  const when = last.date ? niceDate(last.date) : '(date not written)';
  const miles = last.miles != null ? `at ${fmt.format(last.miles)} mi` : '';
  return `${what} ${when} ${miles}`.trim() + (last.note ? ` · "${last.note}"` : '');
}

function dueText(r) {
  const parts = [];
  if (r.dueMiles != null) parts.push(`${fmt.format(r.dueMiles)} mi`);
  if (r.dueHours != null) parts.push(`${fmt.format(r.dueHours)} h`);
  if (r.dueDate) parts.push(niceDate(r.dueDate));
  if (!parts.length) return STATUS_LABEL[r.status];
  return r.status === 'overdue'
    ? `${limitingText(r)} (was due at ${parts.join(' or ')})`
    : `Due ${limitingText(r)} (at ${parts.join(' or ')})`;
}


// "VIN 1FUJ… [Copy VIN]": copies the VIN for parts orders, insurance, etc.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older browsers / no permission: copy through a hidden text box.
    const box = Object.assign(document.createElement('textarea'), { value: text });
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.append(box);
    box.select();
    document.execCommand('copy');
    box.remove();
  }
}

// A "Copy VIN" button that says "Copied ✓" for a moment.
function copyVinButton(vin, className = 'btn btn-ghost vin-copy') {
  const btn = el('button', className, t('copyVin'));
  btn.type = 'button';
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await copyText(vin);
    btn.textContent = t('copiedVin');
    setTimeout(() => { btn.textContent = t('copyVin'); }, 2000);
  });
  return btn;
}

function vinRow(vin) {
  const row = el('div', 'vin-row');
  row.append(el('span', 'vin-text', `VIN ${vin}`), copyVinButton(vin));
  return row;
}

// ---- Out of service ----------------------------------------------------------

async function saveStatus(v, fields) {
  try {
    await setDoc(doc(db, 'vehicleStatus', v.id), {
      vehicleId: v.id, vehicleName: v.name, ...fields, updatedAt: serverTimestamp(),
    }, { merge: true });
  } catch (err) {
    showAppError(`Could not save: ${err.message}`);
  }
}

// Shown at the top of an out-of-service truck, with the way back.
function shopBanner(v) {
  const box = el('div', 'shop-banner');
  box.append(
    el('div', 'shop-title', 'Out of service'),
    el('div', null, [v.shop.reason, v.shop.since && `since ${niceDate(v.shop.since)}`].filter(Boolean).join(' · ')),
    el('div', 'item-meta', 'Not counted as due, and stays listed even if Samsara stops hearing from it.'),
  );
  const btn = el('button', 'btn', 'Back in service');
  btn.type = 'button';
  btn.addEventListener('click', async () => {
    if (!confirm(`Put ${v.name} back in service? Its services will count as due again.`)) return;
    btn.disabled = true;
    await saveStatus(v, { outOfService: false, backOn: new Date().toLocaleDateString('en-CA') });
  });
  box.append(btn);
  return box;
}

// Kept at the bottom of the popup so it isn't tapped by mistake.
function shopButton(v) {
  const btn = el('button', 'btn btn-ghost btn-shop', 'Mark out of service');
  btn.type = 'button';
  btn.addEventListener('click', async () => {
    const reason = prompt(`Why is ${v.name} out of service? (for example: engine overhaul)`);
    if (reason == null) return;
    btn.disabled = true;
    await saveStatus(v, {
      outOfService: true,
      reason: reason.trim() || 'Out of service',
      since: new Date().toLocaleDateString('en-CA'),
    });
  });
  return btn;
}

function itemRow(v, r, showSchedule = false, { button = true } = {}) {
  const li = el('div', `item item-${r.status}`);
  const top = el('div', 'item-top');
  const name = el('div', 'item-name');
  if (STATUS_WORD[r.status]) name.append(el('span', `status status-${r.status}`, STATUS_WORD[r.status]));
  name.append(el('span', null, r.item.name));
  if (r.item.adjusted) name.append(el('span', 'badge', 'Adjusted'));
  top.append(name);
  li.append(top);
  if (showSchedule) li.append(el('div', 'item-meta', `${CATEGORY_LABEL[r.schedule.category] ?? ''} · ${r.schedule.name}`));
  li.append(el('div', `item-due when-${r.status}`, dueText(r)));
  li.append(el('div', 'item-meta', `${intervalText(r.item)} · ${lastText(r.last)}`));
  if (r.item.notes) li.append(el('div', 'item-meta', r.item.notes));
  if (r.item.tasks?.length) {
    const details = el('details', 'item-tasks');
    details.append(el('summary', null, `What's included (${r.item.tasks.length})`));
    const ul = el('ul');
    r.item.tasks.forEach((t) => ul.append(el('li', null, t)));
    details.append(ul);
    li.append(details);
  }
  if (button && r.status !== 'as-needed') {
    // Opens "Record work" with this item ticked, so every save goes through one form.
    const btn = el('button', 'btn btn-done', 'Record work');
    btn.type = 'button';
    btn.addEventListener('click', () => openWork(v.id, { keys: [r.key] }));
    li.append(btn);
  }
  return li;
}

function field(label, input) {
  const wrap = el('label', 'field');
  wrap.append(el('span', null, label), input);
  return wrap;
}

// ---- Shop view (main page) ----------------------------------------------------
// For mechanics: only the trucks that need work, most urgent first, each one
// a tap away from "Record work". English / Spanish.

// The DOT annual inspection is tracked in Inspections (compliance.js), not as
// work due, so it stays out of the mechanic's lists.
const DOT_ANNUAL = (r) => r.schedule?.id === 'dot-annual';
const DUE = (r) => (r.status === 'overdue' || r.status === 'soon') && !DOT_ANNUAL(r);
const num = (n) => fmt.format(Math.abs(n));

// "32,966 mi overdue" / "in 4,000 mi", whichever runs out first, in the current language.
function dueWhen(r) {
  const options = [];
  if (r.milesLeft != null) options.push({ ratio: r.milesLeft / (r.item.intervalMiles || r.item.firstDueMiles), n: r.milesLeft, u: 'Miles' });
  if (r.hoursLeft != null) options.push({ ratio: r.hoursLeft / r.item.intervalHours, n: r.hoursLeft, u: 'Hours' });
  if (r.daysLeft != null) options.push({ ratio: r.daysLeft / (r.item.intervalMonths * 30.4), n: r.daysLeft, u: 'Days' });
  const o = options.sort((x, y) => x.ratio - y.ratio)[0];
  if (!o) return '';
  return o.n < 0 ? t(`${o.u.toLowerCase()}Overdue`, num(o.n)) : t(`in${o.u}`, num(o.n));
}

function dueLine(r, { meter: showMeter = true } = {}) {
  const line = el('div', `due-line due-${r.status}`);
  const text = el('div', 'due-text');
  text.append(el('span', 'due-name', shownName(r.item.name)), el('span', 'due-when', dueWhen(r)));
  if (r.last?.source === 'baseline') text.append(el('span', 'due-note', `(${t('noRecord')})`));
  // How much of the interval is used up: a full bar means it's due now.
  const used = r.status === 'overdue' ? 1 : Math.min(1, Math.max(0, 1 - (Number.isFinite(r.urgency) ? r.urgency : 1)));
  const meter = el('div', 'meter');
  const fill = el('i');
  fill.style.width = `${Math.round(used * 100)}%`;
  meter.append(fill);
  if (showMeter) text.append(meter);
  line.append(statusDot(r.status), text);
  return line;
}

// The shop view has two sides, Trucks and Trailers; each phone remembers the last one.
const SIDE_KEY = 'aslog.shopSide';
let shopSide = (() => {
  try { return localStorage.getItem(SIDE_KEY) === 'trailers' ? 'trailers' : 'trucks'; } catch { return 'trucks'; }
})();
function setShopSide(side) {
  shopSide = side === 'trailers' ? 'trailers' : 'trucks';
  try { localStorage.setItem(SIDE_KEY, shopSide); } catch { /* not remembered */ }
  renderShop();
  window.scrollTo(0, 0);
}

// Shop list sections: "In yard · needs service" starts open, the rest start
// folded to a one-line heading with a count. Each phone remembers what's open.
const OPEN_KEY = 'aslog.openSections';
const openSections = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(OPEN_KEY));
    if (saved?.trucks && saved?.trailers) return { trucks: new Set(saved.trucks), trailers: new Set(saved.trailers) };
  } catch { /* first visit or blocked */ }
  return { trucks: new Set(['yardWork']), trailers: new Set(['yardWork']) };
})();
function toggleSection(side, group) {
  const open = openSections[side];
  if (open.has(group)) open.delete(group); else open.add(group);
  try { localStorage.setItem(OPEN_KEY, JSON.stringify({ trucks: [...openSections.trucks], trailers: [...openSections.trailers] })); } catch { /* not remembered */ }
  renderShop();
}

// Headings and cards for entries already sorted by section (`entry.group`).
// `forceOpen` shows every section (while searching).
function sectionList(side, entries, labels, cardFor, { forceOpen = false } = {}) {
  const groups = Map.groupBy(entries, (e) => e.group);
  return [...groups].flatMap(([group, list]) => {
    const open = forceOpen || openSections[side].has(group);
    const head = el('button', `shop-group group-${group} section-toggle${open ? ' open' : ''}`);
    head.type = 'button';
    head.setAttribute('aria-expanded', String(open));
    head.append(el('span', 'section-label', labels[group]), el('span', 'section-count', String(list.length)), el('span', 'section-chevron', open ? '▾' : '▸'));
    if (!forceOpen) head.addEventListener('click', () => toggleSection(side, group));
    return [head, ...(open ? list.map(cardFor) : [])];
  });
}

const trailerInYard = (c) => atShop({ lat: c.latitude, lon: c.longitude, speedMph: c.speedMph });

// The mechanic's trucks, in the shop's order:
//   1. in the yard and needs service   2. no GPS signal lately
//   3. in the yard, nothing needed     4. needs service, not in the yard
// "Needs service" is worked out in withMaintenance (same rule as admin).
// Admin's Today shows the same lists. With `all` (the mechanic's page), the
// rest follow, folded: 5. on the road, nothing due   6. out of service.
function shopTrucks({ all = false } = {}) {
  const flag = (x) => Number(Boolean(x));
  const needsService = ({ v }) => v.needsService;
  const groupOf = (entry) => {
    const { v } = entry;
    if (v.shop || compliance[v.id]?.status === 'out') return all ? 'out' : null;
    if (v.quiet != null && v.quiet >= QUIET_DAYS) return 'quiet';
    if (v.here) return needsService(entry) ? 'yardWork' : 'yardIdle';
    return needsService(entry) ? 'away' : all ? 'road' : null;
  };
  const ORDER = { yardWork: 0, quiet: 1, yardIdle: 2, away: 3, road: 4, out: 5 };
  return vehicles.filter((v) => compliance[v.id]?.status !== 'sold').map(withMaintenance)
    .map((v) => ({ v, due: v.rows.filter(DUE) }))
    .map((entry) => ({ ...entry, group: groupOf(entry) }))
    .filter((entry) => entry.group)
    .sort((a, b) => ORDER[a.group] - ORDER[b.group]
      || flag(b.v.faults?.stop) - flag(a.v.faults?.stop)
      || flag(b.due.some((r) => r.status === 'overdue') || b.v.todos.length) - flag(a.due.some((r) => r.status === 'overdue') || a.v.todos.length)
      || flag(b.due.length) - flag(a.due.length)
      || (a.due[0]?.urgency ?? 0) - (b.due[0]?.urgency ?? 0)
      || String(a.v.name).localeCompare(String(b.v.name), undefined, { numeric: true }));
}

function renderShop() {
  if (currentTab() !== 'shop') return;
  for (const b of document.querySelectorAll('#lang button')) b.classList.toggle('active', b.dataset.lang === getLang());
  const flag = (x) => Number(Boolean(x));
  const needsService = ({ v }) => v.needsService;
  const trucks = shopTrucks({ all: true });
  const needWork = trucks.filter((e) => e.group !== 'out' && needsService(e)).length;
  const inYard = trucks.filter((e) => e.group === 'yardWork' || e.group === 'yardIdle').length;

  const trailerRows = trailerList();
  const trailersNeedWork = trailerRows.filter((x) => x.worn.length || x.todos.length).length;
  const yardTrailers = trailerRows.filter((x) => x.group === 'yardWork' || x.group === 'yardIdle').length;
  for (const b of document.querySelectorAll('#shop-side button')) {
    const on = b.dataset.side === shopSide;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.querySelector('.side-name').textContent = t(b.dataset.side === 'trucks' ? 'sideTrucks' : 'sideTrailers');
    b.querySelector('.side-count').textContent = b.dataset.side === 'trucks' ? (vehicles.length ? needWork : '') : (trailers.length ? trailersNeedWork : '');
  }
  $('shop-trucks').hidden = shopSide !== 'trucks';
  $('shop-trailers').hidden = shopSide !== 'trailers';
  const updated = lastSyncIso ? t('updated', agoText(lastSyncIso)) : '';
  $('shop-count').textContent = updated;
  renderToday();
  if (shopSide === 'trailers') {
    $('shop-title').textContent = trailers.length ? t('trailersNeed', trailersNeedWork) : t('trailersTitle');
    $('shop-count').textContent = [yardTrailers ? t('inYardCount', yardTrailers) : null, updated].filter(Boolean).join(' · ');
    renderShopTrailers();
    return;
  }

  $('shop-title').textContent = vehicles.length ? (needWork ? t('shopCount', needWork) : t('shopEmpty')) : t('shopTitle');
  $('shop-count').textContent = [inYard ? t('inYardCount', inYard) : null, updated].filter(Boolean).join(' · ');
  // A search finds any truck, by number or the end of its VIN, opening every section.
  const search = $('shop-search');
  search.placeholder = t('searchTruck');
  const q = search.value.trim().toUpperCase().replace(/^T-?/, '');
  const found = q ? trucks.filter(({ v }) => String(v.name).toUpperCase().replace(/^T-?/, '').includes(q) || String(v.vin ?? '').toUpperCase().endsWith(q)) : trucks;
  const cardFor = (entry) => (entry.group === 'road' || entry.group === 'out' ? truckRow(entry) : shopCard(entry));
  $('shop-cards').replaceChildren(...(q && !found.length ? [el('p', 'parts-empty', t('noTruckFound'))] : sectionList('trucks', found, t('groups'), cardFor, { forceOpen: Boolean(q) })));
}

// One line per truck that needs nothing now (on the road, or out of
// service): miles, what's next, and where it is. Tap for its page.
function truckRow({ v, group }) {
  const row = el('button', 'today-row truck-row');
  row.type = 'button';
  // The soonest item coming up (nothing is due yet on these).
  const up = [...(v.rows ?? [])].filter((r) => Number.isFinite(r.urgency) && dueWhen(r)).sort((a, b) => a.urgency - b.urgency)[0];
  const next = up ? `${t('nextShort')}: ${shownName(up.item.name)} ${dueWhen(up)}` : null;
  const where = group === 'out' ? [t('outOfService'), v.shop?.reason].filter(Boolean).join(': ')
    : v.location?.address ? String(v.location.address).split(',').slice(0, 2).join(',') : null;
  row.append(
    el('span', 'today-unit', v.name),
    el('span', 'today-what', [v.odometerMiles != null ? `${fmt.format(v.odometerMiles)} mi` : null, next].filter(Boolean).join(' · ')),
    el('span', 'today-meta', where ?? ''),
  );
  row.addEventListener('click', () => openTruck(v.id));
  return row;
}

// "Done today" at the bottom of the shop list: the work recorded today, newest
// first, so mechanics see it counted and nobody records the same job twice.
// Work logged today, newest first (the mechanic's "Done today", and admin's).
function doneToday() {
  const today = new Date().toLocaleDateString('en-CA');
  const isToday = (e) => (e.loggedAtMs ? new Date(e.loggedAtMs).toLocaleDateString('en-CA') === today : e.source === 'app' && e.date === today);
  return serviceLog.filter((e) => e.type !== 'duty' && isToday(e))
    .sort((a, b) => (b.loggedAtMs || Infinity) - (a.loggedAtMs || Infinity));
}

function renderToday() {
  const box = $('shop-today');
  const done = doneToday();
  box.hidden = !done.length;
  if (!done.length) { box.replaceChildren(); return; }
  box.replaceChildren(el('h3', 'shop-group today-title', t('doneToday', done.length)), ...done.map(doneRow));
}

function doneRow(e) {
    const row = el('button', 'today-row');
    row.type = 'button';
    const time = e.loggedAtMs ? new Date(e.loggedAtMs).toLocaleTimeString(getLang() === 'es' ? 'es-MX' : 'en-US', { hour: 'numeric', minute: '2-digit' }) : '…';
    const what = el('span', 'today-what', e.type === 'repair' ? `${t('repair')}: ${e.itemName ?? ''}` : e.itemName ?? '');
    row.append(el('span', 'today-unit', e.vehicleName ?? ''), what, el('span', 'today-meta', [time, e.loggedBy].filter(Boolean).join(' · ')));
    row.addEventListener('click', () => {
      if (e.assetType === 'trailer') openTrailer(e.vehicleId);
      else if (vehicles.some((v) => v.id === e.vehicleId)) openTruck(e.vehicleId);
    });
    return row;
}

// Trailers side: every trailer, in the yard first, then on the road, then the
// ones Samsara hasn't heard from. Trailers have nothing "due", so each card
// shows where it is, its GPS miles and the last work recorded.
function renderShopTrailers() {
  const search = $('shop-tr-search');
  search.placeholder = t('searchTrailer');
  const q = search.value.trim().toLowerCase();
  // Same order as the trucks. Trailers on the road with nothing needed are
  // left out, but a search finds every trailer.
  const ORDER = { yardWork: 0, quiet: 1, yardIdle: 2, away: 3, road: 4 };
  const list = trailerList()
    .filter((x) => (q ? String(x.c.name).toLowerCase().includes(q) : x.group !== 'road'))
    .sort((a, b) => ORDER[a.group] - ORDER[b.group]
      || Number(b.todos.length > 0) - Number(a.todos.length > 0)
      || (b.worn[0] ? b.status[b.worn[0]].miles : 0) - (a.worn[0] ? a.status[a.worn[0]].miles : 0)
      || String(a.c.name).localeCompare(String(b.c.name), undefined, { numeric: true }));
  const cards = sectionList('trailers', list, t('trailerGroups'), trailerCard, { forceOpen: Boolean(q) });
  if (!cards.length) cards.push(el('p', 'muted', q ? t('noTrailerMatch') : t('shopEmpty')));
  $('shop-tr-cards').replaceChildren(...cards);
}

// Every trailer with its tires and its section. Needs work = a tire over the
// miles limit, or a repair set for its next visit. Trailers with no tracker
// can't be seen in the yard: one with a to-do shows until it's done.
function trailerList() {
  return trailers.filter(inService).map((c) => {
    const status = tireStatus(trailerEntries(c.id), trailerMilesById[c.id]);
    const worn = tiresOverLimit(status, tireLimit());
    const todos = openTodos(c.id);
    const needs = worn.length || todos.length;
    const here = trailerInYard(c);
    const group = isQuiet(c) && !(c.local && todos.length) ? 'quiet' : here ? (needs ? 'yardWork' : 'yardIdle') : needs ? 'away' : 'road';
    return { c, status, worn, todos, here, group };
  });
}

// A compact row: the section heading already says where it is.
function trailerCard({ c, status, worn, todos = [], group, paper }) {
  const card = el('button', `trailer-row${worn.length || todos.length ? ' needs-work' : ''}`);
  card.type = 'button';
  const m = trailerMilesById[c.id];
  const last = trailerEntries(c.id).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.loggedAtMs ?? 0) - (a.loggedAtMs ?? 0))[0];
  const info = el('span', 'trailer-info');
  info.append(el('span', 'trailer-miles', m ? `${fmt.format(Math.round(m.miles))} mi` : ''));
  todos.slice(0, 2).forEach((x) => info.append(el('span', 'todo-line', t('todoLine', x.text))));
  if (todos.length > 2) info.append(el('span', 'due-more', t('todoMore', todos.length - 2)));
  if (worn.length) info.append(el('span', 'trailer-worn', t('tiresWorn', worn.length, worn[0], fmt.format(status[worn[0]].miles))));
  if (paper) info.append(...paperLines(paper));
  info.append(el('span', 'trailer-last', last ? t('lastWork', last.itemName, dateText(last.date)) : t('noHistory')));
  if ((group === 'away' || group === 'road') && c.location) info.append(el('span', 'trailer-where', c.location));
  if (group === 'quiet') info.append(el('span', 'trailer-where', t('noSignal', quietDays(c.lastReportedAt) ?? 7)));
  card.append(el('span', 'trailer-name', c.name), info, el('span', 'trailer-go', '›'));
  card.setAttribute('aria-label', `${t('trailer')} ${c.name}`);
  card.addEventListener('click', () => openTrailer(c.id));
  return card;
}

// One truck in the shop view: its number, flags, the code that matters, what's due.
// Admin's Overview shows the same card without Record work (that's the mechanics').
function shopCard({ v, due, paper }, { record: withRecord = true } = {}) {
  // A div, not a button, so it can hold the small Record work button.
  const card = el('div', `shop-card${due.some((r) => r.status === 'overdue') || v.faults?.stop || v.todos.length ? ' has-overdue' : ''}`);
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.addEventListener('keydown', (e) => {
    if (e.target === card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openTruck(v.id); }
  });
  const head = el('div', 'shop-card-head');
  head.append(el('span', 'shop-truck', v.name));
  if (withRecord === true) {
    const record = el('button', 'shop-record', t('logWork'));
    record.type = 'button';
    record.addEventListener('click', (e) => { e.stopPropagation(); openWork(v.id); });
    head.classList.add('with-record');
    head.append(record);
  }
  head.append(el('span', 'shop-miles', v.odometerMiles == null ? '' : `${fmt.format(v.odometerMiles)} mi`));
  card.append(head);
  // One level of loudness: red only for a STOP lamp or something overdue.
  const badges = signalBadges(v, { lampsOnly: true });
  if (badges.length) {
    const row = el('div', 'shop-signals');
    row.append(...badges);
    card.append(row);
  }
  if (v.shop) {
    const label = [t('outOfService'), v.shop.reason].filter(Boolean).join(' · ');
    if (label) card.append(el('div', 'shop-oos', label));
  }
  // The codes that matter (a STOP lamp's code first), then what's due.
  // Kept short: one fault code and two due items (a bar on the first only), then "+N more".
  const codes = v.faults?.major ?? [];
  codes.slice(0, 1).forEach((c) => card.append(el('div', `fault-line${v.faults?.stop ? '' : ' fault-soft'}`, codeText(c))));
  // Repairs set for this visit, first.
  v.todos.slice(0, 2).forEach((x) => card.append(el('div', 'todo-line', t('todoLine', x.text))));
  if (v.todos.length > 2) card.append(el('div', 'due-more', t('todoMore', v.todos.length - 2)));
  due.slice(0, 2).forEach((r, i) => card.append(dueLine(r, { meter: i === 0 })));
  if (v.wornTires.length) {
    const top = v.wornTires[0];
    card.append(el('div', 'tire-worn-line', t('truckTiresWorn', v.wornTires.length, truckPositionName(top, getLang()), fmt.format(v.tires[top].miles))));
  }
  if (paper) card.append(...paperLines(paper));
  if (!due.length && !codes.length && !v.shop && !v.wornTires.length && !v.todos.length) card.append(el('div', 'due-none', t('nothingDue')));
  const hidden = Math.max(0, codes.length - 1) + Math.max(0, due.length - 2);
  if (hidden) card.append(el('div', 'due-more', t('more', hidden)));
  card.addEventListener('click', () => openTruck(v.id));
  return card;
}

// The truck's page, the same for the shop and admin: what's wrong, what's due,
// the Record work button, tires, recent work. Admin also gets a folded
// "More details" with every service, how it's used, out of service and the VIN.
function renderTruck(v) {
  if (!v) { $('truck').close(); return; }
  const admin = currentTab() !== 'shop';
  $('t-title').textContent = v.name;
  $('t-sub').textContent = [
    [v.year, titleCase(v.make || ''), titleCase(v.model || '')].filter(Boolean).join(' '),
    v.odometerMiles != null && `${fmt.format(v.odometerMiles)} mi`,
  ].filter(Boolean).join(' · ');
  $('t-close').textContent = t('close');
  const body = $('t-body');
  body.replaceChildren();

  // Where it is and its flags.
  const badges = signalBadges(v);
  if (badges.length) {
    const row = el('div', 'shop-signals');
    row.append(...badges);
    body.append(row);
  }
  if (v.shop) {
    body.append(admin ? shopBanner(v) : el('div', 'shop-oos', [t('outOfService'), v.shop.reason].filter(Boolean).join(' · ')));
  }
  if (!v.here && v.location?.address) body.append(el('p', 'muted truck-where', `📍 ${v.location.address}`));

  // 1. What's wrong.
  const codes = v.faults?.major ?? [];
  if (codes.length) {
    body.append(el('h3', 'section-title', t('activeFaults')));
    codes.forEach((c) => body.append(el('div', `fault-line${v.faults?.stop ? '' : ' fault-soft'}`, codeText(c))));
    const minor = v.faults?.minor?.length ?? 0;
    if (minor) body.append(el('div', 'due-more', t('minorCodes', minor)));
  }
  // Repairs to do on its next visit: add one, mark one done or remove it.
  body.append(todoSection(v));
  // 2. What's due.
  body.append(el('h3', 'section-title', t('dueHere')));
  const due = v.rows.filter(DUE);
  if (due.length) due.forEach((r) => body.append(dueLine(r)));
  else body.append(el('div', 'due-none', v.rows.length ? t('nothingDue') : t('noSchedule')));
  if (v.local) body.append(el('p', 'item-meta', t('localTruck')));
  if (admin) body.append(complianceBox(v.id, admin));
  // 3. The one button.
  // Recording work is the mechanics' job: admin's page has no button for it.
  if (!admin) {
    const logBtn = el('button', 'btn btn-log', t('logWork'));
    logBtn.type = 'button';
    logBtn.addEventListener('click', () => openWork(v.id));
    body.append(logBtn);
  }
  // 4. Tires and batteries.
  body.append(truckTiresSection(v), batterySection(v));
  // 5. Recent work.
  body.append(el('h3', 'section-title', t('recentWork')));
  const visits = [...(visitsByTruck.get(v.id) ?? [])].filter((e) => e.type !== 'duty')
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.miles ?? 0) - (a.miles ?? 0)).slice(0, 5);
  if (!visits.length) body.append(el('p', 'muted', t('noHistory')));
  for (const e of visits) {
    const item = el('div', 'item');
    const name = el('div', 'item-name');
    if (e.type === 'repair') name.append(el('span', 'badge badge-repair', t('repair')), ' ');
    name.append(el('span', null, e.itemName ?? ''));
    item.append(name, el('div', 'item-meta', [e.date ? dateText(e.date) : null, e.miles != null && `${fmt.format(Math.round(e.miles))} mi`].filter(Boolean).join(' · ')));
    body.append(item);
  }
  if (!admin) return;

  // Admin: everything else, folded.
  const more = el('details', 'truck-more');
  more.append(el('summary', 'section-title', t('moreDetails')));
  if (v.rows.length) {
    const all = el('details', 'all-services');
    all.append(el('summary', 'section-title', `All services (${v.rows.length})`));
    for (const scheduleId of v.scheduleIds) {
      const schedule = schedules.get(scheduleId);
      const items = v.rows.filter((r) => r.schedule.id === scheduleId);
      if (!schedule || !items.length) continue;
      const section = el('section', 'sched');
      const head = el('div', 'sched-head');
      const duty = items[0]?.duty;
      const h3 = el('h3');
      h3.append(categoryTag(schedule), el('span', null, duty ? `${schedule.name} · ${dutyLabel(schedule.dutyModel, duty)}` : schedule.name));
      head.append(h3);
      const link = el('a', 'muted', 'Manual');
      Object.assign(link, { href: schedule.sourceUrl, target: '_blank', rel: 'noopener' });
      head.append(link);
      section.append(head);
      items.forEach((r) => section.append(itemRow(v, r, false, { button: false })));
      all.append(section);
    }
    more.append(all);
  } else if (v.scheduleIds?.length) {
    more.append(el('p', 'muted', 'Loading… If this stays empty, the next sync will set it up.'));
  } else {
    more.append(el('p', 'muted', v.local
      ? 'No maintenance schedule yet. Add its year, make and model to apply one.'
      : 'No maintenance schedule matches this truck.'));
  }
  const models = truckDutyModels(v);
  if (models.length) more.append(dutySection(v, models));
  if (!v.shop) more.append(shopButton(v));
  if (v.vin) more.append(vinRow(v.vin));
  body.append(more);
}

// ---- Record work ----------------------------------------------------------------
// One form for everything done on a truck in one visit: what's due on it, shop
// jobs (PM, oil change, ...), any single service, and repairs. A save writes
// the visit to the service log, which is what every due date is worked out from.

const LOGGED_BY_KEY = 'aslog.loggedBy';
function rememberedName() {
  try { return localStorage.getItem(LOGGED_BY_KEY) ?? ''; } catch { return ''; }
}
function rememberName(name) {
  try { localStorage.setItem(LOGGED_BY_KEY, name); } catch { /* private mode: not remembered */ }
}

// "schedule__item" -> the item's name, from the schedules. Items the fleet
// setup switches off (e.g. the no-frame-filter fuel filter) give null.
function itemNameFor(key) {
  const [scheduleId, itemId] = key.split('__');
  const item = schedules.get(scheduleId)?.items.find((i) => i.id === itemId);
  if (!item) return null;
  const s = settings();
  if (item.onlyWhen && !Object.entries(item.onlyWhen).every(([k, val]) => s[k] === val)) return null;
  return item.name;
}

// An item's name on screen: Spanish in the shop view when it's in Spanish.
// (itemNameFor and r.item.name stay English for the records.)
const shownName = (name) => itemName(name, activeLang());

// Job label (and hint) in the current language.
const jobLabel = (j) => t('jobs')[j.id]?.[0] ?? j.label;
const jobHint = (j) => t('jobs')[j.id]?.[1] ?? j.hint;
// Log text stays in English so the records read the same for everyone.
const jobText = (j) => (j.hint ? `${j.label} (${j.hint})` : j.label);

// The truck being logged, with its maintenance rows.
const workTruck = () => {
  const v = work?.vehicleId && vehicles.find((x) => x.id === work.vehicleId);
  return v ? withMaintenance(v) : null;
};

// Items the form will mark done: what the ticked jobs cover plus any ticked
// one by one, limited to items that apply to this truck, minus anything unticked.
function workKeys(v, { includeUnticked = false } = {}) {
  const applies = new Set(v.rows.map((r) => r.key));
  const fromJobs = JOBS.filter((j) => work.jobs.has(j.id)).flatMap((j) => itemKeysFor(v, j.tags, schedules));
  return [...new Set([...fromJobs, ...work.extra])]
    .filter((k) => applies.has(k) && (includeUnticked || !work.unticked.has(k)));
}

// Log line text: the job names when every item a job covers is saved, then
// any other items by name. A ticked job with no matching item (an air filter
// on a Cascadia) is still named, so the history shows the work.
function workSummary(v, keys) {
  const left = new Set(keys);
  const applies = new Set(v.rows.map((r) => r.key));
  const parts = [];
  for (const j of JOBS.filter((x) => work.jobs.has(x.id))) {
    const covers = itemKeysFor(v, j.tags, schedules).filter((k) => applies.has(k));
    if (covers.every((k) => left.has(k))) {
      parts.push(jobText(j));
      covers.forEach((k) => left.delete(k));
    }
  }
  for (const k of left) parts.push(itemNameFor(k) ?? k);
  return parts.join(', ');
}

// What's next after a save, worked out as if the new visit were already in
// the log: the soonest of the items just done, or, for tires only, when the
// new tires reach their limit. Shown in the "Saved" bar.
function nextAfterSave(v, keys, miles, date, tires = []) {
  if (keys.length) {
    const visits = [...(visitsByTruck.get(v.id) ?? []), { date, miles, services: keys }];
    const last = lastDoneFrom(visits, records[v.id]?.items);
    const rows = truckMaintenance({ ...v, odometerMiles: Math.max(v.odometerMiles ?? 0, miles) }, schedules, last, new Date(), settings(), dutyModels(), dutyDocs[v.id])
      .filter((r) => keys.includes(r.key) && (r.dueMiles != null || r.dueDate));
    const soonest = rows.sort((a, b) => (a.urgency ?? Infinity) - (b.urgency ?? Infinity))[0];
    if (soonest) {
      const when = [soonest.dueMiles != null && `${fmt.format(soonest.dueMiles)} mi`, soonest.dueDate && dateText(soonest.dueDate)].filter(Boolean).join(t('or'));
      return t('nextDue', shownName(soonest.item.name), when);
    }
  }
  if (tires.length) {
    const limits = truckTireLimits();
    const first = Math.min(...tires.map((p) => limitFor(p, limits)));
    return t('nextTires', fmt.format(miles + first));
  }
  return '';
}

function openWork(vehicleId, { keys = [] } = {}) {
  work = {
    vehicleId, jobs: new Set(), extra: new Set(keys), unticked: new Set(), days: null,
    tires: new Set(), brands: {}, batteryCount: null, parts: new Set(keys.length ? ['service'] : []),
  };
  buildWork();
  showDialog($('work'));
}

// Samsara's daily readings for the truck being logged (saved by the sync),
// loaded when the form opens. Local trucks have none.
async function loadDays(vehicleId) {
  try {
    const snap = await getDoc(doc(db, 'odometerDaily', vehicleId));
    return snap.data()?.days ?? {};
  } catch {
    return {}; // no check rather than a broken form
  }
}

function checkRow(text, checked, onChange, hint, extraClass = '') {
  const label = el('label', `check-row ${extraClass}`.trim());
  const box = Object.assign(el('input'), { type: 'checkbox', checked });
  box.addEventListener('change', () => onChange(box.checked));
  label.append(box, el('span', 'check-text', text));
  if (hint) label.append(el('span', 'check-hint', hint));
  return label;
}

function buildWork() {
  if (work?.kind === 'trailer') { buildTrailerWork(); return; }
  const v = workTruck();
  $('w-close').textContent = t('close');
  $('w-title').textContent = v ? v.name : t('logWork');
  $('w-sub').textContent = v
    ? [t('logWork'), v.odometerMiles != null && `${fmt.format(v.odometerMiles)} mi`].filter(Boolean).join(' · ')
    : t('pickTruck');
  const body = $('w-body');
  body.replaceChildren();

  // From "another truck" or the Log tab there's no truck yet.
  if (!work.vehicleId || !v) {
    const select = el('select', 'truck-pick');
    select.append(Object.assign(el('option', null, t('chooseTruck')), { value: '' }));
    [...vehicles].sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }))
      .forEach((x) => select.append(Object.assign(el('option', null, x.name), { value: x.id })));
    select.addEventListener('change', () => { if (select.value) { work.vehicleId = select.value; work.days = null; buildWork(); } });
    body.append(field(t('truck'), select));
    return;
  }

  const shopMode = currentTab() === 'shop';
  const form = el('form', 'work-form');
  const today = new Date().toLocaleDateString('en-CA');
  const save = Object.assign(el('button', 'btn btn-save', t('save')), { type: 'submit' });

  // "What did you do?": Service, Tires, Repair. Only the picked parts show,
  // so an oil change never scrolls past the tire drawing.
  const on = (part) => work.parts.has(part);
  const parts = el('div', 'work-parts');
  const serviceBox = el('div', 'work-service');
  const tireBox = el('div', 'work-tires');
  const repairBox = el('div', 'repair-box');
  const batteryBox = el('div', 'work-batteries');
  const PARTS = [['service', 'partService', 'partServiceHint'], ['tires', 'partTires', 'partTiresHint'],
    ['batteries', 'partBatteries', 'partBatteriesHint'], ['repair', 'partRepair', 'partRepairHint']];
  function drawParts() {
    parts.replaceChildren(el('div', 'section-title', t('whatDone')), ...PARTS.map(([id, label, hint]) => {
      const b = el('button', `part-tile${on(id) ? ' on' : ''}`);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(on(id)));
      b.append(el('span', 'part-label', t(label)), el('span', 'part-hint', t(hint)));
      b.addEventListener('click', () => {
        if (on(id)) work.parts.delete(id); else work.parts.add(id);
        drawParts();
        showParts();
        refresh();
        if (id === 'repair' && on(id)) repairText.focus();
      });
      return b;
    }));
  }
  function showParts() {
    serviceBox.hidden = !on('service');
    tireBox.hidden = !on('tires');
    batteryBox.hidden = !on('batteries');
    repairBox.hidden = !on('repair');
  }


  // Service: what's due (tap each one done), shop jobs, and any other item.
  function refresh() {
    const keys = workKeys(v);
    const applies = new Set(v.rows.map((r) => r.key));
    const due = v.rows.filter(DUE);
    serviceBox.replaceChildren();
    if (due.length) {
      serviceBox.append(el('div', 'section-title', t('dueHere')), el('p', 'muted', t('dueHint')));
      for (const r of due) {
        serviceBox.append(checkRow(shownName(r.item.name), keys.includes(r.key), (checked) => {
          if (checked) { work.extra.add(r.key); work.unticked.delete(r.key); } else { work.extra.delete(r.key); work.unticked.add(r.key); }
          refresh();
        }, [dueWhen(r), r.last?.source === 'baseline' && `(${t('noRecord')})`].filter(Boolean).join(' '), `due-${r.status}`));
      }
    }
    serviceBox.append(el('div', 'section-title', t('jobsTitle')));
    for (const j of JOBS) {
      // A ticked job says exactly what it marks done on this truck.
      const covers = itemKeysFor(v, j.tags, schedules).filter((k) => applies.has(k));
      const hint = work.jobs.has(j.id)
        ? (covers.length ? t('jobMarks', covers.map((k) => shownName(itemNameFor(k) ?? k)).join(', ')) : t('nothingOnSchedule'))
        : jobHint(j);
      serviceBox.append(checkRow(jobLabel(j), work.jobs.has(j.id), (checked) => {
        if (checked) work.jobs.add(j.id); else work.jobs.delete(j.id);
        refresh();
      }, hint));
    }
    // Other items added one by one (not due, not part of a job).
    const dueKeys = new Set(due.map((r) => r.key));
    for (const k of [...work.extra].filter((x) => !dueKeys.has(x))) {
      serviceBox.append(checkRow(shownName(itemNameFor(k) ?? k), true, () => { work.extra.delete(k); refresh(); }));
    }
    const shown = new Set([...dueKeys, ...workKeys(v, { includeUnticked: true })]);
    const others = v.rows.filter((r) => !shown.has(r.key) && !DOT_ANNUAL(r));
    if (others.length) {
      const add = el('select', 'add-item');
      add.append(Object.assign(el('option', null, t('addService')), { value: '' }));
      others.forEach((r) => add.append(Object.assign(el('option', null, shownName(r.item.name)), { value: r.key })));
      add.addEventListener('change', () => { if (add.value) { work.extra.add(add.value); work.unticked.delete(add.value); refresh(); } });
      serviceBox.append(add);
    }
    const n = (on('service') ? keys.length : 0) + (on('repair') ? 1 : 0) + (on('tires') ? work.tires.size : 0) + (on('batteries') ? 1 : 0);
    save.textContent = n ? t('saveCount', n, v.name) : t('save');
  }

  // Tires: tap each position that was replaced (flats are replaced too).
  function drawTires() {
    tireBox.replaceChildren(
      el('div', 'section-title', t('tiresSection')),
      el('p', 'muted', t('tapTruckTires')),
      truckTireDiagram(v, {
        selected: work.tires,
        onToggle: (pos) => { if (work.tires.has(pos)) work.tires.delete(pos); else work.tires.add(pos); drawTires(); refresh(); },
      }),
      brandFields(TRUCK_TIRE_POSITIONS.filter((p) => work.tires.has(p)), truckPositionName, work.brands),
    );
  }

  // Batteries: replaced, and how many (optional; tap again to clear).
  function drawBatteries() {
    const chips = el('div', 'battery-count');
    for (const n of [1, 2, 3, 4]) {
      const b = Object.assign(el('button', `count-chip${work.batteryCount === n ? ' on' : ''}`, String(n)), { type: 'button' });
      b.setAttribute('aria-pressed', String(work.batteryCount === n));
      b.addEventListener('click', () => { work.batteryCount = work.batteryCount === n ? null : n; drawBatteries(); });
      chips.append(b);
    }
    batteryBox.replaceChildren(el('div', 'section-title', t('batteriesTitle')), el('p', 'muted', t('howManyBatteries')), chips);
  }

  // Repair: what was done, and which fault codes it fixed.
  const repairText = Object.assign(el('textarea'), { rows: 2, placeholder: t('repairPlaceholder') });
  // The repairs set for this visit: ticking one turns on Repair and writes
  // it in; saving closes it, tied to this work.
  work.todosDone ??= new Set();
  const todoBox = el('div', 'work-todos');
  if (v.todos.length) {
    todoBox.append(el('div', 'section-title', t('todoTitle')), el('p', 'muted', t('todoInWork')));
    for (const x of v.todos) {
      todoBox.append(checkRow(x.text, work.todosDone.has(x.id), (checked) => {
        const lines = repairText.value.split('\n').map((s) => s.trim()).filter(Boolean);
        if (checked) {
          work.todosDone.add(x.id);
          if (!lines.includes(x.text)) repairText.value = [...lines, x.text].join('\n');
          if (!work.parts.has('repair')) { work.parts.add('repair'); drawParts(); showParts(); }
        } else {
          work.todosDone.delete(x.id);
          repairText.value = lines.filter((s) => s !== x.text).join('\n');
        }
      }, null, 'due-overdue'));
    }
  }
  repairBox.append(field(t('repair'), repairText));
  const fixedCodes = new Set();
  if (v.faults?.major.length) {
    const box = el('div', 'fixed-codes');
    box.append(el('div', 'section-title', t('fixedCodes')));
    v.faults.major.forEach((c) => box.append(checkRow(codeText(c), false, (checked) => {
      if (checked) fixedCodes.add(codeId(c)); else fixedCodes.delete(codeId(c));
    })));
    repairBox.append(box);
  }

  // 4. Miles and date: from Samsara, shown as text with a "Change" link, so
  // the usual same-day log needs no typing.
  const miles = Object.assign(el('input'), { type: 'number', min: 0, required: true, inputMode: 'numeric', value: v.odometerMiles ?? '' });
  const date = Object.assign(el('input'), { type: 'date', required: true, max: today, value: today });
  const hours = Object.assign(el('input'), { type: 'number', min: 0, inputMode: 'numeric', value: v.engineHours ?? '' });
  const note = Object.assign(el('input'), { type: 'text', placeholder: t('notePlaceholder') });
  const who = loggedByField();

  const fixed = (label, input, textFor) => {
    const wrap = el('div', 'field fixed-field');
    const shown = el('div', 'fixed-value');
    const value = el('span', 'fixed-text');
    const changeBtn = Object.assign(el('button', 'link-btn', t('change')), { type: 'button' });
    shown.append(value, changeBtn);
    input.hidden = true;
    changeBtn.addEventListener('click', () => { input.hidden = false; shown.hidden = true; input.focus(); });
    wrap.append(el('span', null, label), shown, input);
    const update = () => { value.textContent = textFor(); };
    update();
    return { wrap, update, edit: () => changeBtn.click() };
  };
  let milesSource = v.local ? 'typed' : 'samsara';
  let milesNote = v.local ? '' : t('fromSamsara');
  const milesField = fixed(t('miles'), miles, () => `${miles.value ? fmt.format(Number(miles.value)) : '—'} mi${milesNote ? ` · ${milesNote}` : ''}`);
  const dateField = fixed(t('date'), date, () => (date.value === today ? t('today') : dateText(date.value)));
  const milesHint = el('span', 'samsara-hint');
  milesField.wrap.append(milesHint);
  if (v.local || v.odometerMiles == null) milesField.edit();
  miles.addEventListener('input', () => { milesSource = 'typed'; });
  hours.addEventListener('input', () => { milesSource = 'typed'; });

  // A past date fills in Samsara's reading for that day.
  function applyDate() {
    dateField.update();
    if (v.local || !work.days) return;
    if (date.value === today) {
      miles.value = v.odometerMiles ?? '';
      hours.value = v.engineHours ?? '';
      milesSource = 'samsara';
      milesNote = t('fromSamsara');
    } else {
      const near = readingsNear(work.days, date.value);
      if (near?.reading) {
        miles.value = near.reading.miles;
        hours.value = near.reading.hours ?? '';
        milesSource = 'samsara';
        milesNote = t('fromSamsaraFor', dateText(date.value));
      } else {
        milesNote = '';
        milesField.edit();
        milesHint.textContent = t('noSamsaraFor', dateText(date.value));
        milesField.update();
        return;
      }
    }
    milesHint.textContent = '';
    milesField.update();
  }
  date.addEventListener('change', applyDate);
  if (!v.local && !work.days) {
    const forTruck = v.id;
    loadDays(forTruck).then((d) => {
      if (work?.vehicleId !== forTruck) return;
      work.days = d;
      applyDate();
    });
  }

  const details = el('div', 'work-details');
  details.append(milesField.wrap, dateField.wrap);
  // Engine hours are wrong on several trucks in Samsara; mechanics don't need them.
  if (!shopMode) details.append(field(t('hours'), hours));
  const wide = (f) => { f.classList.add('wide'); return f; };
  details.append(wide(field(t('note'), note)), who.wrap);

  const error = el('p', 'form-error');
  error.hidden = true;
  const cancel = Object.assign(el('button', 'btn btn-ghost btn-cancel', t('cancel')), { type: 'button' });
  cancel.addEventListener('click', () => $('work').close());
  const faultBox = faultsBox(v, { showMinor: false });
  // Save stays at the bottom of the screen while scrolling.
  const actions = el('div', 'work-actions');
  actions.append(error, save, cancel);
  form.append(...(faultBox ? [faultBox] : []), todoBox, parts, serviceBox, tireBox, batteryBox, repairBox, details, actions);
  body.append(form);
  drawParts();
  showParts();
  drawTires();
  drawBatteries();
  refresh();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fail = (msg) => { error.textContent = msg; error.hidden = false; error.scrollIntoView({ block: 'nearest' }); };
    // Only the picked parts are saved (a part tapped off keeps its ticks hidden, not saved).
    const service = on('service');
    const keys = service ? workKeys(v) : [];
    const jobsDone = service ? work.jobs.size : 0;
    const doRepair = on('repair');
    const doBatteries = on('batteries');
    const tires = on('tires') ? TRUCK_TIRE_POSITIONS.filter((p) => work.tires.has(p)) : [];
    const m = Number(miles.value);
    const repair = repairText.value.trim();
    // Catch typos before they're saved.
    if (!keys.length && !jobsDone && !doRepair && !tires.length && !doBatteries) return fail(t('errTick'));
    if (doRepair && !repair) return fail(t('errRepair'));
    if (missingBrands(tires, work.brands).length) {
      tireBox.querySelector(`input[data-pos="${missingBrands(tires, work.brands)[0]}"]`)?.focus();
      return fail(t('errBrand'));
    }
    if (date.value > today) return fail(t('errFuture'));
    if (!v.local && v.odometerMiles != null && m > v.odometerMiles + 500) return fail(t('errTooHigh', fmt.format(v.odometerMiles)));
    // Back-dated work: compare with what Samsara recorded around that day.
    const off = !v.local && milesSource === 'typed' && milesMismatch(work.days, date.value, m);
    if (off && !confirm(t('confirmSamsara', v.name, off.lo === off.hi ? fmt.format(off.lo) : `${fmt.format(off.lo)}–${fmt.format(off.hi)}`,
      dateText(date.value), fmt.format(m)))) return;
    const older = v.rows.filter((r) => keys.includes(r.key) && r.last?.source === 'done' && m < r.last.miles);
    if (older.length && !confirm(t('confirmOlder', older.map((r) => shownName(r.item.name)).join(', '), fmt.format(older[0].last.miles)))) return;

    save.disabled = true;
    save.textContent = t('saving');
    const loggedBy = who.value();
    if (loggedBy) rememberName(loggedBy);
    const common = {
      vehicleId: v.id,
      vehicleName: v.name,
      date: date.value,
      miles: m,
      hours: shopMode && milesSource === 'typed' ? null : (hours.value === '' ? null : Number(hours.value)),
      note: note.value.trim(),
      loggedBy: loggedBy || null,
      milesSource,
      source: 'app',
      loggedAt: serverTimestamp(),
    };
    // All or nothing: the service line, the repair line, and a local truck's miles.
    const batch = writeBatch(db);
    const refs = [];
    if (keys.length || jobsDone) {
      const ref = doc(collection(db, 'serviceLog'));
      batch.set(ref, { ...common, services: keys, itemName: workSummary(v, keys) });
      refs.push(ref);
    }
    if (doRepair) {
      const ref = doc(collection(db, 'serviceLog'));
      batch.set(ref, {
        ...common, type: 'repair', services: [], itemName: repair, faultsFixed: [...fixedCodes],
      });
      refs.push(ref);
    }
    // The repairs set for this visit that were ticked: closed, tied to this work.
    const todosClosed = v.todos.filter((x) => work.todosDone?.has(x.id));
    for (const x of todosClosed) {
      batch.set(doc(db, 'repairTodos', x.id), { status: 'done', doneAt: serverTimestamp(), doneBy: loggedBy || null, logId: refs.at(-1)?.id ?? null }, { merge: true });
    }
    if (tires.length) {
      const order = tires;
      const ref = doc(collection(db, 'serviceLog'));
      // Log text stays in English, like the other records.
      batch.set(ref, {
        ...common, type: 'tires', services: [], tires: order,
        tireBrands: savedTireBrands(order, work.brands),
        itemName: `Tires replaced: ${withBrands(order, truckPositionName, savedTireBrands(order, work.brands))}`,
      });
      refs.push(ref);
    }
    if (doBatteries) {
      const ref = doc(collection(db, 'serviceLog'));
      const n = work.batteryCount ?? null;
      batch.set(ref, {
        ...common, type: 'batteries', services: [], batteries: n,
        itemName: n ? `Batteries replaced (${n})` : 'Batteries replaced',
      });
      refs.push(ref);
    }
    // Local trucks aren't in Samsara: a logged visit is how their miles move.
    const oldMiles = v.local ? { odometerMiles: v.odometerMiles ?? null, odometerTime: v.odometerTime ?? null } : null;
    if (v.local && m > (v.odometerMiles ?? -1)) {
      batch.set(doc(db, 'vehicles', v.id), { odometerMiles: m, odometerTime: date.value }, { merge: true });
    }
    try {
      await batch.commit();
      const summary = [keys.length || jobsDone ? workSummary(v, keys) : null, doRepair ? t('repairWord') : null,
        tires.length ? t('tiresSection').toLowerCase() : null, doBatteries ? t('batteriesWord') : null].filter(Boolean).join(' + ');
      const next = nextAfterSave(v, keys, m, date.value, tires);
      $('work').close();
      const matching = startMatchingSoon();
      showUndo([t('saved', v.name, summary), next].filter(Boolean).join(' · '), async () => {
        matching.cancel();
        const undo = writeBatch(db);
        refs.forEach((ref) => undo.delete(ref));
        todosClosed.forEach((x) => undo.set(doc(db, 'repairTodos', x.id), { status: 'open', doneAt: null, doneBy: null, logId: null }, { merge: true }));
        if (oldMiles && m > (oldMiles.odometerMiles ?? -1)) undo.set(doc(db, 'vehicles', v.id), oldMiles, { merge: true });
        await undo.commit();
      });
    } catch (err) {
      save.disabled = false;
      refresh();
      fail(t('couldNotSave', err.message));
    }
  });
}

// ---- Parts: the buyer's page ---------------------------------------------------
// The buyer (aslog.dev/receipts): Receipts and To buy (what upcoming work
// needs minus what's on the shelf). Admin (Admin → Parts): Receipts, which
// opens on what to review (receipts the reader wasn't sure of, matches the
// AI doubted), and Stock (every part, its count, and the service kits).

const PART_GROUPS = ['oil', 'filter', 'tire', 'battery', 'fluid', 'other'];
const PARTS_SIDES = ['receipts', 'buy'];
const PARTS_SIDE_KEY = 'aslog.partsSide';
let partsSide = (() => {
  try {
    const s = localStorage.getItem(PARTS_SIDE_KEY);
    return PARTS_SIDES.includes(s) ? s : 'receipts';
  } catch { return 'receipts'; }
})();
let showAllWork = false; // To buy: the upcoming work behind the list, folded
let showKits = false; // Stock: the service kits, folded by default

const activeParts = () => partsList.filter((p) => !p.archived)
  .sort((a, b) => PART_GROUPS.indexOf(a.group) - PART_GROUPS.indexOf(b.group) || String(a.name).localeCompare(String(b.name)));
const partById = (id) => partsList.find((p) => p.id === id);
const qtyText = (n) => fmt.format(Math.round(n * 100) / 100);
// "11 gal" for oil, "2" for filters.
const amountText = (part, n) => (part?.unit === 'gal' ? `${qtyText(n)} gal` : qtyText(n));
const money = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Upcoming work across the fleet: services due soon or overdue, worn tires.
function fleetWork() {
  const trucks = vehicles.map(withMaintenance).filter((v) => !v.shop);
  const trailerRows = trailerList().map(({ c, worn }) => ({ id: c.id, name: c.name, worn }));
  return upcomingWork(trucks, trailerRows, kits, schedules, partsList)
    .sort((a, b) => (a.status === b.status ? 0 : a.status === 'overdue' ? -1 : 1)
      || String(a.unitName).localeCompare(String(b.unitName), undefined, { numeric: true }));
}

// VINs (trucks only: Samsara has none for the trailers).
const unitVin = (id, trailer) => (trailer ? null : vehicles.find((v) => v.id === id)?.vin || null);

// "Oil filter · DD15 Gen 5" -> "Oil filter": the VIN tells the counter which one.
const shortPartName = (part) => String(part.name ?? '').split(' · ')[0];
const packsText = (packs) => packs.map((p) => `${p.count} ${p.name.toLowerCase()}${p.count === 1 ? '' : 's'}`).join(` ${t('or')} `);

// "Fuel filter kit", or "2 × Steer tire". Lines with no truck (oil) have no
// VIN, so they use the full name ("Oil filter · DD15 Gen 5").
const lineWhat = (x) => `${x.kind !== 'bulk' && x.qty !== 1 ? `${qtyText(x.qty)} × ` : ''}${x.kind === 'unit' ? shortPartName(x.part) : x.part.name}`;

// One shopping list line as text: "Fuel filter kit for VIN 3AKJ…".
function shoppingLineText(x) {
  const what = lineWhat(x);
  if (x.kind === 'bulk') return `${what}: ${amountText(x.part, x.qty)}${x.packs.length ? ` (${packsText(x.packs)})` : ''}`;
  const vin = unitVin(x.unitId, x.trailer);
  return vin ? t('lineForVin', what, vin) : t('lineForUnit', what, x.trailer ? `${t('trailer')} ${x.unitName}` : x.unitName);
}

function setPartsSide(side) {
  partsSide = PARTS_SIDES.includes(side) ? side : 'receipts';
  try { localStorage.setItem(PARTS_SIDE_KEY, partsSide); } catch { /* not remembered */ }
  renderParts();
  window.scrollTo(0, 0);
}

function renderParts() {
  renderKits();
  if (viewOf(currentTab()) !== 'parts') return;
  for (const b of document.querySelectorAll('#lang button')) b.classList.toggle('active', b.dataset.lang === getLang());
  // Nothing is on a shelf: parts are bought for the job, so To buy is all the coming work needs.
  const stock = {};
  const work = fleetWork();
  const list = shoppingList(partsList, work, stock);
  const queue = matchQueue();
  const counts = {
    buy: list.length, receipts: receipts.length,
    review: partsToReview(queue),
  };
  // The buyer's job is the list and sending the receipts. Admin's is checking
  // what the AI read and matched (inside Receipts); the parts and kits are in Setup.
  const buyer = roleOfTab(currentTab()) === 'inventory';
  const sides = buyer ? ['receipts', 'buy'] : ['receipts'];
  $('parts-side').hidden = sides.length < 2;
  if (!sides.includes(partsSide)) partsSide = 'receipts';
  const tabs = document.querySelectorAll('#parts-side button');
  // The buyer's third choice opens the Analytics page.
  $('side-analytics').hidden = !buyer;
  for (const b of tabs) {
    b.hidden = !sides.includes(b.dataset.side);
    const on = b.dataset.side === partsSide;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.querySelector('.side-name').textContent = t(`partsSide_${b.dataset.side}`);
    b.querySelector('.side-count').textContent = counts[b.dataset.side] || '';
  }
  const body = $('parts-body');
  if (partsSide === 'receipts') body.replaceChildren(...partsReceipts(queue, counts.review));
  else body.replaceChildren(...partsBuy(list, work, stock));
}

// To buy: the shopping list, then the work it's for.
function partsBuy(list, work, stock) {
  const out = [el('h2', 'parts-title', t('toBuyTitle')), el('p', 'parts-intro', t('toBuyIntro'))];
  if (!activeParts().length) {
    out.push(el('p', 'parts-empty', t('noPartsYet')));
    return out;
  }
  if (!list.length) out.push(el('p', 'parts-empty parts-good', t('nothingToBuy')));
  // One line per part per truck: "Fuel filter kit for VIN …", the VIN in
  // large type to read out at the parts counter. Bought parts come off the
  // list once their receipt is uploaded and read.
  const lines = el('div', 'buy-lines');
  for (const x of list) {
    const row = el('div', `buy-line line-${x.kind}`);
    const vin = x.kind === 'unit' ? unitVin(x.unitId, x.trailer) : null;
    const text = el('span', 'buy-text');
    if (vin) {
      const vinLine = el('span', 'buy-vin', vin);
      vinLine.append(el('span', 'buy-unit', ` · ${x.unitName}`));
      text.append(el('strong', null, lineWhat(x)), ` ${t('forVin')}`, vinLine);
    } else text.append(el('strong', null, shoppingLineText(x)));
    row.append(text);
    lines.append(row);
  }
  if (list.length) out.push(lines);
  if (list.length) {
    const copy = Object.assign(el('button', 'btn parts-copy', t('copyList')), { type: 'button' });
    copy.addEventListener('click', async () => {
      const text = [t('toBuyTitle'), ...list.map(shoppingLineText)].join('\n');
      try {
        if (navigator.share) await navigator.share({ text });
        else { await navigator.clipboard.writeText(text); copy.textContent = t('copied'); setTimeout(() => { copy.textContent = t('copyList'); }, 2000); }
      } catch { /* closed the share sheet */ }
    });
    out.push(copy);
  }

  // The work behind the list: one line per truck (or trailer).
  const head = el('button', `shop-group section-toggle parts-work-head${showAllWork ? ' open' : ''}`);
  head.type = 'button';
  head.setAttribute('aria-expanded', String(showAllWork));
  head.append(el('span', 'section-label', t('upcomingWork')), el('span', 'section-count', String(work.length)), el('span', 'section-chevron', showAllWork ? '▾' : '▸'));
  head.addEventListener('click', () => { showAllWork = !showAllWork; renderParts(); });
  out.push(head);
  if (showAllWork) {
    if (!work.length) out.push(el('p', 'muted', t('noUpcoming')));
    for (const w of work) {
      const row = el('div', `work-need need-${w.status}`);
      const what = w.what === 'tires'
        ? t('needTires', w.tires.length)
        : w.tags.map((tag) => t('kitTags')[tag] ?? tag).join(' + ');
      row.append(el('span', 'need-unit', w.unitName), el('span', 'need-what', `${what} · ${t(w.status)}`));
      const vin = unitVin(w.unitId, w.trailer);
      if (vin) row.append(el('span', 'need-vin vin-text', `VIN ${vin}`));
      const used = Object.entries(w.parts).map(([id, qty]) => `${amountText(partById(id), qty)} ${partById(id)?.name ?? id}`);
      if (used.length) row.append(el('span', 'need-parts', used.join(' · ')));
      if (w.missing.length) row.append(el('span', 'need-missing', t('kitMissing', w.missing.map((tag) => t('kitTags')[tag] ?? tag).join(', '))));
      if (w.what === 'tires' && !used.length) row.append(el('span', 'need-missing', t('tirePartMissing')));
      out.push(row);
    }
  }
  return out;
}

// Stock: every part with what's on the shelf, then the service kits.
// Setup → Parts & kits: the parts the services use and what each service
// takes. Nothing is counted (parts are bought for the job); the kits make the
// buyer's To buy list.
function partsSetup() {
  const add = Object.assign(el('button', 'btn parts-add', t('addPart')), { type: 'button' });
  add.addEventListener('click', () => openPart(null));
  const out = [el('h2', 'parts-title', 'Parts & kits'), el('p', 'parts-intro', 'The parts the services use, and what each service takes, for the buyer\'s To buy list. Nothing is counted: parts are bought for the job, and oil and other fluids are shop supplies.'), add];
  for (const [group, list] of Map.groupBy(activeParts(), (p) => p.group ?? 'other')) {
    out.push(el('h3', 'shop-group parts-group', t('partGroups')[group] ?? group));
    for (const p of list) {
      const row = el('button', 'stock-row');
      row.type = 'button';
      row.append(el('span', 'stock-name', p.name), el('span', 'stock-meta', p.number ?? ''));
      row.addEventListener('click', () => openPart(p.id));
      out.push(row);
    }
  }
  out.push(...kitCards());
  return out;
}

function renderKits() {
  if (currentTab() !== 'kits') return;
  showKits = true;
  $('kits-body').replaceChildren(...partsSetup());
}

// What each service uses, per engine (oil, fuel filters) and per truck model
// (air filter, air dryer): one card per kit, with the trucks it covers.
function kitGroups() {
  const groups = new Map();
  for (const v of vehicles) {
    for (const tag of ['oil', 'airFilter']) {
      const key = kitKey(v, tag, schedules);
      if (!key) continue;
      const g = groups.get(key) ?? { key, category: kitCategory(tag), trucks: [] };
      g.trucks.push(v);
      groups.set(key, g);
    }
  }
  for (const g of groups.values()) {
    g.label = schedules.get(g.key)?.name ?? g.key;
    g.trucks.sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  }
  return [...groups.values()];
}

function kitCards() {
  const groups = kitGroups();
  const unset = groups.reduce((n, g) => n + KIT_TAGS.filter((tag) => kitCategory(tag) === g.category && !kits[g.key]?.[tag]?.length).length, 0);
  const head = el('button', `shop-group section-toggle kits-head${showKits ? ' open' : ''}`);
  head.type = 'button';
  head.setAttribute('aria-expanded', String(showKits));
  head.append(el('span', 'section-label', t('kitsTitle')), el('span', 'section-count', String(groups.length)), el('span', 'section-chevron', showKits ? '▾' : '▸'));
  if (currentTab() !== 'kits') head.addEventListener('click', () => { showKits = !showKits; renderParts(); });
  const out = [head, el('p', 'parts-intro', [t('kitsIntro'), unset ? t('kitsUnset', unset) : null].filter(Boolean).join(' '))];
  if (!showKits) return out;
  for (const category of ['engine', 'chassis']) {
    for (const g of groups.filter((x) => x.category === category).sort((a, b) => b.trucks.length - a.trucks.length)) {
      const card = el('section', 'kit-card');
      card.append(el('h3', 'kit-name', g.label), el('p', 'kit-trucks', `${t('kitTrucks', g.trucks.length)}: ${g.trucks.map((v) => v.name).join(', ')}`));
      for (const tag of KIT_TAGS.filter((x) => kitCategory(x) === category)) {
        const lines = kits[g.key]?.[tag] ?? [];
        const row = el('button', `kit-row${lines.length ? '' : ' empty'}`);
        row.type = 'button';
        row.append(
          el('span', 'kit-tag', t('kitTags')[tag]),
          el('span', 'kit-parts', lines.length ? lines.map((l) => `${amountText(partById(l.part), l.qty)} ${partById(l.part)?.name ?? '?'}`).join(' · ') : t('kitEmpty')),
          el('span', 'kit-edit', t('edit')),
        );
        row.addEventListener('click', () => openKit(g.key, tag, g.label));
        card.append(row);
      }
      out.push(card);
    }
  }
  return out;
}

// Receipts: one button to upload photos (each becomes a receipt that the
// "Read receipts" GitHub Action fills in), then the history, newest first,
// each with its photo.
function partsReceipts(queue, toReview) {
  const admin = roleOfTab(currentTab()) === 'admin';
  const picker = Object.assign(el('input'), { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const upload = Object.assign(el('button', 'btn parts-add upload-receipts', t('uploadReceipts')), { type: 'button' });
  upload.addEventListener('click', () => picker.click());
  picker.addEventListener('change', async () => {
    const files = [...(picker.files ?? [])];
    if (!files.length) return;
    upload.disabled = true;
    upload.textContent = t('uploading', files.length);
    try {
      await uploadReceipts(files);
      showUndo(t('uploaded', files.length), null);
    } catch (err) {
      showAppError(t('couldNotSave', err.message));
    } finally {
      upload.disabled = false;
      upload.textContent = t('uploadReceipts');
      picker.value = '';
    }
  });
  const out = [el('h2', 'parts-title', t('receiptsTitle')), el('p', 'parts-intro', t('receiptsIntro')), upload, picker];
  // Newest upload first, so a receipt just uploaded is always on top.
  const all = [...receipts].sort((a, b) => b.createdMs - a.createdMs || (b.date ?? '').localeCompare(a.date ?? ''))
    .map((r) => ({ r, match: receiptMatch(r, itemUses) }));
  if (!all.length && !admin) out.push(el('p', 'parts-empty', t('noReceipts')));
  // Admin starts on what to review (what the AI wasn't sure of), then can
  // see every receipt, the ones not matched yet, or the matched ones.
  const filter = receiptFilter ?? (toReview ? 'review' : 'all');
  const inFilter = (x, f) => f === 'all' || (f === 'open' ? ['waiting', 'read'].includes(x.match.state) : x.match.state === 'matched');
  if (admin) {
    const bar = el('div', 'receipt-filter');
    bar.setAttribute('role', 'tablist');
    for (const f of RECEIPT_FILTERS) {
      const b = el('button', filter === f ? 'active' : '');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(filter === f));
      b.append(el('span', null, t('receiptFilter')[f]), el('span', 'receipt-filter-count', String(f === 'review' ? toReview : all.filter((x) => inFilter(x, f)).length)));
      b.addEventListener('click', () => { receiptFilter = f; renderParts(); });
      bar.append(b);
    }
    out.push(bar);
    if (filter === 'review') return [...out, ...partsReview(queue)];
  }
  const list = admin ? all.filter((x) => inFilter(x, filter)) : all;
  if (all.length && !list.length) out.push(el('p', 'parts-empty', t('noReceiptsHere')));
  out.push(...list.map((x) => receiptCard(x, admin)));
  return out;
}

// One receipt in a list: vendor, total, how far it got, when it came in.
function receiptCard({ r, match }, admin) {
  const status = !admin && match.state === 'review' ? (match.open.length ? 'read' : 'matched') : match.state;
  const card = el('div', `receipt-card status-${status}`);
  const row = el('button', 'receipt-row');
  row.type = 'button';
  row.append(
    el('span', 'receipt-vendor', r.vendor || (r.noReceipt ? (r.lines ?? []).map((l) => l.text).join(', ') || t('noVendor') : t('noVendor'))),
    el('span', 'receipt-total', r.total != null ? money(r.total) : ''),
    el('span', 'receipt-status', [r.paperwork ? paperLabel(r) : null, r.noReceipt ? noReceiptLabel(r) : null, status === 'read' ? t('readOf', match.placed, match.total) : t('receiptStatus')[status] ?? status].filter(Boolean).join(' · ')),
    el('span', 'receipt-meta', receiptMeta(r, r.lines?.length ? t('lineCount', r.lines.length) : null)),
  );
  // Admin fixes and sorts lines; the buyer sees what was read.
  row.addEventListener('click', () => (admin ? openReceipt(r.id) : viewReceipt(r.id)));
  card.append(row);
  if (r.hasPhoto) {
    const photo = Object.assign(el('button', 'receipt-photo-link', t('seePhoto')), { type: 'button' });
    photo.addEventListener('click', () => showReceiptPhoto(r));
    card.append(photo);
  }
  return card;
}

// In the history the buyer sees a receipt as read once it's read; the lines
// that still need placing are admin's (Review tab).
const shownStatus = (r, admin) => (!admin && r.status === 'review' ? 'read' : r.status ?? 'read');
const RECEIPT_FILTERS = ['review', 'all', 'open', 'matched'];
let receiptFilter = null; // admin's first look: what to review, when there is any

// The lines of a receipt not tied to work yet, and why.
function openLinesBox(r) {
  const { open } = receiptMatch(r, itemUses);
  if (!open.length || ['waiting', 'unreadable', 'error'].includes(r.status)) return [];
  const box = el('div', 'open-lines');
  box.append(el('div', 'open-lines-title', `${t('openLinesTitle')} · ${open.length}`));
  for (const x of open) {
    const row = el('div', `open-line open-${x.why}`);
    row.append(el('strong', null, x.text || t('receipt')), el('span', null, [t('openWhy')[x.why], x.unitOnReceipt ? t('unitOnReceipt', x.unitOnReceipt) : null].filter(Boolean).join(' · ')));
    box.append(row);
  }
  return [box];
}

// Receipts with lines the reader couldn't place (or whose math is off).
// A purchase waiting for approval is reviewed there instead.
const toCheck = () => receipts.filter((r) => ['review', 'unreadable', 'error'].includes(r.status) && !needsApproval(r) && !r.replacedBy).sort((a, b) => b.createdMs - a.createdMs);

// A registration or inspection paper texted in: "Registration · 54231".
const paperLabel = (r) => `${r.paperwork.kind === 'inspection' ? 'Inspection' : 'Registration'}${r.paperwork.unitName ? ` · ${r.paperwork.unitName}` : ''}`;

// Purchases with no store receipt (texted "cash … $350", or a payment
// screenshot): "No receipt · cash", "Payment screenshot · Cash App".
const noReceiptLabel = (r) => t(r.hasPhoto ? 'payShot' : 'noReceiptKind', t('paidWith')[r.paidWith] ?? r.paidWith ?? t('paidWith').cash);
const toApprove = () => receipts.filter((r) => needsApproval(r) && isRead(r)).sort((a, b) => b.createdMs - a.createdMs);

// Approve counts it toward its truck (and matches it to the work);
// Reject keeps it on record without counting. Both can be undone.
async function setApproval(r, approval) {
  await setDoc(doc(db, 'receipts', r.id), { approval, approvalAt: serverTimestamp() }, { merge: true });
  const matching = approval === 'approved' ? startMatchingSoon() : null;
  showUndo(approval === 'approved' ? 'Approved' : 'Rejected', async () => {
    matching?.cancel();
    await setDoc(doc(db, 'receipts', r.id), { approval: 'pending', approvalAt: null }, { merge: true });
  });
}

function approvalCards() {
  return toApprove().map((r) => {
    const card = el('div', 'match-card match-doubt approval-card');
    const truckText = (l) => (l.vehicleId ? unitName(l.vehicleId) : l.truckChoices?.length ? l.truckChoices.map(unitName).join(' or ') : 'no truck yet');
    card.append(
      el('p', 'match-item', noReceiptLabel(r)),
      el('p', 'match-cost', r.total != null ? money(r.total) : ''),
      ...(r.lines ?? []).map((l) => el('p', 'match-arrow', `${r.vendor ? `${r.vendor} · ` : ''}${Number(l.qty) > 1 ? `${l.qty} × ` : ''}${l.text} → ${truckText(l)}`)),
      el('p', 'match-meta', [r.uploadedBy, r.createdMs ? `texted ${dateTimeText(r.createdMs)}` : null].filter(Boolean).join(' · ')),
    );
    if (r.note) card.append(el('p', 'match-why', `"${r.note}"`));
    const approve = Object.assign(el('button', 'btn match-right', 'Approve'), { type: 'button' });
    approve.addEventListener('click', () => setApproval(r, 'approved').catch((err) => showAppError(t('couldNotSave', err.message))));
    const edit = Object.assign(el('button', 'btn btn-ghost', 'Edit'), { type: 'button' });
    edit.addEventListener('click', () => openReceipt(r.id));
    const reject = Object.assign(el('button', 'btn btn-ghost', 'Reject'), { type: 'button' });
    reject.addEventListener('click', () => setApproval(r, 'rejected').catch((err) => showAppError(t('couldNotSave', err.message))));
    const actions = el('div', 'match-actions');
    actions.append(approve, edit, reject);
    if (r.hasPhoto) {
      const photo = Object.assign(el('button', 'link-btn', 'See screenshot'), { type: 'button' });
      photo.addEventListener('click', () => showReceiptPhoto(r));
      actions.append(photo);
    }
    card.append(actions);
    return card;
  });
}

// This month's purchases without a receipt, per buyer ("Tony $350 · Hector $180").
function noReceiptMonth() {
  const month = todayIso().slice(0, 7);
  const by = new Map();
  for (const r of receipts) {
    if (!r.noReceipt || r.approval === 'rejected' || !String(r.date ?? '').startsWith(month)) continue;
    const who = r.uploadedBy || 'Someone';
    by.set(who, (by.get(who) ?? 0) + (Number(r.total) || 0));
  }
  return [...by].sort((a, b) => b[1] - a[1]).map(([who, n]) => `${who} ${money(n)}`).join(' · ');
}

// What's wrong with a receipt to check, in a few words.
const problemLabel = (r) => {
  const p = (r.problems ?? []).join(' ');
  if (/already uploaded/.test(p)) return t('maybeTwice');
  if (/date was read/.test(p)) return t('checkDate');
  if (/No items/.test(p)) return t('noItemsRead');
  return t('checkTotal');
};

// Receipts to check: the ones the reader wasn't sure of, each opening the
// receipt form (what was read, the best guess, pick where each line goes).
function receiptsToCheck() {
  const out = [];
  for (const r of toCheck()) {
    const open = (r.lines ?? []).filter((l) => !linePlaced(l)).length;
    const card = el('div', 'receipt-card status-review');
    const row = el('button', 'receipt-row');
    row.type = 'button';
    row.append(
      el('span', 'receipt-vendor', r.vendor || t('noVendor')),
      el('span', 'receipt-total', r.total != null ? money(r.total) : ''),
      el('span', 'receipt-status', r.status !== 'review' ? t('receiptStatus')[r.status] : open ? t('linesToPlace', open) : problemLabel(r)),
      el('span', 'receipt-meta', receiptMeta(r)),
    );
    row.addEventListener('click', () => openReceipt(r.id));
    card.append(row);
    out.push(card);
  }
  return out;
}

// Each photo becomes a receipt "waiting to be read".
async function uploadReceipts(files) {
  const today = new Date().toLocaleDateString('en-CA');
  for (const file of files) {
    const photo = await shrinkPhoto(file);
    const ref = doc(collection(db, 'receipts'));
    const batch = writeBatch(db);
    batch.set(ref, {
      id: ref.id, status: 'waiting', date: today, vendor: '', lines: [], tax: null, total: null,
      hasPhoto: true, uploadedBy: rememberedName() || null, createdAt: serverTimestamp(),
    });
    batch.set(doc(db, 'receiptPhotos', ref.id), { data: photo });
    await batch.commit();
  }
}

// The receipt photo, full width in a popup (pinch to zoom on a phone). With
// `context`, a line above it saying what this cost took from the receipt.
async function showReceiptPhoto(r, { context = null } = {}) {
  const body = partsDialog(r.vendor || t('receipt'), [dateText(r.date), r.total != null ? money(r.total) : null].filter(Boolean).join(' · '));
  const top = [];
  if (context) top.push(el('p', 'receipt-context', context));
  const details = Object.assign(el('button', 'link-btn', 'Receipt details'), { type: 'button' });
  details.addEventListener('click', () => openReceipt(r.id));
  top.push(details);
  if (!r.hasPhoto) { body.replaceChildren(...top, el('p', 'muted', t('noPhoto'))); return; }
  body.replaceChildren(...top, el('p', 'muted', t('loadingPhoto')));
  const snap = await getDoc(doc(db, 'receiptPhotos', r.id));
  const img = Object.assign(el('img', 'receipt-full'), { alt: t('receipt') });
  body.replaceChildren(...top, snap.exists() ? Object.assign(img, { src: snap.data().data }) : el('p', 'muted', t('noPhoto')));
}

// A small button naming a receipt ("FleetPride · Nov 3") that opens its photo.
const RECEIPT_ICON = '<svg viewBox="0 0 13 15" width="12" height="14" aria-hidden="true"><path d="M1 1h11v13l-2-1.3L8.3 14 6.5 12.7 4.7 14 3 12.7 1 14z" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M3.5 4.5h6M3.5 7h6M3.5 9.5h4" stroke="currentColor" stroke-width="1.3"/></svg>';
function receiptChip(receiptId, context) {
  const r = receipts.find((x) => x.id === receiptId);
  const b = el('button', 'rc-chip');
  b.type = 'button';
  if (!r) { b.disabled = true; b.textContent = 'Receipt removed'; return b; }
  b.innerHTML = RECEIPT_ICON;
  b.append(document.createTextNode([r.vendor ? r.vendor.split(/[,(]/)[0].trim().slice(0, 24) : t('receipt'), r.date ? niceDate(r.date).replace(/, \d{4}$/, '') : null].filter(Boolean).join(' · ')));
  b.setAttribute('aria-label', `See receipt: ${r.vendor || t('receipt')}, ${dateText(r.date)}`);
  b.addEventListener('click', () => showReceiptPhoto(r, { context }));
  return b;
}

// The buyer's view of a receipt: what was read from it, and the photo.
// How a receipt came in: WhatsApp, a text, the app, or typed by hand.
const receiptSource = (r) => r.source ?? (r.hasPhoto ? 'app' : 'typed');
const isRead = (r) => r.status !== 'waiting' && r.status !== 'unreadable' && r.status !== 'error';

// "receipt Oct 20, 2026 · sent Oct 27, 2026, 11:37 PM · 1 line · Tony"
function receiptMeta(r, extra = null) {
  return [
    isRead(r) && r.date ? t('receiptShort', [dateText(r.date), clockText(r.time)].filter(Boolean).join(' ')) : null,
    r.createdMs ? t('sentShort', dateTimeText(r.createdMs)) : null,
    extra, r.uploadedBy ?? r.boughtBy,
  ].filter(Boolean).join(' · ');
}

// The receipt's three dates: when it was sent, the date printed on it, and
// when the work its parts went into was done.
function receiptDates(r) {
  const box = el('dl', 'receipt-dates');
  const row = (label, ...values) => {
    const dd = el('dd');
    for (const v of values) dd.append(typeof v === 'string' ? el('span', null, v) : v);
    box.append(el('dt', null, label), dd);
  };
  row(t('datesSent'), [r.createdMs ? dateTimeText(r.createdMs) : '—', t('sentVia')[receiptSource(r)], r.uploadedBy ?? r.boughtBy].filter(Boolean).join(' · '));
  row(t('datesReceipt'), isRead(r) && r.date ? [dateText(r.date), clockText(r.time)].filter(Boolean).join(' ') : t('notReadYet'));
  const work = receiptWork(r, itemUses, serviceLog);
  if (work.length) {
    row(t('datesWork'), ...work.map((w) => `${dateText(w.date)} · ${w.vehicleName ?? unitName(w.vehicleId)} · ${w.text}${w.sure ? '' : ` (${t('maybeWork')})`}`));
  } else if (isRead(r)) {
    const allShelf = (r.lines ?? []).length && (r.lines ?? []).every((l) => l.part);
    row(t('datesWork'), allShelf ? t('shelfOnly') : t('noWorkYet'));
  }
  return box;
}

function viewReceipt(id) {
  const r = receipts.find((x) => x.id === id);
  if (!r) return;
  const status = shownStatus(r, false);
  const match = receiptMatch(r, itemUses);
  const shown = status === 'read' ? (match.open.length ? t('readOf', match.placed, match.total) : t('receiptStatus').matched) : t('receiptStatus')[status];
  const body = partsDialog(r.vendor || t('receipt'), [dateText(r.date), shown].filter(Boolean).join(' · '));
  if (r.note) body.append(el('p', 'receipt-note', t('buyerNote', r.note)));
  body.append(receiptDates(r), ...openLinesBox(r));
  if (status === 'waiting') body.append(el('p', 'parts-hint', t('waitingHint')));
  if (status === 'unreadable' || status === 'error') body.append(el('p', 'need-missing', `${t('unreadableHint')} ${(r.problems ?? []).concat(r.readError ?? []).join(' ')}`));
  const lines = el('div', 'buy-lines receipt-view');
  for (const l of r.lines ?? []) {
    const row = el('div', 'buy-line');
    const name = l.part ? partById(l.part)?.name ?? l.text : l.text;
    const truck = l.to === 'truck' ? vehicles.find((v) => v.id === l.vehicleId)?.name : l.for?.map((u) => u.name).join(', ');
    row.append(el('span', 'buy-text', `${qtyText(l.qty)} × ${name}${truck ? ` · ${truck}` : ''}`), el('strong', null, l.price != null ? money(l.price) : ''));
    lines.append(row);
  }
  if (r.lines?.length) body.append(lines);
  if (r.tax != null && r.lines?.length) body.append(el('p', 'receipt-tax', `${t('taxWord')} ${money(r.tax)}`));
  for (const f of r.fees ?? []) body.append(el('p', 'receipt-tax', `${f.label} ${money(f.amount)}`));
  if (r.total != null) body.append(el('div', 'receipt-sum', t('receiptTotal', money(r.total))));
  if (r.hasPhoto) {
    const photo = Object.assign(el('button', 'btn parts-copy', t('seePhoto')), { type: 'button' });
    photo.addEventListener('click', () => showReceiptPhoto(r));
    body.append(photo);
  }
  // A photo that couldn't be read can be thrown away and uploaded again.
  if (status === 'unreadable' || status === 'error') {
    const del = Object.assign(el('button', 'btn btn-ghost btn-delete', t('deleteReceipt')), { type: 'button' });
    del.addEventListener('click', async () => {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'receipts', r.id));
      batch.delete(doc(db, 'receiptPhotos', r.id));
      await batch.commit();
      $('pdlg').close();
    });
    body.append(del);
  }
}

// ---- Matches: which repair each bought part went into (admin) -------------------
// The matcher (scripts/match-items.mjs) ties the repair parts, labor and
// cores from the receipts to the repairs in the work log. Admin checks the
// ones it wasn't sure of, spot-checks the rest, and sorts out parts no work
// explains and repairs with no parts. Every change is saved in the
// corrections collection, which the AI reads before its next run.

const todayIso = () => new Date().toLocaleDateString('en-CA');
const matchQueue = () => auditQueue({ items: receiptItems(receipts), uses: itemUses, log: serviceLog, today: todayIso() });
// How many things wait in Parts → Receipts → To review: purchases to approve,
// receipts to check, unsure matches, parts no work explains, repairs with no parts.
// Unsure matches count once per receipt: one question each.
const doubtReceipts = (queue) => new Set(queue.doubts.map((x) => x.item.receiptId)).size;
const partsToReview = (queue = matchQueue()) => toApprove().length + toCheck().length + doubtReceipts(queue) + queue.noWork.length + queue.noParts.length + queue.noCredit.length;
const unitName = (id) => vehicles.find((v) => v.id === id)?.name ?? trailers.find((c) => c.id === id)?.name ?? id;
const SPEND_PERIODS = ['month', 'd90', 'year'];
let spendPeriod = 'month';
let showRecent = false; // Matches: the AI's own matches of the last 2 weeks, folded

// A repair in one line: "T-07 · Oct 19 · Disco delantero copiloto".
const repairLine = (e) => [e.vehicleName ?? unitName(e.vehicleId), dateText(e.date), repairText(e)].filter(Boolean).join(' · ');
const itemLine = (item, qty) => `${qtyText(qty ?? item.qty)} × ${item.text || t('receipt')}`;
const receiptOf = (item) => receipts.find((r) => r.id === item.receiptId);

// Review (admin): what the AI read and matched that needs a person —
// receipts it wasn't sure of, matches it wasn't sure of, parts no work
// explains, repairs with no parts — then where the money went and the notes
// for the AI.
function partsReview(queue) {
  const out = [el('p', 'parts-intro', t('reviewIntro'))];
  const month = todayIso().slice(0, 7);
  const score = accuracy(itemUses, month);
  if (score.made) out.push(el('p', 'match-score', t('accuracyLine', score)));

  const section = (title, hint, rows, empty) => {
    out.push(el('h3', 'shop-group parts-group', `${title}${rows.length ? ` · ${rows.length}` : ''}`), el('p', 'parts-hint', hint));
    if (!rows.length && empty) out.push(el('p', 'parts-empty parts-good', empty));
    out.push(...rows);
  };
  const cashMonth = noReceiptMonth();
  section('Without a receipt', `Cash, Cash App and other purchases texted with no store receipt. They count toward the truck once approved.${cashMonth ? ` This month: ${cashMonth}.` : ''}`, approvalCards(), 'Nothing to approve.');
  section(t('checkTitle'), t('checkIntro'), receiptsToCheck(), t('nothingToCheck'));
  const typed = Object.assign(el('button', 'link-btn type-receipt-link', t('typeReceipt')), { type: 'button' });
  typed.addEventListener('click', () => openReceipt(null));
  out.push(typed);
  section(t('secDoubts'), t('secDoubtsHint'), receiptQuestions(queue.doubts), t('nothingToCheck'));
  section(t('secNoWork'), t('secNoWorkHint'), queue.noWork.map(noWorkCard), t('nothingToCheck'));
  section(t('secNoParts'), t('secNoPartsHint'), queue.noParts.map(noPartsCard), t('nothingToCheck'));
  if (queue.noCredit.length) section(t('secNoCredit'), t('secNoCreditHint'), queue.noCredit.map(noCreditCard));

  // The AI's own matches, folded: a spot check.
  const head = el('button', `shop-group section-toggle parts-work-head${showRecent ? ' open' : ''}`);
  head.type = 'button';
  head.setAttribute('aria-expanded', String(showRecent));
  head.append(el('span', 'section-label', t('secRecent')), el('span', 'section-count', String(queue.recent.length)), el('span', 'section-chevron', showRecent ? '▾' : '▸'));
  head.addEventListener('click', () => { showRecent = !showRecent; renderParts(); });
  out.push(head);
  if (showRecent) out.push(...(queue.recent.length ? queue.recent.map((x) => matchCard(x)) : [el('p', 'muted', t('noRecentMatches'))]));

  out.push(...spendBox(), ...aiNotesBox());
  return out;
}

// A match the AI made: the item, the repair, how sure it was and why.
function matchCard({ use, item, entry }) {
  const card = el('div', `match-card match-${use.status}`);
  const cost = item.unitCost != null ? money(item.unitCost * use.qty) : '';
  card.append(
    el('p', 'match-item', itemLine(item, use.qty)),
    el('p', 'match-cost', cost),
    el('p', 'match-meta', [item.vendor, dateText(item.date), item.partNumber].filter(Boolean).join(' · ')),
    el('p', 'match-arrow', `→ ${entry ? repairLine(entry) : t('truckOnly', use.vehicleName ?? unitName(use.vehicleId))}`),
  );
  if (use.reason) card.append(el('p', 'match-why', t('aiSure', use.confidence ?? 0, use.reason)));
  const right = Object.assign(el('button', 'btn match-right', t('right')), { type: 'button' });
  right.addEventListener('click', () => confirmUse(use));
  const change = Object.assign(el('button', 'btn btn-ghost', t('change')), { type: 'button' });
  change.addEventListener('click', () => pickForItem(item, use));
  const actions = el('div', 'match-actions');
  actions.append(right, change, receiptLink(item));
  card.append(actions);
  return card;
}

// The AI's unsure matches, one question per receipt: "Is this receipt for
// T-02: Replace steering motor?" Correct confirms every match on it; Change
// picks the right work (line by line when it has several); See receipt
// shows the photo.
function receiptQuestions(doubts) {
  const byReceipt = new Map();
  for (const x of doubts) {
    if (!byReceipt.has(x.item.receiptId)) byReceipt.set(x.item.receiptId, []);
    byReceipt.get(x.item.receiptId).push(x);
  }
  return [...byReceipt.values()].map(questionCard);
}

function questionCard(list) {
  const { item } = list[0];
  const r = receiptOf(item);
  const card = el('div', 'match-card match-doubt question-card');
  // Where it would go, once per job: "T-27: Cambio de Radiador".
  const placeText = ({ use, entry }) => {
    const truck = entry?.vehicleName ?? use.vehicleName ?? unitName(entry?.vehicleId ?? use.vehicleId);
    return entry && repairText(entry) ? `${truck}: ${repairText(entry)}` : truck;
  };
  const places = [...new Set(list.map(placeText))];
  const many = places.length > 1;
  card.append(
    el('p', 'question', t('receiptQuestion', places.join(t('andWord')))),
    el('p', 'match-meta', [r?.vendor ?? item.vendor, dateText(r?.date ?? item.date), r?.total != null ? money(r.total) : null].filter(Boolean).join(' · ')),
  );
  const lines = el('div', 'question-lines');
  for (const x of list) {
    const row = el('div', 'question-line');
    row.append(el('span', 'question-item', itemLine(x.item, x.use.qty)), el('span', 'question-cost', x.item.unitCost != null ? money(x.item.unitCost * x.use.qty) : ''));
    if (many) row.append(el('span', 'question-to', `→ ${placeText(x)}${x.entry?.date ? ` · ${dateText(x.entry.date)}` : ''}`));
    else if (x.entry?.date) row.append(el('span', 'question-to', `${t('workOn')} ${dateText(x.entry.date)}`));
    if (x.use.reason) row.append(el('span', 'match-why', t('aiSure', x.use.confidence ?? 0, x.use.reason)));
    const one = Object.assign(el('button', 'link-btn question-change', t('change')), { type: 'button' });
    one.addEventListener('click', () => pickForItem(x.item, x.use));
    row.append(one);
    lines.append(row);
  }
  card.append(lines);
  const correct = Object.assign(el('button', 'btn match-right', t('correct')), { type: 'button' });
  correct.addEventListener('click', async () => {
    correct.disabled = true;
    const batch = writeBatch(db);
    for (const { use } of list) batch.set(useRef(use.id), { status: 'confirmed', checkedAt: serverTimestamp() }, { merge: true });
    try {
      await batch.commit();
    } catch (err) {
      correct.disabled = false;
      showAppError(t('couldNotSave', err.message));
    }
  });
  const change = Object.assign(el('button', 'btn btn-ghost', t('change')), { type: 'button' });
  // One line: pick its work. Several: each line gets its own Change.
  change.addEventListener('click', () => (list.length === 1 ? pickForItem(item, list[0].use) : card.classList.toggle('changing')));
  const see = Object.assign(el('button', 'link-btn', t('seeReceipt')), { type: 'button' });
  see.addEventListener('click', () => (r?.hasPhoto ? showReceiptPhoto(r) : r && openReceipt(r.id)));
  const actions = el('div', 'match-actions');
  actions.append(correct, change, see);
  card.append(actions);
  return card;
}

function receiptLink(item) {
  const r = receiptOf(item);
  const b = Object.assign(el('button', 'link-btn', t('seeReceipt')), { type: 'button' });
  b.hidden = !r?.hasPhoto;
  b.addEventListener('click', () => r && showReceiptPhoto(r));
  return b;
}

// A part bought 2+ weeks ago that no work explains.
function noWorkCard(item) {
  const card = el('div', 'match-card match-nowork');
  card.append(
    el('p', 'match-item', itemLine(item, item.remaining)),
    el('p', 'match-cost', item.unitCost != null ? money(item.unitCost * item.remaining) : ''),
    el('p', 'match-meta', [item.vendor, dateText(item.date), item.partNumber].filter(Boolean).join(' · ')),
    el('p', 'match-arrow', [item.vehicleId ? t('boughtFor', unitName(item.vehicleId)) : null, t('daysNoWork', daysBetween(item.date, todayIso()))].filter(Boolean).join(' · ')),
  );
  const pick = Object.assign(el('button', 'btn match-right', t('pickRepair')), { type: 'button' });
  pick.addEventListener('click', () => pickForItem(item, null));
  const shelf = Object.assign(el('button', 'btn btn-ghost', t('stillOnShelf')), { type: 'button' });
  shelf.addEventListener('click', () => snoozeItem(item, null));
  const failed = Object.assign(el('button', 'btn btn-ghost', t('failButton')), { type: 'button' });
  failed.addEventListener('click', () => pickForItem(item, null, { openFailed: true }));
  const actions = el('div', 'match-actions');
  actions.append(pick, shelf, failed, receiptLink(item));
  card.append(actions);
  return card;
}


// A part returned for credit 30+ days ago, with no credit from that store yet.
function noCreditCard({ use, item }) {
  const card = el('div', 'match-card match-nowork');
  card.append(
    el('p', 'match-item', itemLine(item, use.qty)),
    el('p', 'match-cost', item.unitCost != null ? money(item.unitCost * use.qty) : ''),
    el('p', 'match-meta', [item.vendor, t('returnedOn', dateText(use.failedOn ?? item.date))].filter(Boolean).join(' · ')),
  );
  const came = Object.assign(el('button', 'btn match-right', t('creditCame')), { type: 'button' });
  came.addEventListener('click', () => setDoc(useRef(use.id), { creditSeen: true, checkedAt: serverTimestamp() }, { merge: true }).catch((err) => showAppError(t('couldNotSave', err.message))));
  const loss = Object.assign(el('button', 'btn btn-ghost', t('writeOff')), { type: 'button' });
  loss.addEventListener('click', () => setDoc(useRef(use.id), { failed: 'nocredit', checkedAt: serverTimestamp() }, { merge: true }).catch((err) => showAppError(t('couldNotSave', err.message))));
  const actions = el('div', 'match-actions');
  actions.append(came, loss, receiptLink(item));
  card.append(actions);
  return card;
}

// A repair a week or more old with no bought part tied to it.
function noPartsCard(entry) {
  const card = el('div', 'match-card match-noparts');
  card.append(el('p', 'match-item', repairLine(entry)), el('p', 'match-meta', t('noPartsFound')));
  const pick = Object.assign(el('button', 'btn match-right', t('pickParts')), { type: 'button' });
  pick.addEventListener('click', () => pickForRepair(entry));
  const none = Object.assign(el('button', 'btn btn-ghost', t('noPartsNeeded')), { type: 'button' });
  none.addEventListener('click', async () => {
    none.disabled = true;
    try {
      await setDoc(doc(db, 'serviceLog', entry.id), { noParts: true }, { merge: true });
    } catch (err) {
      none.disabled = false;
      showAppError(t('couldNotSave', err.message));
    }
  });
  const actions = el('div', 'match-actions');
  actions.append(pick, none);
  card.append(actions);
  return card;
}

const useRef = (id) => (id ? doc(db, 'itemUses', id) : doc(collection(db, 'itemUses')));
const correctionRef = () => doc(collection(db, 'corrections'));
const repairOf = (id) => serviceLog.find((e) => e.id === id) ?? null;
const placeOf = (use) => {
  if (!use) return null;
  const e = use.logId ? repairOf(use.logId) : null;
  if (e) return { repair: repairText(e), truck: e.vehicleName ?? unitName(e.vehicleId), date: e.date ?? null };
  return { truck: use.vehicleName ?? unitName(use.vehicleId) };
};

async function confirmUse(use) {
  try {
    await setDoc(useRef(use.id), { status: 'confirmed', checkedAt: serverTimestamp() }, { merge: true });
  } catch (err) {
    showAppError(t('couldNotSave', err.message));
  }
}

// Admin's choice for an item: a repair, a truck with no repair, or nothing
// yet. Replaces the AI's match (if any) and records the correction.
async function placeItem(item, fromUse, choice) {
  const batch = writeBatch(db);
  // Picking the same repair the AI picked just confirms it.
  if (fromUse && choice.entry && !choice.failed && fromUse.logId === choice.entry.id && choice.qty === fromUse.qty) {
    batch.set(useRef(fromUse.id), { status: 'confirmed', checkedAt: serverTimestamp() }, { merge: true });
    return batch.commit();
  }
  if (fromUse) batch.set(useRef(fromUse.id), { status: 'rejected', checkedAt: serverTimestamp() }, { merge: true });
  const e = choice.entry;
  const unitId = e?.vehicleId ?? choice.unitId;
  // A part that failed: 'defective' stays on the repair it failed on; 'returned' (for
  // credit) and 'misinstalled' (broken during install) are the shop's.
  const failed = choice.failed ? { failed: choice.failed, failedOn: todayIso() } : {};
  if (unitId) {
    const ref = useRef(null);
    const trailer = e ? e.assetType === 'trailer' : trailers.some((c) => c.id === unitId);
    batch.set(ref, {
      id: ref.id, receiptId: item.receiptId, lineId: item.lineId, qty: choice.qty, logId: e?.id ?? null,
      vehicleId: unitId, vehicleName: e?.vehicleName ?? unitName(unitId), assetType: trailer ? 'trailer' : 'truck',
      shop: false, by: 'admin', status: 'confirmed', itemText: item.text, createdAt: serverTimestamp(), ...failed,
    });
  } else if (choice.failed) {
    const ref = useRef(null);
    batch.set(ref, {
      id: ref.id, receiptId: item.receiptId, lineId: item.lineId, qty: choice.qty, logId: null, vehicleId: null,
      shop: true, by: 'admin', status: 'confirmed', itemText: item.text, createdAt: serverTimestamp(), ...failed,
    });
  }
  if (choice.shelf) {
    const ref = useRef(null);
    batch.set(ref, {
      id: ref.id, receiptId: item.receiptId, lineId: item.lineId, qty: 0, status: 'snooze', by: 'admin',
      until: new Date(Date.now() + 30 * DAY_MS).toLocaleDateString('en-CA'), itemText: item.text, createdAt: serverTimestamp(),
    });
  }
  // What the AI said and what admin said instead: the AI reads these.
  if (fromUse || choice.teach) {
    batch.set(correctionRef(), {
      type: 'match', at: new Date().toISOString(), itemText: item.text, partNumber: item.partNumber ?? null,
      vendor: item.vendor ?? null, itemDate: item.date ?? null,
      ai: fromUse ? { ...placeOf(fromUse), confidence: fromUse.confidence ?? null } : null,
      admin: choice.shelf ? { shelf: true } : choice.failed && !e ? { shop: true } : e ? { repair: repairText(e), truck: e.vehicleName ?? unitName(e.vehicleId), date: e.date } : { truck: unitName(unitId) },
    });
  }
  return batch.commit();
}

const snoozeItem = (item, fromUse) => placeItem(item, fromUse, { shelf: true, qty: 0 }).catch((err) => showAppError(t('couldNotSave', err.message)));

// Not a repair part after all: the receipt line becomes shop supplies, which
// is a reading correction (the reader called it a part).
async function shopItem(item, fromUse) {
  const r = receiptOf(item);
  if (!r) return;
  const batch = writeBatch(db);
  const lines = (r.lines ?? []).map((l, i) => ((l.id ?? `i${i}`) === item.lineId ? { ...l, id: item.lineId, kind: 'supplies', to: 'shop', vehicleId: null } : l));
  batch.set(doc(db, 'receipts', r.id), { lines }, { merge: true });
  if (fromUse) batch.set(useRef(fromUse.id), { status: 'rejected', checkedAt: serverTimestamp() }, { merge: true });
  batch.set(correctionRef(), {
    type: 'reading', at: new Date().toISOString(), vendor: r.vendor ?? null, text: item.text, partNumber: item.partNumber ?? null,
    before: { part: null, kind: item.kind, truck: item.vehicleId ? unitName(item.vehicleId) : null, qty: item.qty, price: null },
    after: { part: null, kind: 'supplies', truck: null, qty: item.qty, price: null },
  });
  if (fromUse) {
    batch.set(correctionRef(), {
      type: 'match', at: new Date().toISOString(), itemText: item.text, partNumber: item.partNumber ?? null,
      vendor: item.vendor ?? null, itemDate: item.date ?? null, ai: { ...placeOf(fromUse), confidence: fromUse.confidence ?? null }, admin: { shop: true },
    });
  }
  await batch.commit();
}

// Pick where an item went: the repairs around its date (its trucks first),
// a truck with no repair recorded, shop supplies, or still on the shelf.
function pickForItem(item, fromUse, { openFailed = false } = {}) {
  const left = item.qty - itemUses.filter((u) => itemKey(u.receiptId, u.lineId) === item.key && ['auto', 'doubt', 'confirmed'].includes(u.status) && u.id !== fromUse?.id)
    .reduce((s, u) => s + (Number(u.qty) || 0), 0);
  const body = partsDialog(item.text || t('receipt'), [item.vendor, dateText(item.date), money(item.cost ?? 0)].filter(Boolean).join(' · '));
  let qty = fromUse?.qty ?? Math.max(left, 1);
  if (left > 1) {
    const qtyPick = selectOf(Array.from({ length: Math.floor(left) }, (_, i) => [i + 1, String(i + 1)]), qty);
    qtyPick.addEventListener('change', () => { qty = Number(qtyPick.value); });
    const field = el('label', 'field');
    field.append(el('span', null, t('howMany')), qtyPick);
    body.append(field);
  }
  const done = (p) => p.then(() => $('pdlg').close()).catch((err) => showAppError(t('couldNotSave', err.message)));
  const allowed = item.vehicleId ? [item.vehicleId] : item.truckChoices ?? [];
  // The AI's pick first, then the item's trucks, then the closest dates.
  const around = serviceLog.filter((e) => isWork(e) && inWindow(item, e))
    .sort((a, b) => Number(b.id === fromUse?.logId) - Number(a.id === fromUse?.logId)
      || Number(allowed.includes(b.vehicleId)) - Number(allowed.includes(a.vehicleId))
      || Math.abs(daysBetween(item.date, a.date)) - Math.abs(daysBetween(item.date, b.date)));
  // "This part failed": returned for credit and broken during install go to
  // the shop now; defective (not returned) asks which repair it failed on.
  let failedMode = false;
  const failBox = el('div', 'fail-box');
  const failHint = el('p', 'fail-hint');
  failHint.hidden = true;
  const failBtn = (label, hint, onClick) => {
    const b = Object.assign(el('button', 'fail-choice'), { type: 'button' });
    b.append(el('strong', null, label), el('span', null, hint));
    b.addEventListener('click', onClick);
    return b;
  };
  failBox.append(
    el('div', 'section-title', t('failTitle')),
    failBtn(t('failReturned'), t('failReturnedHint'), () => done(placeItem(item, fromUse, { failed: 'returned', qty, teach: false }))),
    failBtn(t('failDefective'), t('failDefectiveHint'), () => {
      failedMode = true;
      failHint.hidden = false;
      list.classList.add('pick-failed');
      list.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }),
    failBtn(t('failInstall'), t('failInstallHint'), () => done(placeItem(item, fromUse, { failed: 'misinstalled', qty, teach: false }))),
  );
  // Work done before it was bought: the AI never picks these (a part bought
  // after the work can't usually have gone into it), but admin knows better
  // sometimes (a part taken from the shelf, then bought to replace it).
  const earlier = serviceLog.filter((e) => isWork(e) && !inWindow(item, e) && e.date && item.date && daysBetween(item.date, e.date) < 0 && daysBetween(item.date, e.date) >= -30)
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  const search = Object.assign(el('input', 'pick-search'), { type: 'search', placeholder: t('pickSearch') });
  search.setAttribute('aria-label', t('pickSearch'));
  body.append(el('div', 'section-title', t('repairsAround')), failHint, search);
  failHint.textContent = t('failPickRepair');
  if (!around.length) body.append(el('p', 'muted', t('noRepairsAround')));
  const row = (e) => {
    const b = Object.assign(el('button', `pick-row${fromUse?.logId === e.id ? ' current' : ''}`), { type: 'button' });
    b.dataset.find = `${e.vehicleName ?? unitName(e.vehicleId)} ${repairText(e)}`.toLowerCase();
    b.append(el('span', 'pick-main', repairLine(e)));
    if (fromUse?.logId === e.id) b.append(el('span', 'pick-tag', t('aiPick')));
    b.addEventListener('click', () => done(placeItem(item, fromUse, failedMode ? { entry: e, qty, failed: 'defective' } : { entry: e, qty, teach: true })));
    return b;
  };
  const list = el('div', 'pick-list');
  list.append(...around.map(row));
  body.append(list);
  const earlierList = el('div', 'pick-list pick-earlier');
  earlierList.append(...earlier.map(row));
  if (earlier.length) body.append(el('div', 'section-title', t('repairsEarlier')), el('p', 'muted pick-note', t('repairsEarlierHint')), earlierList);
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase().replace(/^t-?/, '');
    for (const b of body.querySelectorAll('.pick-list .pick-row')) b.hidden = Boolean(q) && !b.dataset.find.replace(/\bt-?/g, '').includes(q);
  });

  // Bought for a truck, but no repair was recorded for it.
  body.append(el('div', 'section-title', t('truckNoRepair')));
  const units = [...vehicles, ...trailers].filter((v) => v.name).sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  const unit = selectOf([['', t('choosePart')], ...units.map((v) => [v.id, v.name])], allowed[0] ?? '');
  const unitGo = Object.assign(el('button', 'btn btn-ghost', t('save')), { type: 'button' });
  unitGo.addEventListener('click', () => { if (unit.value) done(placeItem(item, fromUse, { unitId: unit.value, qty, teach: true })); });
  const unitRow = el('div', 'pick-unit');
  unitRow.append(unit, unitGo);
  body.append(unitRow);

  const other = el('div', 'match-actions pick-other');
  const shop = Object.assign(el('button', 'btn btn-ghost', t('shopSupplies')), { type: 'button' });
  shop.addEventListener('click', () => done(shopItem(item, fromUse)));
  const shelf = Object.assign(el('button', 'btn btn-ghost', t('stillOnShelf')), { type: 'button' });
  shelf.addEventListener('click', () => done(placeItem(item, fromUse, { shelf: true, qty: 0 })));
  other.append(shop, shelf);
  body.append(other, failBox);
  if (openFailed) failBox.scrollIntoView({ block: 'start' });
}

// Pick the parts a repair used, from the items bought around its date that
// aren't tied to anything (its truck's first).
function pickForRepair(entry) {
  const body = partsDialog(repairText(entry) || t('repair'), [entry.vehicleName ?? unitName(entry.vehicleId), dateText(entry.date)].filter(Boolean).join(' · '));
  const open = openItems(receiptItems(receipts), itemUses, { today: todayIso(), days: 120 })
    .filter((it) => inWindow(it, entry))
    .sort((a, b) => Number(b.vehicleId === entry.vehicleId) - Number(a.vehicleId === entry.vehicleId) || Math.abs(daysBetween(a.date, entry.date)) - Math.abs(daysBetween(b.date, entry.date)));
  // Parts bought up to 30 days after the work: the AI never picks these, admin can.
  const later = openItems(receiptItems(receipts), itemUses, { today: todayIso(), days: 120 })
    .filter((it) => !inWindow(it, entry) && it.date && entry.date && daysBetween(it.date, entry.date) < 0 && daysBetween(it.date, entry.date) >= -30)
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  const search = Object.assign(el('input', 'pick-search'), { type: 'search', placeholder: t('pickPartSearch') });
  search.setAttribute('aria-label', t('pickPartSearch'));
  body.append(el('div', 'section-title', t('partsAround')), search);
  if (!open.length) body.append(el('p', 'muted', t('noPartsAround')));
  const row = (it) => {
    const b = Object.assign(el('button', 'pick-row'), { type: 'button' });
    b.dataset.find = `${it.text} ${it.partNumber ?? ''} ${it.vendor ?? ''}`.toLowerCase();
    b.append(
      el('span', 'pick-main', itemLine(it, it.remaining)),
      el('span', 'pick-sub', [it.vendor, dateText(it.date), it.unitCost != null ? money(it.unitCost * it.remaining) : null, it.vehicleId ? t('boughtFor', unitName(it.vehicleId)) : null].filter(Boolean).join(' · ')),
    );
    b.addEventListener('click', () => placeItem(it, null, { entry, qty: it.remaining, teach: true })
      .then(() => $('pdlg').close()).catch((err) => showAppError(t('couldNotSave', err.message))));
    return b;
  };
  const list = el('div', 'pick-list');
  list.append(...open.map(row));
  body.append(list);
  if (later.length) {
    const laterList = el('div', 'pick-list pick-earlier');
    laterList.append(...later.map(row));
    body.append(el('div', 'section-title', t('partsLater')), el('p', 'muted pick-note', t('partsLaterHint')), laterList);
  }
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    for (const b of body.querySelectorAll('.pick-list .pick-row')) b.hidden = Boolean(q) && !b.dataset.find.includes(q);
  });
}

// What each truck cost: everything its work used, each from a receipt.
function spendBox() {
  const today = todayIso();
  const from = spendPeriod === 'month' ? `${today.slice(0, 7)}-01` : spendPeriod === 'year' ? `${today.slice(0, 4)}-01-01`
    : new Date(Date.now() - 90 * DAY_MS).toLocaleDateString('en-CA');
  const s = spending({ receipts, uses: itemUses, log: serviceLog, parts: partsList, from, to: today });
  const period = selectOf(SPEND_PERIODS.map((p) => [p, t('spendPeriods')[p]]), spendPeriod);
  period.addEventListener('change', () => { spendPeriod = period.value; renderParts(); });
  const out = [el('h3', 'shop-group parts-group', t('spentTitle')), period];
  const rows = el('div', 'buy-lines spend-lines');
  for (const u of s.units) {
    const row = el('div', 'buy-line spend-line');
    row.append(
      el('span', 'buy-text', `${unitName(u.unitId)}`),
      el('span', 'spend-split', u.unpriced ? t('noReceiptYet', u.unpriced) : ''),
      el('strong', null, money(u.total)),
    );
    rows.append(row);
  }
  if (s.units.length) out.push(rows);
  else out.push(el('p', 'muted', t('noSpendYet')));
  out.push(el('p', 'receipt-tax', t('shopCosts', money(s.shop.supplies), money(s.shop.tools))));
  if (s.open) out.push(el('p', 'receipt-tax', t('notMatchedYet', money(s.open))));
  if (s.waiting) out.push(el('p', 'receipt-tax', t('waitingLine', money(s.waiting))));
  return out;
}

// What admin tells the AI; it reads this before every receipt and match.
function aiNotesBox() {
  const box = el('div', 'ai-notes');
  const area = Object.assign(el('textarea'), { rows: 4, value: aiMemory.notes ?? '', placeholder: t('aiNotesPh') });
  const save = Object.assign(el('button', 'btn btn-ghost', t('saveNotes')), { type: 'button' });
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await setDoc(doc(db, 'meta', 'aiMemory'), { notes: area.value.trim(), updatedAt: serverTimestamp() }, { merge: true });
      save.textContent = t('notesSaved');
      setTimeout(() => { save.textContent = t('saveNotes'); save.disabled = false; }, 1500);
    } catch (err) {
      save.disabled = false;
      showAppError(t('couldNotSave', err.message));
    }
  });
  box.append(el('h3', 'shop-group parts-group', t('aiNotes')), el('p', 'parts-hint', t('aiNotesHint')), area, save);
  return [box];
}

// ---- Analytics: one truck or trailer, month by month or week by week ------------
// What it cost (everything its work used, each from a receipt),
// how far it drove (Samsara's daily odometer), and what work it had. Admin
// picks one unit or the whole fleet, and the dates (a month by week, a year by month, a range, or
// everything); each period opens to what was in it.

const AN_MODES = ['month', 'year', 'range', 'all'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const AN_KEY = 'aslog.analytics';
// Every visit opens on the whole fleet, all time; the truck, dates and
// toggle picked last time are kept for when they're chosen again.
let anSettings = (() => { try { return JSON.parse(localStorage.getItem(AN_KEY)) ?? {}; } catch { return {}; } })();
anSettings = { ...anSettings, scope: 'fleet', mode: 'all' };
const anDays = {}; // vehicleId -> odometerDaily days ({} when none)
const anLoading = new Set();
let anOpenPeriod = null; // the period card shown open

function saveAnSettings(change) {
  anSettings = { ...anSettings, ...change };
  try { localStorage.setItem(AN_KEY, JSON.stringify(anSettings)); } catch { /* not remembered */ }
  anOpenPeriod = null;
  renderAnalytics();
}

function anUnits() {
  const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
  return [
    ...vehicles.filter((v) => v.name).sort(byName).map((v) => ({ id: v.id, name: v.name, trailer: false })),
    ...trailers.filter((c) => c.name).sort(byName).map((c) => ({ id: c.id, name: c.name, trailer: true })),
  ];
}

// Samsara's daily odometer readings for a truck, loaded once.
async function loadAnDays(id) {
  if (anLoading.has(id) || id in anDays) return;
  anLoading.add(id);
  try {
    const snap = await getDoc(doc(db, 'odometerDaily', id));
    anDays[id] = snap.exists() ? snap.data().days ?? {} : {};
  } catch {
    anDays[id] = {};
  }
  anLoading.delete(id);
  renderAnalytics();
}

// Every truck's readings, for the fleet: loaded together, drawn once.
let anFleetLoading = false;
async function loadAnFleetDays(ids) {
  const missing = ids.filter((id) => !(id in anDays) && !anLoading.has(id));
  if (anFleetLoading || !missing.length) return;
  anFleetLoading = true;
  missing.forEach((id) => anLoading.add(id));
  await Promise.all(missing.map(async (id) => {
    try {
      const snap = await getDoc(doc(db, 'odometerDaily', id));
      anDays[id] = snap.exists() ? snap.data().days ?? {} : {};
    } catch {
      anDays[id] = {};
    }
    anLoading.delete(id);
  }));
  anFleetLoading = false;
  renderAnalytics();
}

// Chart ticks: a clean top value (0 / half / top) and compact money ($1.5K).
function niceTop(max) {
  if (!(max > 0)) return 100;
  const step = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map((m) => m * step).find((v) => v >= max);
}
const compactMoney = (n) => (n >= 1000 ? `$${Number((n / 1000).toFixed(n >= 10000 ? 0 : 1))}K` : `$${Math.round(n)}`);
const anPeriodName = (p, view) => (view === 'week'
  ? `Week of ${niceDate(p.from).replace(/, \d{4}$/, '')}`
  : new Date(`${p.from}T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }));
const workText = (r) => [r.service && plural(r.service, 'service'), r.repair && plural(r.repair, 'repair'), r.tires && `${fmt.format(r.tires)} tire change${r.tires === 1 ? '' : 's'}`, r.batteries && `${fmt.format(r.batteries)} battery change${r.batteries === 1 ? '' : 's'}`].filter(Boolean).join(' · ') || 'No work logged';
const costText = (r) => [
  `Parts ${money(r.parts)}`,
  r.shop ? `shop shared ${money(r.shop)}` : null,
  r.shopShare ? `shop shared (its share) ${money(r.shopShare)}` : null,
  r.unpriced ? `${fmt.format(r.unpriced)} with no receipt yet` : null,
].filter(Boolean).join(' · ');
const milesText = (r) => (r.miles == null ? null : `${fmt.format(r.miles)} mi${r.perMile != null ? ` · $${r.perMile.toFixed(2)}/mi` : ''}`);

function renderAnalytics() {
  if (currentTab() !== 'analytics') return;
  const units = anUnits();
  // The whole fleet is the dashboard, and what opens first; Tires is fleet-wide too.
  const scope = ['unit', 'tires'].includes(anSettings.scope) ? anSettings.scope : 'fleet';
  const fleet = scope !== 'unit';
  for (const b of $('an-scope').querySelectorAll('button')) {
    const on = b.dataset.scope === scope;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  $('an-unit-field').hidden = fleet;
  const unitSel = $('an-unit');
  const options = units.map((u) => [u.id, u.trailer ? `Trailer ${u.name}` : u.name]);
  if ([...unitSel.options].map((o) => o.value).join() !== options.map(([v]) => v).join()) {
    unitSel.replaceChildren(...options.map(([v, label]) => Object.assign(el('option', null, label), { value: v })));
  }
  const body = $('an-body');
  const unit = fleet ? null : units.find((u) => u.id === anSettings.unit) ?? units[0];
  if (!units.length) { body.replaceChildren(el('p', 'muted', 'No trucks yet.')); return; }
  if (unit) unitSel.value = unit.id;

  const trucks = units.filter((u) => !u.trailer).map((u) => u.id);
  let days = null;
  if (scope === 'fleet') loadAnFleetDays(trucks);
  else if (!fleet && !unit.trailer) {
    if (!(unit.id in anDays)) loadAnDays(unit.id);
    days = anDays[unit.id] ?? null;
  }
  const today = todayIso();
  const events = costEvents({ receipts, uses: itemUses, log: serviceLog });
  // The first record (the unit's or the fleet's), for "All"; the fleet's, for the years offered.
  const firstOf = (dates) => dates.filter(Boolean).sort()[0] ?? today;
  const fleetFirst = firstOf(serviceLog.map((e) => e.date));
  const first = fleet
    ? firstOf([...serviceLog.filter(workKind).map((e) => e.date), ...events.filter((ev) => ev.kind !== 'open').map((ev) => ev.date)])
    : firstOf([...serviceLog.filter((e) => e.vehicleId === unit.id && workKind(e)).map((e) => e.date), ...events.filter((ev) => ev.unitId === unit.id).map((ev) => ev.date)]);
  const choice = anChoice(today);
  renderAnDates(choice, today, fleetFirst, first, fleet);
  const { grain, periods } = periodsFor(choice, today, first);
  if (!periods.length) {
    body.replaceChildren(el('p', 'parts-empty', 'Nothing to show yet for these dates.'));
    return;
  }
  const range = { from: periods[0].from, to: periods.at(-1).to };
  if (scope === 'tires') {
    body.replaceChildren(...anTires(range));
    return;
  }
  // The fleet's costs always include the fleet-wide ones; a truck's share of
  // them can be left out.
  const includeShop = fleet || !anSettings.excludeShare;
  const months = trendMonths({ grain, periods, to: range.to });
  // Cards and chart columns are the same periods when the dates are months.
  const sameAsCards = months === periods;
  if (fleet) {
    const daysById = Object.fromEntries(trucks.filter((id) => id in anDays).map((id) => [id, anDays[id]]));
    const { rows, totals, byUnit } = fleetBreakdown({ units, periods, events, log: serviceLog, daysById, includeShop });
    const trend = sameAsCards ? rows : fleetBreakdown({ units, periods: months, events, log: serviceLog, daysById, includeShop }).rows;
    const loading = trucks.some((id) => !(id in anDays));
    anTrackedPerMile(totals, rows, events);
    const open = unmatchedItems(events, range.from, range.to);
    const pinned = includeShop ? [{ id: 'shop', label: 'Shop shared', amount: totals.shop, color: 'var(--an-fleetwide)' }] : [];
    const slices = pieSlices(byUnit.map((u) => ({ id: u.id, label: u.trailer ? `Trailer ${u.name}` : u.name, amount: u.total })), { max: 8, pinned });
    let slot = 0;
    for (const sl of slices) sl.color ??= sl.other ? 'var(--an-other)' : `var(--cat-${(slot += 1)})`;
    // Fleet-wide first (from 12 o'clock), the trucks biggest first, "others" last.
    slices.sort((a, b) => (b.id === 'shop') - (a.id === 'shop'));
    const pie = anDonut(slices, totals.total, (sl) => (sl.id === 'shop' || sl.other ? null : saveAnSettings({ scope: 'unit', unit: sl.id })));
    const kinds = anKinds(spendByKind({ events, log: serviceLog, ...range, includeShop }));
    const unitsPanel = el('section', 'an-panel');
    unitsPanel.append(...anFleetUnits(byUnit, loading));
    body.replaceChildren(
      anTiles(totals, null, { loading, open }),
      anGrid(pie, kinds),
      anTrend(trend, { range, includeShop, fleet: true, clickable: sameAsCards }),
      anGrid(unitsPanel, anUnmatched(open)),
      ...anCards(rows, null, grain, events),
    );
    return;
  }
  // A truck's share of the fleet-wide costs: shop supplies and tools split
  // evenly by the trucks, kept apart from its own costs.
  const share = includeShop && !unit.trailer;
  const withShare = ({ rows, totals }, ps) => {
    if (!share) return { rows, totals };
    const shares = shopShare({ periods: ps, events, trucks: trucks.length });
    rows.forEach((r, i) => {
      Object.assign(r, { shopShare: shares[i].share, shopTotal: shares[i].shop, trucks: shares[i].trucks });
      r.total = Math.round((r.parts + r.shopShare) * 100) / 100;
      r.perMile = r.miles ? Math.round((r.total / r.miles) * 100) / 100 : null;
    });
    totals.shopShare = Math.round(rows.reduce((s, r) => s + r.shopShare, 0) * 100) / 100;
    totals.total = Math.round((totals.parts + totals.shopShare) * 100) / 100;
    totals.perMile = totals.miles ? Math.round((totals.total / totals.miles) * 100) / 100 : null;
    return { rows, totals };
  };
  const { rows, totals } = withShare(unitBreakdown({ unitId: unit.id, periods, events, log: serviceLog, days }), periods);
  anTrackedPerMile(totals, rows, events);
  const trend = sameAsCards ? rows : withShare(unitBreakdown({ unitId: unit.id, periods: months, events, log: serviceLog, days }), months).rows;
  const kindRows = spendByKind({ events, log: serviceLog, ...range, unitId: unit.id });
  if (totals.shopShare) kindRows.push({ key: 'share', label: 'Shop shared (its share)', amount: totals.shopShare });
  kindRows.sort((a, b) => b.amount - a.amount);
  body.replaceChildren(
    anShareToggle(trucks.length, unit.trailer),
    anTiles(totals, unit),
    anGrid(anTrend(trend, { range, includeShop: share, fleet: false, clickable: sameAsCards }), anKinds(kindRows)),
    ...anReceipts(unit, range, events),
    ...anCards(rows, unit, grain, events),
  );
}

// Receipts only started being read on a certain day: miles from before that
// would make the cost per mile look like nothing. So it's the cost over the
// miles of the periods since the first receipt (totals.perMileSince says when).
function anTrackedPerMile(totals, rows, events) {
  const first = events.filter((ev) => ev.receiptId && ev.date).map((ev) => ev.date).sort()[0];
  if (!first || totals.miles == null || rows[0].to >= first) return;
  const tracked = rows.filter((r) => r.to >= first);
  const miles = tracked.reduce((sum, r) => sum + (r.miles ?? 0), 0);
  totals.perMile = miles ? Math.round((totals.total / miles) * 100) / 100 : null;
  totals.perMileSince = tracked[0]?.from ?? first;
}

// A truck's even share of the fleet-wide costs (shop supplies and tools)
// counts unless this is checked. (The whole fleet always counts them.)
function anShareToggle(truckCount, hidden = false) {
  const label = el('label', 'an-share');
  const box = Object.assign(el('input'), { type: 'checkbox', id: 'an-exclude-share', checked: Boolean(anSettings.excludeShare) });
  box.addEventListener('change', () => saveAnSettings({ excludeShare: box.checked }));
  label.append(box, el('span', null, 'Exclude share of shop shared expenses'),
    el('span', 'an-share-note', `Shop supplies and tools ÷ ${fmt.format(truckCount)} trucks`));
  label.hidden = hidden;
  return label;
}

// ---- Analytics → Tires: every tire bought in the dates, fleet-wide ---------------
// What was spent, which truck or trailer each tire went on (and where), each
// tire receipt split by where its tires went, the tires still on hand, and
// every tire in one table. The dates are when the tires were bought.
const anTireOpen = new Set(); // units shown open in "Spent on tires by truck"
let anTireFilter = 'all'; // the "Every tire" table: 'all', a unit id, or 'onhand'
const tireUnitLabel = (u) => (u.trailer ? `Trl ${u.name}` : u.name);
const shortDay = (iso) => (iso ? rpDate(iso, { month: 'short', day: 'numeric' }) : '—');
const typesText = (types) => Object.entries(types).map(([k, n]) => `${fmt.format(n)} ${k}`).join(', ');
const posTags = (positions) => {
  const box = el('span', 'tr-positions');
  for (const p of positions) box.append(el('span', 'tr-pos', p));
  return box;
};
function seeReceiptChip(receiptId, context) {
  const r = receipts.find((x) => x.id === receiptId);
  const b = Object.assign(el('button', 'rc-chip'), { type: 'button', disabled: !r });
  b.innerHTML = RECEIPT_ICON;
  b.append(document.createTextNode(r ? t('seeReceipt') : 'Receipt removed'));
  if (r) b.addEventListener('click', () => showReceiptPhoto(r, { context }));
  return b;
}

function anTires(range) {
  const nameOf = (id) => {
    const v = vehicles.find((x) => x.id === id);
    if (v) return { name: v.name, trailer: false };
    const c = trailers.find((x) => x.id === id);
    return c ? { name: c.name, trailer: true } : null;
  };
  const rep = tireReport({ receipts, uses: itemUses, log: serviceLog, ...range, nameOf });
  const t2 = rep.totals;
  // Colors follow the units, biggest spend first; past six they're gray.
  const color = new Map(rep.units.map((u, i) => [u.unitId, i < 6 ? `var(--cat-${i + 1})` : 'var(--an-other)']));
  const tiles = el('div', 'an-tiles');
  const tile = (label, value, note) => {
    const x = el('div', 'an-tile');
    x.append(el('span', 'an-tile-label', label), el('span', 'an-tile-value', value));
    if (note) x.append(el('span', 'an-tile-note', note));
    return x;
  };
  const where = [t2.trucks && plural(t2.trucks, 'truck'), t2.trailers && plural(t2.trailers, 'trailer')].filter(Boolean).join(' and ');
  tiles.append(
    tile('Spent on tires', money(t2.spent), `${plural(t2.receiptCount, 'receipt')} · fees and tax included`),
    tile('Tires bought', fmt.format(t2.bought), t2.average != null ? `${money(t2.average)} a tire on average` : null),
    tile('Installed', fmt.format(t2.installed), t2.installed ? `on ${where} · ${money(t2.installedAmount)}` : 'None yet'),
    tile('On hand', fmt.format(t2.onHand), t2.onHand ? `${typesText(t2.onHandTypes)} · ${money(t2.onHandAmount)} waiting for a tire change` : 'Every tire is on a unit'),
  );
  if (!t2.bought) return [tiles, el('p', 'parts-empty', 'No tires were bought in these dates.')];

  // By truck: the units that got tires, biggest spend first; each opens to its tire changes.
  const unitsPanel = el('section', 'an-panel');
  unitsPanel.append(el('h3', 'an-title', 'Spent on tires by truck'));
  const list = el('div', 'tr-units');
  const top = Math.max(...rep.units.map((u) => u.total), t2.onHandAmount, 0);
  const unitRow = (key, name, total, note, barColor, installs) => {
    const row = el('div', 'tr-unit');
    const open = anTireOpen.has(key);
    const head = Object.assign(el('button', 'tr-unit-head'), { type: 'button' });
    head.setAttribute('aria-expanded', String(open));
    const track = el('span', 'tr-unit-track');
    const bar = el('span', `tr-unit-bar${barColor ? '' : ' tr-hatch'}`);
    bar.style.width = `${top ? Math.max((total / top) * 100, 2) : 0}%`;
    if (barColor) bar.style.background = barColor;
    track.append(bar);
    head.append(el('span', `tr-unit-name${barColor ? '' : ' muted'}`, name), track, el('span', 'tr-unit-total', money(total)), el('span', 'tr-chev', open ? '▾' : '▸'), el('span', 'tr-unit-note', note));
    head.addEventListener('click', () => { if (open) anTireOpen.delete(key); else anTireOpen.add(key); renderAnalytics(); });
    row.append(head);
    if (open) {
      const body = el('div', 'tr-unit-body');
      for (const x of installs) {
        const line = el('div', 'tr-line');
        line.append(el('span', null, x.date ? shortDay(x.date) : '—'), x.positions.length ? posTags(x.positions) : el('span', 'muted', `${fmt.format(x.qty)} × ${x.what ?? 'tire'}`),
          receiptChip(x.receiptId, `${fmt.format(x.qty)} tire${x.qty === 1 ? '' : 's'} → ${name}`), el('strong', null, money(x.amount)));
        body.append(line);
      }
      row.append(body);
    }
    return row;
  };
  for (const u of rep.units) {
    const note = [plural(u.tires, 'tire'), typesText(u.types), plural(u.receiptCount, 'receipt')].filter(Boolean).join(' · ');
    list.append(unitRow(u.unitId, tireUnitLabel(u), u.total, note, color.get(u.unitId), u.installs));
  }
  if (t2.onHand) {
    const waiting = rep.tires.filter((x) => !x.unitId).map((x) => ({ date: null, positions: [], qty: x.qty, what: x.text, amount: x.amount, receiptId: x.receiptId }));
    list.append(unitRow('onhand', 'On hand', t2.onHandAmount, `${plural(t2.onHand, 'tire')} bought, not installed yet`, null, waiting));
  }
  unitsPanel.append(list);

  // The receipts, each split by where its tires went.
  const recPanel = el('section', 'an-panel');
  recPanel.append(el('h3', 'an-title', `Tire receipts · ${fmt.format(rep.receipts.length)}`));
  const recList = el('div', 'tr-receipts');
  for (const r of rep.receipts) {
    const box = el('div', 'tr-receipt');
    const head = el('div', 'tr-receipt-head');
    const kept = r.keptFor ? `unit kept: ${nameOf(r.keptFor)?.name ?? r.keptFor}` : r.unitOnReceipt ? `receipt said ${r.unitOnReceipt} (ignored)` : null;
    head.append(el('span', 'tr-receipt-vendor', r.vendor || t('receipt')), el('span', 'tr-receipt-total', money(r.amount)),
      el('span', 'tr-receipt-meta', [shortDay(r.date), r.invoiceNumber ? `Inv ${r.invoiceNumber}` : null, r.what.join(', '), kept].filter(Boolean).join(' · ')));
    const split = el('div', 'tr-split');
    const legend = el('div', 'tr-split-legend');
    for (const s of r.splits) {
      const seg = el('span', 'tr-seg', `${tireUnitLabel(s)} × ${fmt.format(s.qty)}`);
      seg.style.flex = String(s.qty);
      seg.style.background = color.get(s.unitId);
      seg.title = `${tireUnitLabel(s)}: ${fmt.format(s.qty)} tire${s.qty === 1 ? '' : 's'}, ${money(s.amount)}`;
      split.append(seg);
      const item = el('span');
      item.append(el('b', null, tireUnitLabel(s)), document.createTextNode(` ${[s.positions.join(' '), shortDay(s.date), money(s.amount)].filter(Boolean).join(' · ')}`));
      legend.append(item);
    }
    if (r.onHand.qty) {
      const seg = el('span', 'tr-seg tr-hatch', `On hand × ${fmt.format(r.onHand.qty)}`);
      seg.style.flex = String(r.onHand.qty);
      split.append(seg);
      const item = el('span');
      item.append(el('b', null, 'On hand'), document.createTextNode(` ${fmt.format(r.onHand.qty)} · ${money(r.onHand.amount)}`));
      legend.append(item);
    }
    const actions = el('div', 'tr-receipt-actions');
    actions.append(seeReceiptChip(r.receiptId, `Tires · ${r.vendor}`));
    box.append(head, split, legend, actions);
    recList.append(box);
  }
  recPanel.append(recList);

  // Every tire, newest first, with a filter by unit.
  const tablePanel = el('section', 'an-panel tr-every');
  const tableHead = el('div', 'an-chart-head');
  const filters = el('div', 'tr-filters');
  const chip = (key, label) => {
    const b = Object.assign(el('button', `tr-filter${anTireFilter === key ? ' on' : ''}`, label), { type: 'button' });
    b.setAttribute('aria-pressed', String(anTireFilter === key));
    b.addEventListener('click', () => { anTireFilter = key; renderAnalytics(); });
    return b;
  };
  if (anTireFilter !== 'all' && anTireFilter !== 'onhand' && !rep.units.some((u) => u.unitId === anTireFilter)) anTireFilter = 'all';
  filters.append(chip('all', `All ${fmt.format(t2.bought)}`), ...rep.units.map((u) => chip(u.unitId, tireUnitLabel(u))));
  if (t2.onHand) filters.append(chip('onhand', 'On hand'));
  tableHead.append(el('h3', 'an-title', 'Every tire'), filters);
  const table = el('table', 'tr-table');
  const thead = el('thead');
  const hr = el('tr');
  for (const [label, cls] of [['Installed'], ['Unit'], ['Position'], ['Tire', 'hide-sm'], ['Receipt'], ['Cost', 'num']]) hr.append(el('th', cls ?? null, label));
  thead.append(hr);
  const tbody = el('tbody');
  const shown = rep.tires.filter((x) => anTireFilter === 'all' || (anTireFilter === 'onhand' ? !x.unitId : x.unitId === anTireFilter));
  for (const x of shown) {
    const tr = el('tr', x.unitId ? null : 'onhand');
    const unitCell = el('td');
    if (x.unitId) {
      const sw = el('span', 'sw');
      sw.style.background = color.get(x.unitId);
      unitCell.append(sw, document.createTextNode(tireUnitLabel(x)));
    } else unitCell.textContent = 'On hand';
    const posCell = el('td');
    posCell.append(x.positions.length ? posTags(x.positions) : document.createTextNode('—'));
    const recCell = el('td');
    recCell.append(receiptChip(x.receiptId, `${x.text}${x.unitId ? ` → ${tireUnitLabel(x)}` : ' · on hand'}`));
    tr.append(el('td', null, x.date ? shortDay(x.date) : '—'), unitCell, posCell, el('td', 'hide-sm', `${x.text}${x.qty > 1 ? ` × ${fmt.format(x.qty)}` : ''}`), recCell, el('td', 'num', money(x.amount)));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  const wrap = el('div', 'tr-table-wrap');
  wrap.append(table);
  tablePanel.append(tableHead, wrap);
  return [tiles, anGrid(unitsPanel, recPanel), tablePanel];
}

// Two panels side by side (one under the other on a phone).
function anGrid(...panels) {
  const grid = el('div', 'an-grid2');
  grid.append(...panels);
  return grid;
}

const anPct = (n, total) => {
  if (!total) return '';
  const p = (n / total) * 100;
  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
};

// Spent by truck: a donut, fleet-wide costs first, the biggest trucks, the
// rest folded into "others". The legend names every slice with its amount;
// hover or focus a slice or a row to see it in the middle, tap a truck to
// see it alone.
function anDonut(slices, total, onPick) {
  const wrap = el('section', 'an-panel an-pie');
  wrap.append(el('h3', 'an-title', 'Spent by truck'));
  if (!slices.length || !(total > 0)) {
    wrap.append(el('p', 'muted', 'No costs for these dates.'));
    return wrap;
  }
  const NS = 'http://www.w3.org/2000/svg';
  const box = el('div', 'an-pie-box');
  const ring = el('div', 'an-pie-ring');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 200 200');
  svg.setAttribute('class', 'an-donut');
  svg.setAttribute('aria-hidden', 'true');
  const center = el('div', 'an-pie-center');
  const legend = el('div', 'an-legend');
  const R = 96;
  const r = 62;
  const pt = (rad, a) => `${(100 + rad * Math.cos(a)).toFixed(3)} ${(100 + rad * Math.sin(a)).toFixed(3)}`;
  const arc = (a0, a1) => {
    const large = a1 - a0 > Math.PI ? 1 : 0;
    return `M ${pt(R, a0)} A ${R} ${R} 0 ${large} 1 ${pt(R, a1)} L ${pt(r, a1)} A ${r} ${r} 0 ${large} 0 ${pt(r, a0)} Z`;
  };
  const showCenter = (sl) => center.replaceChildren(
    el('strong', null, money(sl ? sl.amount : total)),
    el('span', null, sl ? `${sl.label} · ${anPct(sl.amount, total)}` : 'Total spent'),
  );
  const paths = [];
  const rows = [];
  const focus = (i) => {
    paths.forEach((p, j) => p.classList.toggle('dim', i != null && j !== i));
    rows.forEach((row, j) => row.classList.toggle('on', j === i));
    showCenter(i == null ? null : slices[i]);
  };
  let a0 = -Math.PI / 2;
  slices.forEach((sl, i) => {
    const frac = sl.amount / total;
    const a1 = a0 + frac * 2 * Math.PI;
    const path = document.createElementNS(NS, 'path');
    // A slice that's the whole ring is drawn as two halves.
    path.setAttribute('d', frac > 0.9999 ? `${arc(-Math.PI / 2, Math.PI / 2)} ${arc(Math.PI / 2, (3 * Math.PI) / 2)}` : arc(a0, a1));
    path.setAttribute('fill', sl.color);
    path.setAttribute('class', 'an-slice');
    path.addEventListener('pointerenter', () => focus(i));
    path.addEventListener('pointerleave', () => focus(null));
    if (onPick && sl.id !== 'shop' && !sl.other) path.addEventListener('click', () => onPick(sl));
    svg.append(path);
    paths.push(path);
    a0 = a1;

    const pickable = sl.id !== 'shop' && !sl.other;
    const row = el(pickable ? 'button' : 'div', 'an-legend-row');
    if (pickable) {
      row.type = 'button';
      row.setAttribute('aria-label', `${sl.label}: ${money(sl.amount)}, ${anPct(sl.amount, total)}. Show only ${sl.label}`);
      row.addEventListener('click', () => onPick(sl));
    }
    const swatch = el('span', 'an-swatch');
    swatch.style.background = sl.color;
    row.append(swatch, el('span', 'an-legend-name', sl.label), el('span', 'an-legend-amount', money(sl.amount)), el('span', 'an-legend-pct', anPct(sl.amount, total)));
    row.addEventListener('pointerenter', () => focus(i));
    row.addEventListener('pointerleave', () => focus(null));
    row.addEventListener('focus', () => focus(i));
    row.addEventListener('blur', () => focus(null));
    legend.append(row);
    rows.push(row);
  });
  showCenter(null);
  ring.append(svg, center);
  box.append(ring, legend);
  wrap.append(box);
  return wrap;
}

// Where the money went: one bar per kind of work (and the shop's supplies
// and tools), biggest first, each with its amount and share of the total.
function anKinds(kinds) {
  const wrap = el('section', 'an-panel');
  const total = Math.round(kinds.reduce((s, k) => s + k.amount, 0) * 100) / 100;
  const head = el('div', 'an-chart-head');
  head.append(el('h3', 'an-title', 'Where it went'));
  if (total) head.append(el('span', 'an-kinds-total', money(total)));
  wrap.append(head);
  if (!kinds.length) {
    wrap.append(el('p', 'muted', 'No costs for these dates.'));
    return wrap;
  }
  const top = Math.max(...kinds.map((k) => k.amount));
  const list = el('div', 'an-kinds');
  for (const k of kinds) {
    const row = el('div', 'an-kind');
    const track = el('span', 'an-kind-track');
    const bar = el('span', 'an-kind-bar');
    bar.style.width = `${(k.amount / top) * 100}%`;
    track.append(bar);
    row.append(el('span', 'an-kind-name', k.label), el('span', 'an-kind-amount', money(k.amount)), track, el('span', 'an-kind-pct', anPct(k.amount, total)));
    list.append(row);
  }
  wrap.append(list);
  return wrap;
}

// Receipt items bought in the dates that no work or shop use explains yet:
// money spent that isn't in any truck's cost. Biggest first, each with its
// receipt.
function anUnmatched(open) {
  const wrap = el('section', 'an-panel');
  wrap.append(el('h3', 'an-title', 'Unmatched receipt items'));
  const head = el('div', 'an-open-head');
  head.append(el('strong', 'an-open-total', money(open.total)),
    el('span', 'an-open-note', open.count ? `${plural(open.count, 'item')} bought in these dates, not tied to any work yet` : 'Everything bought in these dates is tied to work or the shop'));
  wrap.append(head);
  const SHOWN = 6;
  const list = el('div', 'an-open-list');
  for (const ev of open.items.slice(0, SHOWN)) {
    const row = el('div', 'an-open-row');
    const text = el('span', 'an-open-text');
    text.append(el('span', 'an-open-name', anCostName(ev)));
    row.append(text, el('strong', 'an-row-amount', money(ev.amount)), receiptChip(ev.receiptId, `${anCostName(ev)} · not tied to work`));
    list.append(row);
  }
  if (open.count) wrap.append(list);
  if (open.count > SHOWN) wrap.append(el('p', 'an-open-more', `and ${plural(open.count - SHOWN, 'more item')}`));
  return wrap;
}

// The receipts behind a unit's costs in the dates: one row each, with what
// this unit took from it; each opens the photo.
function anReceipts(unit, range, events) {
  const mine = events.filter((ev) => ev.unitId === unit.id && ev.kind === 'parts' && ev.receiptId && ev.date >= range.from && ev.date <= range.to);
  const byReceipt = new Map();
  for (const ev of mine) {
    const x = byReceipt.get(ev.receiptId) ?? { receiptId: ev.receiptId, amount: 0, lines: [] };
    x.amount += ev.amount;
    x.lines.push(ev);
    byReceipt.set(ev.receiptId, x);
  }
  const unpriced = events.filter((ev) => ev.unitId === unit.id && ev.kind === 'unpriced' && ev.date >= range.from && ev.date <= range.to);
  if (!byReceipt.size && !unpriced.length) return [];
  const list = el('div', 'an-receipts');
  for (const x of [...byReceipt.values()].sort((a, b) => b.amount - a.amount)) {
    const what = x.lines.map((ev) => anCostName(ev)).join(', ');
    const row = el('div', 'an-receipt');
    row.append(receiptChip(x.receiptId, `${what} → ${unit.name}`), el('span', 'an-receipt-what', what), el('strong', 'an-row-amount', money(x.amount)));
    list.append(row);
  }
  for (const ev of unpriced) {
    const row = el('div', 'an-receipt an-receipt-none');
    row.append(el('span', 'rc-chip rc-none', 'No receipt yet'), el('span', 'an-receipt-what', `${anCostName(ev)} · ${dateText(ev.date)}`), el('span', 'an-row-amount', '—'));
    list.append(row);
  }
  const title = `Receipts behind ${money(mine.reduce((s, ev) => s + ev.amount, 0))}`;
  return [el('h3', 'an-title', title), list];
}

// "4 × Battery", "Brake drum DB1655B".
const FAILED_LABEL = { defective: 'failed part', returned: 'returned for credit', misinstalled: 'broken during install', nocredit: 'returned, no credit' };
const anCostName = (ev) => {
  const name = ev.part ? partById(ev.part)?.name ?? ev.part : ev.text || t('receipt');
  const shown = ev.qty && (ev.part || ev.qty !== 1) ? `${qtyText(ev.qty)} × ${name}` : name;
  if (ev.failed) return `${shown} (${FAILED_LABEL[ev.failed] ?? 'failed'})`;
  return ev.aged ? `${shown} (not matched in 90 days)` : shown;
};

// The fleet's trucks and trailers for the dates, biggest spend first; tap one
// to see it by itself. Units with no costs wait behind a button.
let anShowIdle = false;
function anFleetUnits(byUnit, loading) {
  const busy = byUnit.filter((u) => u.total);
  const idle = byUnit.filter((u) => !u.total);
  const top = Math.max(...busy.map((u) => u.total), 0);
  const list = el('div', 'an-units');
  const row = (u) => {
    const b = el('button', 'an-unit');
    b.type = 'button';
    const track = el('span', 'an-unit-track');
    const bar = el('span', 'an-unit-bar');
    bar.style.width = `${top ? (u.total / top) * 100 : 0}%`;
    if (u.total) track.append(bar);
    const miles = u.trailer || u.miles == null ? (loading && !u.trailer ? 'miles loading…' : null) : `${fmt.format(u.miles)} mi${u.perMile != null ? ` · $${u.perMile.toFixed(2)}/mi` : ''}`;
    b.append(el('span', 'an-unit-name', u.trailer ? `Trailer ${u.name}` : u.name), track, el('span', 'an-unit-total', money(u.total)),
      el('span', 'an-unit-note', [miles, workText(u)].filter(Boolean).join(' · ')));
    b.setAttribute('aria-label', `${u.name}: ${money(u.total)}. Show only ${u.name}`);
    b.addEventListener('click', () => saveAnSettings({ scope: 'unit', unit: u.id }));
    return b;
  };
  list.append(...busy.map(row));
  if (!busy.length) list.append(el('p', 'muted', 'No costs for these dates.'));
  const out = [el('h3', 'an-title', 'All trucks and trailers'), list];
  if (idle.length) {
    if (anShowIdle) list.append(...idle.map(row));
    const more = Object.assign(el('button', 'btn btn-ghost an-more', anShowIdle ? 'Hide units with no costs' : `${plural(idle.length, 'more unit')} with no costs`), { type: 'button' });
    more.addEventListener('click', () => { anShowIdle = !anShowIdle; renderAnalytics(); });
    out.push(more);
  }
  return out;
}

// The date choice, with defaults: all time; for the others, this month,
// this year, the last 90 days.
function anChoice(today) {
  const mode = AN_MODES.includes(anSettings.mode) ? anSettings.mode : 'all';
  return {
    mode,
    month: /^\d{4}-\d{2}$/.test(anSettings.month ?? '') ? anSettings.month : today.slice(0, 7),
    year: /^\d{4}$/.test(anSettings.year ?? '') ? anSettings.year : today.slice(0, 4),
    from: anSettings.from || new Date(Date.now() - 90 * DAY_MS).toLocaleDateString('en-CA'),
    to: anSettings.to || today,
  };
}

// Month / Year / Range / All, and under it what that choice needs.
function renderAnDates(choice, today, fleetFirst, first, fleet) {
  for (const b of $('an-modes').querySelectorAll('button')) {
    const on = b.dataset.mode === choice.mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  const years = [];
  for (let y = Number(today.slice(0, 4)); y >= Number(fleetFirst.slice(0, 4)); y -= 1) years.push(String(y));
  const yearSel = (value, onPick) => {
    const sel = selectOf(years.map((y) => [y, y]), years.includes(value) ? value : years[0]);
    sel.setAttribute('aria-label', 'Year');
    sel.addEventListener('change', () => onPick(sel.value));
    return sel;
  };
  const pick = $('an-pick');
  if (choice.mode === 'month') {
    const [y, m] = choice.month.split('-');
    const month = selectOf(MONTH_NAMES.map((name, i) => [String(i + 1).padStart(2, '0'), name]), m);
    month.setAttribute('aria-label', 'Month');
    month.addEventListener('change', () => saveAnSettings({ month: `${y}-${month.value}` }));
    pick.replaceChildren(month, yearSel(y, (year) => saveAnSettings({ month: `${year}-${m}` })));
  } else if (choice.mode === 'year') {
    pick.replaceChildren(yearSel(choice.year, (year) => saveAnSettings({ year })));
  } else if (choice.mode === 'range') {
    pick.replaceChildren(rangePicker(choice, today));
  } else {
    pick.replaceChildren(el('p', 'an-since', `Since ${niceDate(first)}, the first record for ${fleet ? 'the fleet' : 'this unit'}`));
  }
}

// Range dates the way a plane ticket picks them: one bar (From | To); tap it
// and a calendar opens, two months side by side (one on a phone). Tap the
// first day, then the last, and the days between fill in. Quick picks cover
// the usual spans. The picking survives a redraw of the page (Samsara
// readings arriving), so it lives outside the picker.
let anRange = null; // { pickEnd, start, end, hover, view } while the calendar is open
const rpIso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const addMonths = (month, n) => { const [y, m] = month.split('-').map(Number); return rpIso(y, m - 1 + n, 1).slice(0, 7); };
const rpDate = (iso, opts) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', opts);
const rpDays = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS) + 1;

function rangePicker(choice, today) {
  const box = el('div', 'rp');
  const months = () => (window.matchMedia('(min-width: 720px)').matches ? 2 : 1);
  // From: the next tap starts a new range. To: it moves the last day.
  const openAt = (pickEnd) => {
    anRange = { pickEnd, start: choice.from, end: choice.to, hover: null, view: addMonths(choice.to.slice(0, 7), 1 - months()) };
    draw();
  };
  const close = () => { anRange = null; draw(); };
  const apply = (from, to) => { anRange = null; saveAnSettings({ from, to }); };

  // The bar: From | To, and how many days.
  const half = (label, iso, pickEnd) => {
    const b = Object.assign(el('button', 'rp-half'), { type: 'button' });
    const on = anRange && anRange.pickEnd === pickEnd;
    b.classList.toggle('on', Boolean(on));
    b.setAttribute('aria-expanded', String(Boolean(anRange)));
    b.append(el('span', 'rp-label', label), el('span', 'rp-date', iso ? rpDate(iso, { month: 'short', day: 'numeric', year: 'numeric' }) : 'Pick a day'),
      el('span', 'rp-week', iso ? rpDate(iso, { weekday: 'long' }) : ' '));
    b.addEventListener('click', () => (anRange && anRange.pickEnd === pickEnd ? close() : openAt(pickEnd)));
    return b;
  };

  function draw() {
    const r = anRange;
    const from = r ? r.start : choice.from;
    const to = r ? r.end : choice.to;
    const bar = el('div', 'rp-bar');
    bar.append(half('From', from, false), el('span', 'rp-arrow', '→'), half('To', to, true));
    box.replaceChildren(bar);
    if (!r) return;

    const panel = el('div', 'rp-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Pick the dates');
    const quick = el('div', 'rp-quick');
    const y = today.slice(0, 4);
    const ago = (n) => new Date(Date.parse(`${today}T12:00:00`) - n * DAY_MS).toLocaleDateString('en-CA');
    for (const [label, a, b] of [
      ['Last 30 days', ago(29), today], ['Last 90 days', ago(89), today],
      ['This year', `${y}-01-01`, today], ['Last year', `${y - 1}-01-01`, `${y - 1}-12-31`],
    ]) {
      const q = Object.assign(el('button', `rp-chip${a === choice.from && b === choice.to ? ' on' : ''}`, label), { type: 'button' });
      q.addEventListener('click', () => apply(a, b));
      quick.append(q);
    }

    const head = el('div', 'rp-head');
    const nav = (text, label, n, disabled) => {
      const b = Object.assign(el('button', 'rp-nav', text), { type: 'button', disabled });
      b.setAttribute('aria-label', label);
      b.addEventListener('click', () => { r.view = addMonths(r.view, n); draw(); });
      return b;
    };
    const count = months();
    const last = addMonths(r.view, count - 1);
    const grids = el('div', 'rp-months');
    for (let i = 0; i < count; i += 1) grids.append(monthGrid(addMonths(r.view, i)));
    head.append(nav('‹', 'Earlier months', -1, false), nav('›', 'Later months', 1, last >= today.slice(0, 7)));

    const foot = el('div', 'rp-foot');
    const hint = [r.pickEnd ? 'Tap the last day' : 'Tap the first day', r.start && r.end ? plural(rpDays(r.start, r.end), 'day') : null].filter(Boolean).join(' · ');
    const cancel = Object.assign(el('button', 'btn btn-ghost rp-cancel', 'Cancel'), { type: 'button' });
    cancel.addEventListener('click', close);
    foot.append(el('span', 'rp-hint', hint), cancel);

    panel.append(quick, head, grids, foot);
    box.append(panel);
    paint();
  }

  // One month: weekday letters, then the days, Sunday first.
  function monthGrid(month) {
    const [yy, mm] = month.split('-').map(Number);
    const wrap = el('div', 'rp-month');
    wrap.append(el('div', 'rp-month-name', rpDate(`${month}-01`, { month: 'long', year: 'numeric' })));
    const grid = el('div', 'rp-grid');
    for (const d of ['S', 'M', 'T', 'W', 'T', 'F', 'S']) grid.append(el('span', 'rp-dow', d));
    const lead = new Date(Date.UTC(yy, mm - 1, 1)).getUTCDay();
    for (let i = 0; i < lead; i += 1) grid.append(el('span', 'rp-blank'));
    const days = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    for (let d = 1; d <= days; d += 1) {
      const iso = rpIso(yy, mm - 1, d);
      const b = Object.assign(el('button', 'rp-day', String(d)), { type: 'button', disabled: iso > today });
      b.dataset.date = iso;
      b.setAttribute('aria-label', rpDate(iso, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }));
      if (iso === today) b.classList.add('today');
      b.addEventListener('click', () => tap(iso));
      b.addEventListener('mouseenter', () => { if (anRange?.pickEnd) { anRange.hover = iso; paint(); } });
      grid.append(b);
    }
    grid.addEventListener('mouseleave', () => { if (anRange) { anRange.hover = null; paint(); } });
    wrap.append(grid);
    return wrap;
  }

  function tap(iso) {
    const r = anRange;
    if (!r.pickEnd) {
      r.start = iso; r.end = null; r.pickEnd = true;
    } else if (iso < r.start) {
      r.start = iso;
    } else {
      return apply(r.start, iso);
    }
    draw();
  }

  // The chosen days: both ends filled, the days between shaded.
  function paint() {
    const r = anRange;
    if (!r) return;
    const a = r.start;
    const hovering = r.pickEnd && r.hover && r.hover >= a;
    const b = hovering ? r.hover : r.end;
    for (const day of box.querySelectorAll('.rp-day')) {
      const iso = day.dataset.date;
      day.classList.toggle('start', iso === a);
      day.classList.toggle('end', Boolean(b) && iso === b);
      day.classList.toggle('between', Boolean(a && b) && iso > a && iso < b);
      day.classList.toggle('preview', Boolean(hovering));
      day.classList.toggle('solo', iso === a && !b);
      day.setAttribute('aria-pressed', String(iso === a || iso === b));
    }
  }

  draw();
  return box;
}

// A tap outside the calendar, or Escape, closes it without changing the dates.
document.addEventListener('pointerdown', (e) => {
  if (anRange && !e.target.closest('.rp')) { anRange = null; renderAnalytics(); }
});
document.addEventListener('keydown', (e) => {
  if (anRange && e.key === 'Escape') { anRange = null; renderAnalytics(); }
});

// The totals for the whole range: spent, miles, cost per mile, work. With no
// unit, the fleet's (miles from every truck with readings).
function anTiles(totals, unit, { loading = false, open = null } = {}) {
  const tiles = el('div', 'an-tiles');
  const tile = (label, value, note) => {
    const t2 = el('div', 'an-tile');
    t2.append(el('span', 'an-tile-label', label), el('span', 'an-tile-value', value));
    if (note) t2.append(el('span', 'an-tile-note', note));
    return t2;
  };
  tiles.append(
    tile('Spent', money(totals.total), costText(totals)),
    unit
      ? tile('Miles', totals.miles == null ? '—' : fmt.format(totals.miles), unit.trailer ? 'Trailers have no odometer in Samsara' : totals.miles == null ? 'Loading Samsara readings…' : null)
      : tile('Miles', totals.miles == null ? '—' : fmt.format(totals.miles), loading ? 'Loading Samsara readings…' : `${plural(totals.reporting, 'truck')} with readings`),
    tile('Cost per mile', totals.perMile == null ? '—' : `$${totals.perMile.toFixed(2)}`, totals.perMileSince ? `Since ${niceDate(totals.perMileSince)}, when receipts started` : null),
    tile('Work', fmt.format(totals.service + totals.repair + totals.tires + totals.batteries), workText(totals)),
  );
  if (open) tiles.append(tile('Unmatched receipt items', money(open.total), open.count ? `${plural(open.count, 'item')} not tied to work yet` : 'All tied to work'));
  return tiles;
}

// Month by month: one column each, oldest on the left, the unit's own costs
// with the fleet-wide ones stacked on top (unless they're excluded). The
// chosen dates' months are marked when the chart shows more. Hover or focus a
// column for its numbers; when the columns are the cards' months, tap one to
// open it below.
function anTrend(rows, { range, includeShop, fleet, clickable }) {
  const wrap = el('section', 'an-panel an-chart');
  const head = el('div', 'an-chart-head');
  head.append(el('h3', 'an-title', 'Monthly trend'));
  const fleetPart = (r) => (includeShop ? (fleet ? r.shop : r.shopShare) ?? 0 : 0);
  const stacked = includeShop && rows.some((r) => fleetPart(r) > 0);
  if (stacked) {
    const key = el('div', 'an-key');
    for (const [label, color] of [[fleet ? 'Trucks & trailers' : 'Own costs', 'var(--cat-1)'], [fleet ? 'Shop shared' : 'Shop shared (its share)', 'var(--an-fleetwide)']]) {
      const item = el('span', 'an-key-item');
      const sw = el('span', 'an-swatch');
      sw.style.background = color;
      item.append(sw, el('span', null, label));
      key.append(item);
    }
    head.append(key);
  }
  wrap.append(head);
  const totalOf = (r) => r.parts + fleetPart(r);
  const top = niceTop(Math.max(...rows.map(totalOf), 0));
  const plot = el('div', 'an-plot');
  for (const f of [1, 0.5, 0]) {
    const line = el('div', 'an-grid');
    line.style.bottom = `${f * 100}%`;
    line.append(el('span', 'an-tick', compactMoney(top * f)));
    plot.append(line);
  }
  const cols = el('div', 'an-cols');
  const tip = el('div', 'an-tip');
  tip.hidden = true;
  const maxRow = rows.reduce((m, r) => (totalOf(r) > (m ? totalOf(m) : 0) ? r : m), null);
  const every = Math.ceil(rows.length / (window.matchMedia('(max-width: 560px)').matches ? 6 : 12));
  const marks = rows.length > 1 && !clickable;
  rows.forEach((r, i) => {
    const chosen = marks && r.to >= range.from && r.from <= range.to;
    const col = el(clickable ? 'button' : 'div', `an-col${anOpenPeriod === r.key ? ' open' : ''}${chosen ? ' chosen' : ''}`);
    if (clickable) col.type = 'button';
    col.tabIndex = 0;
    col.setAttribute('aria-label', `${anPeriodName(r, 'month')}: ${money(totalOf(r))}`);
    const stack = el('span', 'an-stack');
    stack.style.height = `${(totalOf(r) / top) * 100}%`;
    const own = el('span', 'an-seg an-seg-own');
    own.style.flexGrow = String(r.parts);
    const shared = el('span', 'an-seg an-seg-fleet');
    shared.style.flexGrow = String(fleetPart(r));
    if (fleetPart(r) > 0) stack.append(shared);
    if (r.parts > 0) stack.append(own);
    if (r === maxRow && totalOf(r) > 0) stack.append(el('span', 'an-cap', compactMoney(totalOf(r))));
    col.append(stack, el('span', 'an-x', i % every === 0 || i === rows.length - 1 ? r.label : ''));
    const show = () => {
      const lines = [el('strong', null, money(totalOf(r))), el('span', null, anPeriodName(r, 'month'))];
      if (stacked) lines.push(el('span', null, `${fleet ? 'Trucks & trailers' : 'Own costs'} ${money(r.parts)}`), el('span', null, `${fleet ? 'Shop shared' : 'Shop shared (its share)'} ${money(fleetPart(r))}`));
      if (milesText(r)) lines.push(el('span', null, milesText(r)));
      tip.replaceChildren(...lines);
      tip.hidden = false;
      // Centered over the column, kept inside the chart.
      const half = tip.offsetWidth / 2;
      const left = col.offsetLeft + col.offsetWidth / 2;
      tip.style.left = `${Math.min(Math.max(left, half), cols.offsetWidth - half)}px`;
    };
    col.addEventListener('pointerenter', show);
    col.addEventListener('focus', show);
    col.addEventListener('pointerleave', () => { tip.hidden = true; });
    col.addEventListener('blur', () => { tip.hidden = true; });
    if (clickable) {
      col.addEventListener('click', () => {
        anOpenPeriod = anOpenPeriod === r.key ? null : r.key;
        renderAnalytics();
        document.querySelector('.an-card.open')?.scrollIntoView({ block: 'nearest' });
      });
    }
    cols.append(col);
  });
  plot.append(cols, tip);
  wrap.append(plot);
  return wrap;
}

// One card per period, newest first; open shows what was in it.
function anCards(rows, unit, view, events) {
  const out = [el('h3', 'an-title', `By ${view}`)];
  for (const r of [...rows].reverse()) {
    const open = anOpenPeriod === r.key;
    const card = el('div', `an-card${open ? ' open' : ''}`);
    const head = el('button', 'an-card-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(open));
    head.append(el('span', 'an-card-name', anPeriodName(r, view)), el('span', 'an-card-total', money(r.total)));
    head.addEventListener('click', () => { anOpenPeriod = open ? null : r.key; renderAnalytics(); });
    card.append(head, el('p', 'an-card-line', [milesText(r), workText(r)].filter(Boolean).join(' · ')));
    if (r.total || r.unpriced) card.append(el('p', 'an-card-line', costText(r)));
    if (open) card.append(unit ? anDetails(r, unit, events) : anFleetDetails(r, events));
    out.push(card);
  }
  return out;
}

// What a period held: the work logged and what each cost.
function anDetails(r, unit, events) {
  const box = el('div', 'an-details');
  const inP = (d) => d && d >= r.from && d <= r.to;
  const work = serviceLog.filter((e) => e.vehicleId === unit.id && inP(e.date) && workKind(e))
    .sort((a, b) => a.date.localeCompare(b.date));
  const costs = events.filter((ev) => ev.unitId === unit.id && inP(ev.date) && ['parts', 'unpriced', 'waiting'].includes(ev.kind))
    .sort((a, b) => a.date.localeCompare(b.date));
  box.append(el('div', 'an-sub', 'Work'));
  if (!work.length) box.append(el('p', 'muted', 'No work logged.'));
  for (const e of work) {
    const row = el('div', 'an-row');
    row.append(el('span', 'an-row-date', dateText(e.date)), el('span', 'an-row-text', `${e.type === 'repair' ? 'Repair: ' : ''}${repairText(e) || e.itemName || ''}`));
    box.append(row);
  }
  box.append(el('div', 'an-sub', 'Costs'));
  if (!costs.length) box.append(el('p', 'muted', 'No costs.'));
  for (const ev of costs) {
    const row = el('div', `an-row an-cost an-cost-${ev.kind}`);
    const text = el('span', 'an-row-text');
    text.append(el('span', null, anCostName(ev)));
    if (ev.kind === 'parts' && ev.receiptId) text.append(receiptChip(ev.receiptId, `${anCostName(ev)} → ${unit.name}${ev.logId ? `, ${dateText(ev.date)} work` : ''}`));
    if (ev.kind === 'unpriced') text.append(el('span', 'rc-chip rc-none', 'No receipt yet'));
    if (ev.kind === 'waiting') text.append(el('span', 'an-tag', 'Set aside, not used yet'), receiptChip(ev.receiptId, `${anCostName(ev)} set aside for ${unit.name}`));
    const amount = ev.kind === 'unpriced' ? '—' : money(ev.amount);
    row.append(el('span', 'an-row-date', dateText(ev.date)), text, el(ev.kind === 'parts' ? 'strong' : 'span', 'an-row-amount', amount));
    box.append(row);
  }
  if (r.shopShare) {
    const row = el('div', 'an-row an-cost');
    row.append(el('span', 'an-row-date', ''), el('span', 'an-row-text', `Shop share: ${money(r.shopTotal)} shop supplies and tools ÷ ${fmt.format(r.trucks)} trucks`), el('strong', 'an-row-amount', money(r.shopShare)));
    box.append(row);
  }
  return box;
}

// What a period held fleet-wide: each unit's spend, then the shop's.
function anFleetDetails(r, events) {
  const box = el('div', 'an-details');
  box.append(el('div', 'an-sub', 'Trucks and trailers'));
  if (!r.units.length) box.append(el('p', 'muted', 'No costs.'));
  for (const u of r.units) {
    const row = el('div', 'an-row an-row-unit');
    const name = Object.assign(el('button', 'link-btn', u.trailer ? `Trailer ${u.name}` : u.name), { type: 'button' });
    name.addEventListener('click', () => saveAnSettings({ scope: 'unit', unit: u.id }));
    const text = el('span', 'an-row-text');
    text.append(name);
    row.append(text, el('strong', 'an-row-amount', money(u.total)));
    box.append(row);
  }
  const shop = events.filter((ev) => !ev.unitId && (ev.kind === 'supplies' || ev.kind === 'tools') && ev.date >= r.from && ev.date <= r.to)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (shop.length) {
    box.append(el('div', 'an-sub', 'Shop supplies and tools'));
    for (const ev of shop) {
      const row = el('div', 'an-row');
      const text = el('span', 'an-row-text');
      text.append(el('span', null, anCostName(ev)));
      if (ev.receiptId) text.append(receiptChip(ev.receiptId, `${anCostName(ev)} · shop`));
      row.append(el('span', 'an-row-date', dateText(ev.date)), text, el('strong', 'an-row-amount', money(ev.amount)));
      box.append(row);
    }
  }
  return box;
}

// ---- Today (admin's home) ----------------------------------------------------------
// In the order the admin cares about: work to do today and soon (the same
// lists the mechanics see, plus paperwork expired or due), work done today,
// receipts that came in today, anything to correct in what the AI read or
// matched.

function renderAdminToday() {
  const today = todayIso();
  const trucks = shopTrucks();
  const trailerRows = trailerList();
  const paper = complianceList(cpUnits(), compliance, today).filter((x) => x.group === 'action');
  const now = {
    trucks: trucks.filter((x) => x.group === 'yardWork'),
    trailers: trailerRows.filter((x) => x.group === 'yardWork'),
    paper: paper.filter((x) => x.worst === 'expired'),
  };
  const soon = {
    trucks: trucks.filter((x) => x.group === 'away'),
    trailers: trailerRows.filter((x) => x.group === 'away'),
    paper: paper.filter((x) => x.worst !== 'expired'),
  };
  // One card per unit: paperwork due on a truck or trailer that also needs
  // shop work goes on its work card (in the more urgent of the two sections),
  // not on a card of its own.
  const paperById = new Map(paper.map((x) => [x.id, x]));
  for (const [from, to] of [[soon, now], [now, now]]) {
    for (const key of ['trucks', 'trailers']) {
      for (const row of [...from[key]]) {
        const id = key === 'trucks' ? row.v.id : row.c.id;
        const p = paperById.get(id);
        if (!p) continue;
        row.paper = p;
        paperById.delete(id);
        now.paper = now.paper.filter((x) => x !== p);
        soon.paper = soon.paper.filter((x) => x !== p);
        // Expired paperwork pulls the card up to To do today.
        if (from !== to && p.worst === 'expired') { from[key] = from[key].filter((x) => x !== row); to[key].push(row); }
      }
    }
  }
  const done = doneToday();
  const count = (o) => o.trucks.length + o.trailers.length + o.paper.length;
  // Overview's badge: what needs doing today. Parts' badge: what's waiting in
  // its To review (receipts and matches only admin can settle).
  const setBadge = (id, n) => {
    $(id).textContent = n ? String(n) : '';
    $(id).hidden = !n;
  };
  setBadge('today-badge', count(now));
  setBadge('parts-badge', partsToReview());
  if (currentTab() !== 'today') return;

  $('today-date').textContent = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const tile = (n, label, kind, target) => {
    const b = el('button', `cp-tile cp-tile-${kind}${n ? '' : ' cp-zero'}`);
    b.type = 'button';
    b.addEventListener('click', () => $(`today-${target}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    b.append(el('strong', null, String(n)), el('span', null, label));
    return b;
  };
  $('today-tiles').replaceChildren(
    tile(count(now), 'To do today', 'action', 'now'), tile(count(soon), 'Coming up', 'soon', 'soon'),
    tile(done.length, 'Done today', 'clear', 'done'),
  );

  const out = [];
  const section = (id, title, hint, rows, empty) => {
    const h = el('h3', 'shop-group parts-group today-section', `${title}${rows.length ? ` · ${rows.length}` : ''}`);
    h.id = `today-${id}`;
    out.push(h);
    if (hint) out.push(el('p', 'parts-hint', hint));
    out.push(...(rows.length ? rows : [el('p', 'parts-empty parts-good', empty)]));
  };
  const work = (o) => [...o.trucks.map((x) => shopCard(x, { record: false })), ...o.trailers.map(trailerCard), ...o.paper.map(cpRow)];
  section('now', 'To do today', 'In the yard and needs work', work(now), 'Nothing in the yard needs service.');
  section('soon', 'Coming up', 'Needs service but not in the yard yet, and paperwork expiring in the next 30 days.', work(soon), 'Nothing coming up.');
  section('done', 'Done today', null, done.map(doneRow), 'No work logged yet today.');
  $('today-body').replaceChildren(...out);
}

// ---- Inspections & registrations (admin) -----------------------------------------
// Every truck and trailer with its annual inspection and registration
// (compliance.js): what's expired or due first, then what's coming up, units
// with no dates on file, the ones that are fine, and those out of service.

// Sold or out-of-service units stay out of the mechanic's lists.
const inService = (u) => !['out', 'sold'].includes(compliance[u.id]?.status);

// A unit's inspection and registration, on its truck or trailer page.
function complianceBox(id, admin) {
  const x = unitCompliance(compliance[id], todayIso());
  const box = el('div', `cp-box cp-${x.group}`);
  box.append(el('h3', 'section-title', t('cpTitle')));
  if (x.group === 'exempt') box.append(el('p', 'item-meta', t('cpExempt')));
  else if (x.group === 'out') box.append(el('p', 'item-meta', x.status === 'sold' ? t('cpSold') : t('cpOut')));
  else {
    const line = (label, item, multi) => el('div', `cp-line cp-${item.state}`, `${label}: ${!item.expires ? t('cpNone')
      : item.state === 'expired' ? t('cpExpired', dateText(item.expires)) : t('cpExpires', dateText(item.expires))}${multi ? ` · ${t('cpMulti')}` : ''}`);
    box.append(line(t('cpInspection'), x.inspection), line(t('cpRegistration'), x.registration, x.registration.multiYear));
  }
  if (admin) {
    const unit = cpUnits().find((u) => u.id === id);
    const edit = Object.assign(el('button', 'link-btn', 'Update'), { type: 'button' });
    edit.addEventListener('click', () => unit && openCompliance(unit));
    box.append(edit);
  }
  return box;
}

const CP_GROUPS = [
  ['action', 'Needs action', 'Expired, or expiring in the next 30 days.'],
  ['soon', 'Coming up', 'Expiring in the next 90 days.'],
  ['missing', 'No dates on file', 'Add the inspection and registration dates from the sticker and the cab card.'],
  ['ok', 'Up to date', null],
  ['exempt', 'Exempt', 'No US inspection or registration (Mexican plates).'],
  ['out', 'Out of service or sold', 'Nothing to renew. Renew both before one goes back into service.'],
];
let cpScope = 'all'; // all | truck | trailer
let cpState = 'all'; // all | TX | OK | ME | none
let cpOpen = new Set(['action', 'soon']);

const cpUnits = () => [
  ...vehicles.filter((v) => v.name).map((v) => ({ id: v.id, name: v.name, unitType: 'truck' })),
  ...trailers.filter((c) => c.name).map((c) => ({ id: c.id, name: c.name, unitType: 'trailer', local: Boolean(c.local) })),
];
const cpWhen = (x) => {
  if (!x.expires) return 'not on file';
  const d = x.days;
  if (d < 0) return `expired ${niceDate(x.expires)} (${fmt.format(-d)} day${d === -1 ? '' : 's'} ago)`;
  if (d === 0) return `expires today`;
  return `${niceDate(x.expires)} · in ${fmt.format(d)} day${d === 1 ? '' : 's'}`;
};

function renderCompliance() {
  if (currentTab() !== 'compliance') return;
  const today = todayIso();
  const all = complianceList(cpUnits(), compliance, today);
  const stateOf = (x) => x.rec?.registrationState || x.rec?.plateState || 'none';
  const list = all.filter((x) => (cpScope === 'all' || x.unitType === cpScope) && (cpState === 'all' || stateOf(x) === cpState));

  // Filters: trucks/trailers, and the state the unit is registered in.
  const scope = el('div', 'cp-scope');
  for (const [k, label] of [['all', 'All'], ['truck', 'Trucks'], ['trailer', 'Trailers']]) {
    const b = Object.assign(el('button', cpScope === k ? 'active' : '', `${label} ${all.filter((x) => k === 'all' || x.unitType === k).length}`), { type: 'button' });
    b.addEventListener('click', () => { cpScope = k; renderCompliance(); });
    scope.append(b);
  }
  const state = selectOf([['all', 'All states'], ['TX', 'Texas'], ['OK', 'Oklahoma'], ['ME', 'Maine'], ['none', 'State not on file']], cpState);
  state.setAttribute('aria-label', 'State');
  state.addEventListener('change', () => { cpState = state.value; renderCompliance(); });
  const add = Object.assign(el('button', 'btn btn-ghost cp-add', '+ Add a trailer'), { type: 'button' });
  add.addEventListener('click', () => openAddTrailer());
  const together = Object.assign(el('button', 'btn btn-ghost cp-together', 'Renew together'), { type: 'button' });
  together.addEventListener('click', () => openRenewTogether());
  $('cp-filters').replaceChildren(scope, state, together, add);

  const body = $('cp-body');
  const out = [];
  const tileWrap = el('div', 'cp-tiles');
  for (const [g, label] of CP_GROUPS.slice(0, 3)) {
    const n = list.filter((x) => x.group === g).length;
    const t2 = el('div', `cp-tile cp-tile-${g}${n ? '' : ' cp-zero'}`);
    t2.append(el('strong', null, String(n)), el('span', null, label));
    tileWrap.append(t2);
  }
  out.push(tileWrap);
  for (const [g, label, hint] of CP_GROUPS) {
    const rows = list.filter((x) => x.group === g);
    if (!rows.length) continue;
    const open = cpOpen.has(g);
    const head = el('button', `shop-group section-toggle parts-work-head cp-head${open ? ' open' : ''}`);
    head.type = 'button';
    head.setAttribute('aria-expanded', String(open));
    head.append(el('span', 'section-label', label), el('span', 'section-count', String(rows.length)), el('span', 'section-chevron', open ? '▾' : '▸'));
    head.addEventListener('click', () => { if (open) cpOpen.delete(g); else cpOpen.add(g); renderCompliance(); });
    out.push(head);
    if (!open) continue;
    if (hint) out.push(el('p', 'parts-hint', hint));
    out.push(...rows.map(cpRow));
  }
  if (!list.length) out.push(el('p', 'parts-empty', 'No trucks or trailers match.'));
  body.replaceChildren(...out);
}

// The paperwork that needs doing, as lines on a unit's work card (Overview).
// A tap opens the paperwork, not the unit.
function paperLines(x) {
  return [['Inspection', x.inspection], ['Registration', x.registration]]
    .filter(([, item]) => item.state === 'expired' || item.state === 'due')
    .sort(([, a], [, b]) => (b.state === 'expired') - (a.state === 'expired'))
    .map(([label, item]) => {
      const l = el('span', `cp-line paper-line cp-${item.state}`);
      l.append(el('span', 'cp-chip', item.state === 'expired' ? 'Expired' : 'Due'), el('span', null, `${label}: ${cpWhen(item)}`));
      l.title = 'Open inspection & registration';
      l.addEventListener('click', (e) => { e.stopPropagation(); openCompliance(x); });
      return l;
    });
}

function cpRow(x) {
  const row = el('button', `cp-row cp-${x.group}`);
  row.type = 'button';
  const top = el('span', 'cp-top');
  top.append(
    el('span', 'cp-name', x.name),
    el('span', 'cp-kind', [x.unitType === 'truck' ? 'Truck' : 'Trailer', x.rec?.plate ? `${x.rec.plate}${x.rec.plateState ? ` (${x.rec.plateState})` : ''}` : null, x.local ? 'no GPS tracker' : null].filter(Boolean).join(' · ')),
  );
  row.append(top);
  if (x.group === 'exempt') {
    row.append(el('span', 'cp-line', ['Exempt', x.rec?.note].filter(Boolean).join(' · ')));
  } else if (x.group === 'out') {
    row.append(el('span', 'cp-line', [x.status === 'sold' ? 'Sold' : 'Out of service', x.rec?.note && x.rec.note !== 'SOLD' ? x.rec.note : null].filter(Boolean).join(' · ')));
  } else {
    const line = (label, item, extra) => {
      const l = el('span', `cp-line cp-${item.state}`);
      l.append(el('span', 'cp-chip', item.state === 'expired' ? 'Expired' : item.state === 'due' ? 'Due' : item.state === 'soon' ? 'Soon' : item.state === 'missing' ? 'Missing' : 'OK'),
        el('span', null, `${label}: ${extra ?? cpWhen(item)}`));
      return l;
    };
    row.append(line('Inspection', x.inspection));
    row.append(line('Registration', x.registration, x.registration.multiYear && x.registration.state === 'ok'
      ? `${niceDate(x.registration.expires)} (multi-year plate)` : null));
  }
  if (x.rec?.checkDates?.length) row.append(el('span', 'cp-check', `Check: ${x.rec.checkDates.join('; ')}`));
  row.addEventListener('click', () => openCompliance(x));
  return row;
}

// Update one unit: dates, plate, status. "Inspected today" fills in next year.
function openCompliance(x) {
  const rec = compliance[x.id] ?? {};
  const body = partsDialog(`${x.unitType === 'truck' ? 'Truck' : 'Trailer'} ${x.name}`, 'Inspection & registration');
  const form = pform();
  const date = (value) => Object.assign(el('input'), { type: 'date', value: value ?? '' });
  const text = (value, ph) => Object.assign(el('input'), { type: 'text', value: value ?? '', placeholder: ph ?? '' });
  const insp = date(rec.inspectionExpires);
  const inspToday = Object.assign(el('button', 'link-btn', 'Inspected today → good to ' + niceDate(nextInspection(todayIso()))), { type: 'button' });
  inspToday.addEventListener('click', () => { insp.value = nextInspection(todayIso()); });
  const inspWrap = el('div', 'cp-field');
  inspWrap.append(insp, inspToday);
  const reg = date(rec.registrationExpires);
  const multi = Object.assign(el('input'), { type: 'checkbox', checked: Boolean(rec.multiYear) });
  const multiLabel = el('label', 'cp-check-label');
  multiLabel.append(multi, document.createTextNode(' Multi-year plate (several years, like Maine trailer plates)'));
  const regWrap = el('div', 'cp-field');
  regWrap.append(reg, multiLabel);
  const states = [['', '—'], ['TX', 'Texas'], ['OK', 'Oklahoma'], ['ME', 'Maine'], ['NM', 'New Mexico'], ['IRP', 'Apportioned (IRP cab card)']];
  const regState = selectOf(states, rec.registrationState ?? rec.plateState ?? '');
  const plate = text(rec.plate, 'Plate number');
  const status = selectOf([['active', 'In service'], ['exempt', 'Exempt (Mexican plates: no US inspection or registration)'], ['out', 'Out of service'], ['sold', 'Sold']], rec.status ?? 'active');
  const note = Object.assign(el('textarea'), { rows: 2, value: rec.note ?? '', placeholder: 'Anything to remember (title missing, waiting on plates…)' });
  form.append(
    field('Inspection expires', inspWrap), field('Registration expires', regWrap), field('Registered in', regState),
    field('Plate', plate), field('Status', status), field('Note', note),
  );
  // Renewals texted in (scripts/paperwork-reader.mjs), newest first.
  if (rec.history?.length) {
    const box = el('div', 'cp-history');
    box.append(el('div', 'section-title', 'History'));
    for (const h of [...rec.history].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))) {
      const row = el('div', 'cp-history-row');
      // Renewed with others (Renew together): "with 11 others · $248.10 of $2,977.20".
      const others = h.group > 1 ? `with ${plural(h.group - 1, 'other')}` : null;
      const fee = h.fee != null ? `${money(h.fee)}${h.group > 1 && h.groupTotal != null ? ` of ${money(h.groupTotal)}` : ''}` : null;
      row.append(el('span', null, [`${h.kind === 'inspection' ? 'Inspected' : 'Registered'}${h.date ? ` ${niceDate(h.date)}` : ''}`, others, h.expires ? `good to ${niceDate(h.expires)}` : null, fee].filter(Boolean).join(' · ')));
      const paper = receipts.find((r) => r.id === h.receiptId);
      if (paper?.hasPhoto) {
        const see = Object.assign(el('button', 'link-btn', 'See paper'), { type: 'button' });
        see.addEventListener('click', () => showReceiptPhoto(paper));
        row.append(see);
      }
      box.append(row);
    }
    form.append(box);
  }
  let checked = null;
  if (rec.checkDates?.length) {
    checked = Object.assign(el('input'), { type: 'checkbox' });
    const l = el('label', 'cp-check-label cp-check');
    l.append(checked, document.createTextNode(` The dates are right (${rec.checkDates.join('; ')})`));
    form.append(l);
  }
  const { save, fail } = formActions(form, t('save'));
  body.append(form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    const data = {
      unitId: x.id, unitType: x.unitType, name: x.name, inspectionExpires: insp.value || null, registrationExpires: reg.value || null,
      multiYear: multi.checked, registrationState: regState.value || null, plateState: regState.value || null, plate: plate.value.trim(),
      status: status.value, note: note.value.trim() || null, updatedAt: serverTimestamp(),
    };
    if (checked?.checked) data.checkDates = [];
    try {
      await setDoc(doc(db, 'compliance', x.id), data, { merge: true });
      $('pdlg').close();
    } catch (err) {
      save.disabled = false;
      fail(t('couldNotSave', err.message));
    }
  });
}

// Several units registered (or inspected) in one transaction, set by the
// admin: pick the units (grouped by the date they expire now), the new date,
// what was paid in total (split evenly, or per unit), and the paper: a photo,
// or a paper already texted in. One receipt with a line per unit, so each
// share is that unit's cost; each unit gets its new date and a history entry.
// Undo puts everything back.
function openRenewTogether() {
  const body = partsDialog('Renew together', 'Several units, one transaction');
  const form = pform();
  const today = todayIso();
  const units = complianceList(cpUnits(), compliance, today).filter((x) => x.group !== 'out' && x.group !== 'exempt');
  const picked = new Set();
  const state = { kind: 'registration', split: false, shares: new Map() };

  const kind = selectOf([['registration', 'Registration'], ['inspection', 'Annual inspection']], state.kind);
  const expires = Object.assign(el('input'), { type: 'date', required: true });
  const nextYear = Object.assign(el('button', 'link-btn'), { type: 'button' });
  const expWrap = el('div', 'cp-field');
  expWrap.append(expires, nextYear);
  const paidOn = Object.assign(el('input'), { type: 'date', required: true, max: today, value: today });
  const total = Object.assign(numberInput('', { step: '0.01' }), { placeholder: 'Total paid, like 2977.20' });
  const agency = Object.assign(el('input'), { type: 'text', placeholder: 'IRP office, county tax office…' });
  const list = el('div', 'rt-units');
  const shares = el('div', 'rt-shares');
  const photo = Object.assign(el('input'), { type: 'file', accept: 'image/*' });
  // A paper already sent in: registrations and inspections, and anything waiting in To review, from the last 90 days.
  const since = new Date(Date.now() - 90 * DAY_MS).toLocaleDateString('en-CA');
  const papers = receipts.filter((r) => (r.date ?? '') >= since && (r.paperwork || r.status === 'review') && !r.paperwork?.group && !r.replacedBy)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const sent = selectOf([['', 'None'], ...papers.map((r) => [r.id, [r.paperwork ? paperLabel(r) : r.vendor || 'Receipt', dateText(r.date), r.total != null ? money(r.total) : null, r.uploadedBy].filter(Boolean).join(' · ')])], '');

  const currentOf = (x) => (state.kind === 'inspection' ? x.inspection.expires : x.registration.expires);
  // The new date: a year after the date most of the picked units expire now
  // (inspections: the end of this month next year).
  const suggestion = () => {
    if (state.kind === 'inspection') return nextInspection(today);
    const counts = new Map();
    for (const x of units.filter((u) => picked.has(u.id))) { const c = currentOf(x); if (c) counts.set(c, (counts.get(c) ?? 0) + 1); }
    const most = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!most) return null;
    const [y, m, d] = most.split('-').map(Number);
    return `${y + 1}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  const drawSuggestion = () => {
    const s = suggestion();
    nextYear.hidden = !s;
    nextYear.textContent = s ? `${state.kind === 'inspection' ? 'Inspected now' : 'A year later'} → ${niceDate(s)}` : '';
    nextYear.onclick = () => { if (s) expires.value = s; };
  };

  // The units, grouped by when they expire now, soonest first.
  const drawUnits = () => {
    const groups = new Map();
    for (const x of units) {
      const c = currentOf(x) ?? '';
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c).push(x);
    }
    const order = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
    list.replaceChildren();
    for (const c of order) {
      const rows = groups.get(c);
      const head = el('div', 'rt-group');
      const all = rows.every((x) => picked.has(x.id));
      const toggle = Object.assign(el('button', 'link-btn', all ? 'Clear' : `Select all ${rows.length}`), { type: 'button' });
      toggle.addEventListener('click', () => { for (const x of rows) { if (all) picked.delete(x.id); else picked.add(x.id); } redraw(); });
      head.append(el('span', null, c ? `${new Date(`${c}T12:00:00`) < new Date(`${today}T12:00:00`) ? 'Expired' : 'Expires'} ${niceDate(c)} · ${plural(rows.length, 'unit')}` : `No date on file · ${plural(rows.length, 'unit')}`), toggle);
      list.append(head);
      const grid = el('div', 'rt-grid');
      for (const x of rows) {
        const l = el('label', `rt-unit${picked.has(x.id) ? ' on' : ''}`);
        const box = Object.assign(el('input'), { type: 'checkbox', checked: picked.has(x.id) });
        box.addEventListener('change', () => { if (box.checked) picked.add(x.id); else picked.delete(x.id); redraw(); });
        l.append(box, el('span', null, `${x.unitType === 'trailer' ? 'Trl ' : ''}${x.name}`));
        grid.append(l);
      }
      list.append(grid);
    }
  };

  // Each picked unit's share: the total split evenly, or typed per unit.
  const chosen = () => units.filter((x) => picked.has(x.id));
  const drawShares = () => {
    const sel = chosen();
    shares.replaceChildren();
    if (!sel.length) return;
    const even = splitEvenly(total.value === '' ? null : Number(total.value), sel.length);
    const head = el('div', 'rt-shares-head');
    const mode = Object.assign(el('button', 'link-btn', state.split ? 'Split evenly' : 'Different amount per unit'), { type: 'button' });
    mode.addEventListener('click', () => {
      state.split = !state.split;
      if (state.split) sel.forEach((x, i) => state.shares.set(x.id, even[i]));
      drawShares();
    });
    head.append(el('span', null, state.split ? 'Amount per unit' : even[0] != null ? `${money(even[0])} each (${plural(sel.length, 'unit')})` : `${plural(sel.length, 'unit')} picked`), mode);
    shares.append(head);
    if (!state.split) return;
    for (const x of sel) {
      const row = el('label', 'rt-share');
      const input = numberInput(state.shares.get(x.id) ?? '', { step: '0.01' });
      input.addEventListener('input', () => {
        state.shares.set(x.id, input.value === '' ? null : Number(input.value));
        const sum = sel.reduce((s, u) => s + (Number(state.shares.get(u.id)) || 0), 0);
        total.value = sum ? (Math.round(sum * 100) / 100).toFixed(2) : '';
      });
      row.append(el('span', null, `${x.unitType === 'trailer' ? 'Trl ' : ''}${x.name}`), input);
      shares.append(row);
    }
  };
  const redraw = () => { drawUnits(); drawShares(); drawSuggestion(); save.textContent = picked.size ? `Renew ${plural(picked.size, 'unit')}` : 'Pick the units'; };
  kind.addEventListener('change', () => { state.kind = kind.value; redraw(); });
  total.addEventListener('input', () => { if (!state.split) drawShares(); });

  form.append(
    field('What was renewed', kind), field('Units', list), field('Good to (new expiration)', expWrap), field('Paid on', paidOn),
    field('Total paid ($)', total), shares, field('Agency (optional)', agency),
    field('Paper: a photo (optional)', photo), field('…or a paper already texted in', sent),
  );
  const { save, fail } = formActions(form, 'Pick the units');
  body.append(form);
  redraw();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sel = chosen();
    if (!sel.length) return fail('Pick at least one unit.');
    if (!expires.value) return fail('Set the new expiration date.');
    save.disabled = true;
    try {
      const even = splitEvenly(total.value === '' ? null : Number(total.value), sel.length);
      const withShares = sel.map((x, i) => ({ id: x.id, name: x.name, unitType: x.unitType, share: state.split ? state.shares.get(x.id) ?? null : even[i] }));
      const old = sent.value ? receipts.find((r) => r.id === sent.value) : null;
      const ref = old ? doc(db, 'receipts', old.id) : doc(collection(db, 'receipts'));
      const { receipt, changes } = groupRenewal({
        kind: state.kind, units: withShares, expires: expires.value, date: paidOn.value, agency: agency.value.trim() || old?.vendor || '',
        receiptId: ref.id, newId: () => Math.random().toString(36).slice(2, 10),
      });
      const batch = writeBatch(db);
      const undo = []; // [ref, data before or null]
      const photoData = photo.files[0] ? await shrinkPhoto(photo.files[0]) : null;
      if (old) {
        const { createdMs, ...before } = old;
        undo.push([ref, before]);
        batch.set(ref, { ...receipt, updatedAt: serverTimestamp() }, { merge: true });
        // A texted paper the reader had applied to a unit outside the group: put that unit back.
        const was = old.paperwork?.applied ? old.paperwork : null;
        if (was?.unitId && !picked.has(was.unitId) && was.before) {
          const rec = compliance[was.unitId] ?? {};
          undo.push([doc(db, 'compliance', was.unitId), rec]);
          batch.set(doc(db, 'compliance', was.unitId), { ...was.before, history: (rec.history ?? []).filter((h) => h.receiptId !== old.id), updatedAt: serverTimestamp() }, { merge: true });
        }
      } else {
        undo.push([ref, null]);
        batch.set(ref, { ...receipt, id: ref.id, source: 'typed', hasPhoto: Boolean(photoData), uploadedBy: rememberedName() || null, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      }
      if (photoData) {
        batch.set(doc(db, 'receiptPhotos', ref.id), { data: photoData });
        if (old) batch.set(ref, { hasPhoto: true }, { merge: true });
      }
      for (const c of changes) {
        const x = sel.find((u) => u.id === c.unitId);
        const rec = compliance[c.unitId] ?? {};
        undo.push([doc(db, 'compliance', c.unitId), rec]);
        batch.set(doc(db, 'compliance', c.unitId), {
          unitId: c.unitId, unitType: x.unitType, name: x.name, ...c.fields,
          history: [...(rec.history ?? []).filter((h) => h.receiptId !== ref.id), c.entry], updatedAt: serverTimestamp(),
        }, { merge: true });
      }
      await batch.commit();
      $('pdlg').close();
      showUndo(`${state.kind === 'inspection' ? 'Inspection' : 'Registration'} renewed for ${plural(sel.length, 'unit')}`, async () => {
        const back = writeBatch(db);
        for (const [r, before] of undo) {
          if (before == null) back.delete(r);
          else back.set(r, before);
        }
        if (!old && photoData) back.delete(doc(db, 'receiptPhotos', ref.id));
        await back.commit();
      });
    } catch (err) {
      save.disabled = false;
      fail(t('couldNotSave', err.message));
    }
  });
}

// A trailer with no GPS tracker, entered by hand (the Samsara sync leaves it alone).
function openAddTrailer() {
  const body = partsDialog('Add a trailer', 'For a trailer with no GPS tracker');
  const form = pform();
  const name = Object.assign(el('input'), { type: 'text', required: true, placeholder: 'Trailer number, like 121' });
  form.append(field('Trailer number', name));
  const { save, fail } = formActions(form, t('save'));
  body.append(form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const n = name.value.trim();
    if (!n) return fail('Type the trailer number.');
    if (trailers.some((c) => String(c.name).trim() === n)) return fail(`Trailer ${n} is already in the app.`);
    save.disabled = true;
    const ref = doc(collection(db, 'trailers'));
    try {
      await setDoc(ref, { id: ref.id, name: n, local: true, updatedAt: serverTimestamp() });
      $('pdlg').close();
      openCompliance({ id: ref.id, name: n, unitType: 'trailer' });
    } catch (err) {
      save.disabled = false;
      fail(t('couldNotSave', err.message));
    }
  });
}

// ---- Parts popups: a part, a kit, a receipt -------------------------------------

function partsDialog(title, sub) {
  $('p-close').textContent = t('close');
  $('p-title').textContent = title;
  $('p-sub').textContent = sub ?? '';
  const body = $('p-body');
  body.replaceChildren();
  showDialog($('pdlg'));
  return body;
}

const numberInput = (value, { step = 'any', min = 0 } = {}) => Object.assign(el('input'), {
  type: 'number', inputMode: 'decimal', step, min, value: value ?? '',
});
function selectOf(options, value) {
  const s = el('select');
  for (const [v, label] of options) s.append(Object.assign(el('option', null, label), { value: v }));
  s.value = value ?? options[0]?.[0] ?? '';
  return s;
}
const pform = () => el('form', 'parts-form');
function formActions(form, saveText, { onDelete } = {}) {
  const error = el('p', 'form-error');
  error.hidden = true;
  const save = Object.assign(el('button', 'btn btn-save', saveText), { type: 'submit' });
  const actions = el('div', 'work-actions');
  actions.append(error, save);
  if (onDelete) {
    const del = Object.assign(el('button', 'btn btn-ghost btn-delete', t('delete')), { type: 'button' });
    del.addEventListener('click', onDelete);
    actions.append(del);
  }
  form.append(actions);
  return { save, fail: (msg) => { error.textContent = msg; error.hidden = false; } };
}

// Add or change a part; "On hand" saves a count when it's changed.
function openPart(id) {
  const p = id ? partById(id) : null;
  const body = partsDialog(p ? p.name : t('addPart'), p?.number);
  const form = pform();
  const name = Object.assign(el('input'), { type: 'text', value: p?.name ?? '', required: true, placeholder: t('partNamePh') });
  const number = Object.assign(el('input'), { type: 'text', value: p?.number ?? '', placeholder: t('partNumberPh') });
  const group = selectOf(PART_GROUPS.map((g) => [g, t('partGroups')[g]]), p?.group ?? 'filter');
  const unit = selectOf([['each', t('unitEach')], ['gal', t('unitGal')]], p?.unit ?? 'each');
  // Packs: how it's bought (drum, case…), in gallons or units.
  const packs = (p?.packs ?? []).map((x) => ({ ...x }));
  const packBox = el('div', 'pack-box');
  function drawPacks() {
    packBox.replaceChildren(...packs.map((x, i) => {
      const row = el('div', 'pack-row');
      const pn = Object.assign(el('input'), { type: 'text', value: x.name, placeholder: t('packNamePh') });
      const ps = numberInput(x.size);
      ps.placeholder = t('packSizePh');
      pn.addEventListener('input', () => { x.name = pn.value; });
      ps.addEventListener('input', () => { x.size = ps.value; });
      const rm = Object.assign(el('button', 'btn btn-ghost pack-rm', '×'), { type: 'button' });
      rm.setAttribute('aria-label', t('remove'));
      rm.addEventListener('click', () => { packs.splice(i, 1); drawPacks(); });
      row.append(pn, ps, rm);
      return row;
    }));
    const addPack = Object.assign(el('button', 'link-btn', t('addPack')), { type: 'button' });
    addPack.addEventListener('click', () => { packs.push({ name: '', size: '' }); drawPacks(); });
    packBox.append(addPack);
  }
  drawPacks();
  form.append(
    field(t('partName'), name), field(t('partNumber'), number), field(t('partGroup'), group), field(t('partUnit'), unit),
    field(t('packs'), packBox),
  );
  const { save, fail } = formActions(form, t('save'), {
    onDelete: p ? async () => {
      if (!confirm(t('confirmArchive', p.name))) return;
      await setDoc(doc(db, 'parts', p.id), { archived: true, updatedAt: serverTimestamp() }, { merge: true });
      $('pdlg').close();
    } : null,
  });
  body.append(form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!name.value.trim()) return fail(t('errPartName'));
    save.disabled = true;
    const data = {
      name: name.value.trim(),
      number: number.value.trim(),
      group: group.value,
      unit: unit.value,
      packs: packs.filter((x) => x.name.trim() && Number(x.size) > 0).map((x) => ({ name: x.name.trim(), size: Number(x.size) })),
      updatedAt: serverTimestamp(),
    };
    const ref = p ? doc(db, 'parts', p.id) : doc(collection(db, 'parts'));
    if (!p) Object.assign(data, { id: ref.id, createdAt: serverTimestamp() });
    try {
      await setDoc(ref, data, { merge: true });
      $('pdlg').close();
    } catch (err) {
      save.disabled = false;
      fail(t('couldNotSave', err.message));
    }
  });
}


// One kit: the parts a service uses on the trucks of one kit group.
function openKit(key, tag, label) {
  const lines = (kits[key]?.[tag] ?? []).map((l) => ({ ...l }));
  const body = partsDialog(t('kitTags')[tag], label);
  const form = pform();
  const box = el('div', 'kit-lines');
  const options = [['', t('choosePart')], ...activeParts().map((p) => [p.id, [p.name, p.number].filter(Boolean).join(' · ')])];
  function draw() {
    box.replaceChildren(...lines.map((l, i) => {
      const row = el('div', 'kit-line');
      const part = selectOf(options, l.part);
      const qty = numberInput(l.qty);
      part.addEventListener('change', () => { l.part = part.value; });
      qty.addEventListener('input', () => { l.qty = qty.value; });
      const rm = Object.assign(el('button', 'btn btn-ghost pack-rm', '×'), { type: 'button' });
      rm.setAttribute('aria-label', t('remove'));
      rm.addEventListener('click', () => { lines.splice(i, 1); draw(); });
      row.append(part, qty, rm);
      return row;
    }));
    const addLine = Object.assign(el('button', 'link-btn', t('addPartLine')), { type: 'button' });
    addLine.addEventListener('click', () => { lines.push({ part: '', qty: 1 }); draw(); });
    box.append(addLine);
  }
  draw();
  form.append(el('p', 'parts-hint', t('kitHint')), box);
  const { save, fail } = formActions(form, t('save'));
  body.append(form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const clean = lines.filter((l) => l.part && Number(l.qty) > 0).map((l) => ({ part: l.part, qty: Number(l.qty) }));
    save.disabled = true;
    try {
      await setDoc(doc(db, 'meta', 'kits'), { [key]: { [tag]: clean } }, { merge: true });
      $('pdlg').close();
    } catch (err) {
      save.disabled = false;
      fail(t('couldNotSave', err.message));
    }
  });
}

// Shrinks a receipt photo to fit in a Firestore document (under ~700 KB).
async function shrinkPhoto(file) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 1400 / Math.max(img.width, img.height));
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  let quality = 0.7;
  let url = canvas.toDataURL('image/jpeg', quality);
  while (url.length > 700000 && quality > 0.3) { quality -= 0.15; url = canvas.toDataURL('image/jpeg', quality); }
  return url;
}

const savedVendors = () => {
  const counts = new Map();
  for (const r of receipts) if (r.vendor) counts.set(r.vendor, (counts.get(r.vendor) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
};

// A receipt: photo, store, date, and its lines. A line is a stocked part
// (goes on the shelf) or anything else, charged to a truck or the shop.
// Lines the reader couldn't place show what it read and why; they stay on
// the receipt (adding nothing to stock) until someone picks where they go.
// A line has somewhere to go: the shelf, a truck, the shop, or (repair parts,
// labor, cores, returns the reader sorted) the pool the AI matches from.
const linePlaced = (l) => Boolean(l.part || l.to) || (!l.flags?.length && [...POOL_KINDS, 'credit'].includes(l.kind));

// The lines admin changed from what the reader read, as corrections docs.
function readingCorrections(before, after) {
  const truck = (l) => (l.vehicleId ? unitName(l.vehicleId) : l.for?.[0]?.name ?? null);
  const place = (l) => ({ part: l.part || null, kind: l.part ? 'stock' : lineKind(l), truck: truck(l), qty: Number(l.qty) || 0, price: l.price ?? null });
  const same = (a, b) => a.part === b.part && a.kind === b.kind && a.truck === b.truck && a.qty === b.qty && a.price === b.price;
  const base = { type: 'reading', vendor: after.vendor || before.vendor || null };
  const at = new Date().toISOString();
  const old = new Map((before.lines ?? []).map((l, i) => [l.id ?? `i${i}`, l]));
  const out = [];
  for (const l of after.lines) {
    const o = old.get(l.id);
    old.delete(l.id);
    if (o && same(place(o), place(l))) continue;
    out.push({ ...base, at, text: l.text || o?.text || '', partNumber: l.partNumber ?? o?.partNumber ?? null, before: o ? place(o) : null, after: place(l) });
  }
  for (const o of old.values()) out.push({ ...base, at, text: o.text ?? '', partNumber: o.partNumber ?? null, before: place(o), after: null });
  return out;
}

function openReceipt(id) {
  const r = id ? receipts.find((x) => x.id === id) : null;
  const body = partsDialog(r ? (r.vendor || t('receipt')) : t('newReceipt'), r ? dateText(r.date) : null);
  if (r?.note) body.append(el('p', 'receipt-note', t('buyerNote', r.note)));
  if (r) body.append(receiptDates(r), ...openLinesBox(r));
  const form = pform();
  const today = new Date().toLocaleDateString('en-CA');
  const state = {
    photo: null, // new photo (data URL)
    vendor: r?.vendor ?? '',
    lines: (r?.lines ?? [{ part: '', qty: '', price: '' }]).map((l, i) => ({ ...l, id: l.id ?? (r ? `i${i}` : null), packSize: 1, packQty: l.qty })),
  };

  // Photo: take one now, or see the saved one.
  const photoBox = el('div', 'receipt-photo');
  const fileInput = Object.assign(el('input'), { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const takeBtn = Object.assign(el('button', 'btn btn-ghost photo-btn', r?.hasPhoto ? t('retakePhoto') : t('takePhoto')), { type: 'button' });
  // The buyer's photo stays; only a receipt typed here can take one.
  takeBtn.hidden = Boolean(r && (r.source || r.uploadedBy || r.readAt));
  const preview = Object.assign(el('img', 'receipt-img'), { alt: t('receipt'), hidden: true });
  takeBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    takeBtn.disabled = true;
    try {
      state.photo = await shrinkPhoto(file);
      preview.src = state.photo;
      preview.hidden = false;
      takeBtn.textContent = t('retakePhoto');
    } catch (err) {
      showAppError(`Could not read the photo: ${err.message}`);
    } finally {
      takeBtn.disabled = false;
    }
  });
  if (r?.hasPhoto) {
    getDoc(doc(db, 'receiptPhotos', r.id)).then((snap) => {
      if (!state.photo && snap.exists()) { preview.src = snap.data().data; preview.hidden = false; }
    }).catch(() => {});
  }
  preview.addEventListener('click', () => { if (preview.src) window.open(preview.src, '_blank'); });
  photoBox.append(takeBtn, fileInput, preview);

  const date = Object.assign(el('input'), { type: 'date', required: true, max: today, value: r?.date ?? today });
  const time = Object.assign(el('input'), { type: 'time', value: r?.time ?? '' });
  const when = el('div', 'receipt-when');
  when.append(field(t('datesReceipt'), date), field(t('timeLabel'), time));
  const vendor = combo(state.vendor, (v) => { state.vendor = v; }, {
    options: savedVendors, placeholder: t('vendorPh'), newText: (v) => t('newVendor', v), emptyText: t('noVendorsYet'),
  });
  const vendorWrap = el('div', 'field');
  vendorWrap.append(el('span', null, t('vendor')), vendor.wrap);

  // Where a line goes: a kind (repair parts go to the pool, where the AI
  // finds their repair or service), or a part for a known truck. Nothing goes
  // on a shelf now; an older line already on one keeps that choice.
  const truckOptions = [...vehicles].sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true })).map((v) => [`truck:${v.id}`, v.name]);
  const kindOptions = ['part', 'labor', 'core', 'fee', 'supplies', 'tool', 'credit', 'paperwork'].map((k) => [`kind:${k}`, t('kindOpt')[k]]);
  const partOptions = [['', t('choosePart')], ...kindOptions, ...truckOptions.map(([v, n]) => [v, t('forTruck', n)])];
  const optionsFor = (l) => (l.part ? [[`part:${l.part}`, partById(l.part)?.name ?? l.part], ...partOptions] : partOptions);
  const linesBox = el('div', 'receipt-lines');
  const tax = numberInput(r?.tax ?? '');
  const feesNow = r?.feesTotal ?? (r?.fees ?? []).reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
  const fees = numberInput(feesNow || '', { step: '0.01' });
  const totalText = el('div', 'receipt-sum');
  const lineValue = (l) => (l.part ? `part:${l.part}` : l.to === 'truck' ? `truck:${l.vehicleId}`
    : linePlaced(l) ? `kind:${lineKind(l)}` : '');
  function updateTotal() {
    const sum = state.lines.reduce((s, l) => s + (Number(l.price) || 0), 0) + (Number(tax.value) || 0) + (Number(fees.value) || 0);
    totalText.textContent = t('receiptTotal', money(sum));
  }
  function drawLines() {
    linesBox.replaceChildren(...state.lines.map((l, i) => {
      const row = el('div', 'receipt-line');
      const what = selectOf(optionsFor(l), lineValue(l));
      const part = () => partById(l.part);
      const text = Object.assign(el('input'), { type: 'text', value: l.text ?? '', placeholder: t('lineTextPh') });
      text.hidden = Boolean(l.part) || !lineValue(l);
      // Quantity, in packs when the part has them ("2 drums" = 110 gal).
      const qty = numberInput(l.packQty);
      qty.placeholder = t('qty');
      const packOptions = () => (part() ? [[1, part().unit === 'gal' ? 'gal' : t('unitEachShort')], ...(part().packs ?? []).map((p) => [p.size, `${p.name} (${p.size})`])] : [[1, t('unitEachShort')]]);
      const pack = selectOf(packOptions(), l.packSize);
      pack.hidden = !part()?.packs?.length && part()?.unit !== 'gal';
      const price = numberInput(l.price, { step: '0.01' });
      price.placeholder = t('linePrice');
      const sync = () => { l.qty = qty.value === '' ? '' : Number(qty.value) * Number(l.packSize || 1); };
      what.addEventListener('change', () => {
        const [type, ref] = what.value.split(':');
        const keepKind = [...POOL_KINDS, 'credit'].includes(l.kind) ? l.kind : 'part';
        Object.assign(l, type === 'part' ? { part: ref, kind: 'stock', to: 'stock', vehicleId: null }
          : type === 'truck' ? { part: null, kind: keepKind, to: 'truck', vehicleId: ref }
            : type === 'kind' ? { part: null, kind: ref, to: SHOP_KINDS.includes(ref) ? 'shop' : null, vehicleId: null }
              : { part: null, to: null, vehicleId: null });
        // A choice settles what the reader wasn't sure of.
        if (what.value) l.flags = [];
        l.packSize = 1;
        l.truckFrom = null;
        l.truckChoices = null;
        sync();
        drawLines();
      });
      text.addEventListener('input', () => { l.text = text.value; });
      qty.addEventListener('input', () => { l.packQty = qty.value; sync(); });
      pack.addEventListener('change', () => { l.packSize = Number(pack.value); sync(); });
      price.addEventListener('input', () => { l.price = price.value; updateTotal(); });
      const rm = Object.assign(el('button', 'btn btn-ghost pack-rm', '×'), { type: 'button' });
      rm.setAttribute('aria-label', t('remove'));
      rm.addEventListener('click', () => { state.lines.splice(i, 1); drawLines(); updateTotal(); });
      const nums = el('div', 'receipt-nums');
      nums.append(qty, pack, price, rm);
      // What the reader saw, and why it's waiting (until a choice is made).
      if (!linePlaced(l) && (l.flags?.length || l.text)) {
        row.classList.add('needs-choice');
        row.prepend(el('p', 'line-read', `${t('readAs')}: ${l.text}${l.partNumber ? ` (${l.partNumber})` : ''}`));
        if (l.flags?.length) row.append(el('p', 'need-missing', l.flags.map((f) => t('lineFlags')[f] ?? f).join(' · ')));
        if (l.suggestedPart && partById(l.suggestedPart)) row.append(el('p', 'line-for', t('maybePart', partById(l.suggestedPart).name)));
      }
      row.append(what, text, nums);
      if (l.for?.length) row.append(el('p', 'line-for', t('forTrucks', l.for.map((u) => u.name).join(', '))));
      return row;
    }));
    const addLine = Object.assign(el('button', 'link-btn', t('addLine')), { type: 'button' });
    addLine.addEventListener('click', () => { state.lines.push({ part: '', qty: '', price: '', packSize: 1, packQty: '' }); drawLines(); });
    linesBox.append(addLine);
  }
  drawLines();
  tax.addEventListener('input', updateTotal);
  updateTotal();

  fees.addEventListener('input', updateTotal);
  const feesField = field(t('feesLabel'), fees);
  if (r?.fees?.length) feesField.append(el('span', 'parts-hint', t('feesRead', r.fees.map((f) => `${f.label} ${money(f.amount)}`).join(', '))));
  form.append(photoBox, when, vendorWrap, el('div', 'section-title', t('lines')), linesBox, field(t('tax'), tax), feesField, totalText);
  const { save, fail } = formActions(form, t('saveReceipt'), {
    onDelete: r ? async () => {
      if (!confirm(t('confirmDeleteReceipt'))) return;
      const batch = writeBatch(db);
      batch.delete(doc(db, 'receipts', r.id));
      batch.delete(doc(db, 'receiptPhotos', r.id));
      await batch.commit();
      $('pdlg').close();
    } : null,
  });
  body.append(form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    // Decided lines need a quantity; read lines still undecided are kept.
    const lines = state.lines.filter((l) => l.part || l.to || l.kind || l.flags?.length);
    const decided = lines.filter(linePlaced);
    if (!lines.length && r?.status !== 'waiting') return fail(t('errNoLines'));
    const bad = decided.find((l) => !(Number(l.qty) > 0));
    if (bad) return fail(t('errLineQty'));
    if (decided.some((l) => !l.part && !(l.text ?? '').trim())) return fail(t('errLineText'));
    save.disabled = true;
    const taxAmount = Number(tax.value) || 0;
    const feesAmount = Math.round((Number(fees.value) || 0) * 100) / 100;
    const total = lines.reduce((s, l) => s + (Number(l.price) || 0), 0) + taxAmount + feesAmount;
    const priceOf = (l) => (l.price === '' || l.price == null ? null : Number(l.price));
    // Each line's real cost: its price plus its share of tax and fees.
    const costs = landedCosts(lines.map((l) => ({ price: priceOf(l) })), taxAmount + feesAmount);
    const ref = r ? doc(db, 'receipts', r.id) : doc(collection(db, 'receipts'));
    const data = {
      id: ref.id,
      date: date.value,
      time: time.value || null,
      vendor: state.vendor.trim() ? canonicalName(state.vendor, savedVendors()) : '',
      lines: lines.map((l, i) => {
        const placed = linePlaced(l);
        return {
          id: l.id || Math.random().toString(36).slice(2, 10),
          part: l.part || null,
          kind: l.part ? 'stock' : lineKind(l),
          // The receipt's own wording is kept for lines the reader filled in.
          text: (l.part && !l.flags ? partById(l.part)?.name : l.text?.trim()) || partById(l.part)?.name || '',
          partNumber: l.partNumber ?? null,
          qty: Number(l.qty) || 0,
          price: priceOf(l),
          cost: costs[i],
          to: l.part ? 'stock' : l.to ?? null,
          vehicleId: l.to === 'truck' ? l.vehicleId : null,
          for: l.for?.length ? l.for : null,
          truckFrom: l.to === 'truck' || l.for?.length ? l.truckFrom ?? null : null,
          flags: placed ? [] : l.flags ?? [],
          suggestedPart: placed ? null : l.suggestedPart ?? null,
          truckChoices: placed ? null : l.truckChoices ?? null,
          ...(l.tire != null ? { tire: l.tire, unitOnReceipt: l.unitOnReceipt ?? null } : {}),
        };
      }),
      // Still waiting for a person while any read line has nowhere to go.
      status: r?.status === 'waiting' && !lines.length ? 'waiting' : lines.some((l) => !linePlaced(l)) ? 'review' : 'read',
      tax: tax.value === '' ? null : Number(tax.value),
      // The fees as read, unless admin changed the amount.
      fees: feesAmount === Math.round(feesNow * 100) / 100 && r?.fees ? r.fees : feesAmount ? [{ label: t('feesWord'), amount: feesAmount }] : [],
      feesTotal: feesAmount,
      total: Math.round(total * 100) / 100,
      // Who sent it comes from WhatsApp, the text or the upload; a receipt
      // typed here is admin's.
      ...(r ? {} : { uploadedBy: rememberedName() || null }),
      hasPhoto: Boolean(state.photo || r?.hasPhoto),
      updatedAt: serverTimestamp(),
      ...(r ? {} : { createdAt: serverTimestamp() }),
    };
    const batch = writeBatch(db);
    batch.set(ref, data, { merge: true });
    if (state.photo) batch.set(doc(db, 'receiptPhotos', ref.id), { data: state.photo });
    // What admin changed in what the AI read: the reader learns from it.
    if (r?.readAt) for (const c of readingCorrections(r, data)) batch.set(doc(collection(db, 'corrections')), c);
    try {
      await batch.commit();
      $('pdlg').close();
    } catch (err) {
      save.disabled = false;
      fail(t('couldNotSave', err.message));
    }
  });
}

// ---- Trailers: popup, tire positions, Record trailer work -----------------------
// Trailers only get tire changes and repairs. Tires are tracked by position
// (8 on a tandem with duals); their miles come from the trailer's GPS miles.

const trailerEntries = (id) => serviceLog.filter((e) => e.assetType === 'trailer' && e.vehicleId === id);
const trailerById = (id) => trailers.find((x) => x.id === id);

// Top-down drawing: front at the top, driver side (left) on the left.
// Each tile shows its position and the miles on that tire; in the form a tap selects it.
// `layout` is one row per axle: { label, left: [positions], right: [positions] }.
const trailerLayout = () => ['1', '2'].map((n) => ({ label: `${t('axle')} ${n}`, left: [`${n}LO`, `${n}LI`], right: [`${n}RI`, `${n}RO`] }));
const truckLayout = () => [
  { label: t('steerShort'), left: ['SL'], right: ['SR'] },
  ...['1', '2'].map((n) => ({ label: `${t('driveShort')} ${n}`, left: [`${n}LO`, `${n}LI`], right: [`${n}RI`, `${n}RO`] })),
];

function tireDiagram(status, {
  selected = null, onToggle = null, layout = trailerLayout(), nameOf = positionName,
  isWorn = (pos, st) => st?.miles != null && st.miles >= tireLimit(),
} = {}) {
  const wrap = el('div', 'tire-diagram');
  wrap.append(el('div', 'tire-front', `▲ ${t('front')}`));
  const head = el('div', 'tire-row tire-head');
  head.append(el('span'), el('span', 'tire-side', t('left')), el('span', 'tire-gap'), el('span', 'tire-side', t('right')));
  wrap.append(head);
  for (const axle of layout) {
    const row = el('div', 'tire-row');
    row.append(el('span', 'tire-axle', axle.label));
    const side = (positions) => {
      const g = el('div', `tire-pair${positions.length === 1 ? ' single' : ''}`);
      for (const pos of positions) {
        const st = status[pos];
        const tile = el(onToggle ? 'button' : 'div', `tire${selected?.has(pos) ? ' on' : ''}${st?.recorded ? '' : ' unrecorded'}${isWorn(pos, st) ? ' worn' : ''}`);
        if (onToggle) {
          tile.type = 'button';
          tile.setAttribute('aria-pressed', String(Boolean(selected?.has(pos))));
          tile.addEventListener('click', () => onToggle(pos));
        }
        tile.title = nameOf(pos, getLang());
        const dual = pos.length === 3;
        tile.append(
          el('span', 'tire-pos', dual ? (pos[2] === 'O' ? t('outerShort') : t('innerShort')) : axle.label),
          el('span', 'tire-mi', st?.miles != null ? `${fmt.format(st.miles)} mi` : '—'),
        );
        if (st && !st.recorded) tile.append(el('span', 'tire-note', t('noRecordShort')));
        else if (st?.since) tile.append(el('span', 'tire-note', dateText(st.since)));
        const brand = st?.entry?.tireBrands?.[pos];
        if (brand) tile.append(el('span', 'tire-note tire-brand', brand));
        g.append(tile);
      }
      return g;
    };
    row.append(side(axle.left), el('span', 'tire-gap'), side(axle.right));
    wrap.append(row);
  }
  return wrap;
}

// Brand of each tire changed: required, one box per tire. Each box is a
// creatable combobox: type or pick from the list, and a brand typed for the
// first time joins the list once the record is saved (the list is every
// brand already in the service log, most used first).
const savedBrands = () => savedValues((e) => Object.values(e.tireBrands ?? {}));

// Compare names ignoring case, extra spaces and accents ("hector" = "Héctor").
const plainName = (x) => x.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const sameName = (a, b) => plainName(a) === plainName(b);

// A typed value in the list's spelling ("michelin" -> "Michelin"); a new one
// tidied up (extra spaces, all-lowercase words capitalized).
function canonicalName(typed, list) {
  const clean = typed.trim().replace(/\s+/g, ' ');
  const known = list.find((x) => sameName(x, clean));
  if (known) return known;
  return clean === clean.toLowerCase() ? clean.replace(/(^|\s)(\p{L})/gu, (m, sp, ch) => sp + ch.toUpperCase()) : clean;
}
const canonicalBrand = (typed, list = savedBrands()) => canonicalName(typed, list);

// Most-used-first list of the values in a service log field (tire brands, names).
function savedValues(valuesOf) {
  const counts = [];
  for (const e of serviceLog) {
    for (const raw of valuesOf(e)) {
      const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
      if (!name) continue;
      const c = counts.find((x) => sameName(x.name, name));
      if (c) c.n += 1; else counts.push({ name, n: 1 });
    }
  }
  return counts.sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).map((c) => c.name);
}

// A creatable combobox: type, or pick from `options()`; a value typed for the
// first time joins the list once a record with it is saved.
function combo(value, onChange, { options, placeholder, newText, emptyText }) {
  const wrap = el('div', 'combo');
  const input = Object.assign(el('input'), { type: 'text', value, placeholder, autocomplete: 'off' });
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'false');
  const toggle = Object.assign(el('button', 'combo-toggle', '▾'), { type: 'button', tabIndex: -1 });
  toggle.setAttribute('aria-label', placeholder);
  const list = el('div', 'combo-list');
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  const set = (v) => { input.value = v; onChange(v); };
  function draw() {
    const q = input.value.trim();
    const all = options();
    const matches = all.filter((x) => !q || plainName(x).includes(plainName(q)));
    list.replaceChildren();
    for (const x of matches) {
      const opt = Object.assign(el('button', 'combo-option', x), { type: 'button' });
      opt.setAttribute('role', 'option');
      opt.addEventListener('mousedown', (e) => e.preventDefault()); // keep the keyboard up
      opt.addEventListener('click', () => { set(x); close(); });
      list.append(opt);
    }
    if (q && !all.some((x) => sameName(x, q))) list.append(el('div', 'combo-new', newText(canonicalName(q, all))));
    if (!list.childElementCount) list.append(el('div', 'combo-new', emptyText));
  }
  function open() { draw(); list.hidden = false; input.setAttribute('aria-expanded', 'true'); }
  function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); }
  input.addEventListener('focus', open);
  input.addEventListener('input', () => { onChange(input.value); open(); });
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') { e.preventDefault(); close(); }
  });
  toggle.addEventListener('mousedown', (e) => e.preventDefault());
  toggle.addEventListener('click', () => { if (list.hidden) { input.focus(); open(); } else close(); });
  wrap.append(input, toggle, list);
  return { wrap, input };
}

const brandCombo = (value, onChange) => combo(value, onChange, {
  options: savedBrands, placeholder: t('brand'), newText: (b) => t('newBrand', b), emptyText: t('noBrandsYet'),
});

// "Logged by": the names already in the log, most used first; this phone's
// last name is filled in.
const savedNames = () => savedValues((e) => [e.loggedBy]);
function loggedByField() {
  const state = { value: rememberedName() };
  const c = combo(state.value, (v) => { state.value = v; }, {
    options: savedNames, placeholder: t('yourName'), newText: (n) => t('newName', n), emptyText: t('noNamesYet'),
  });
  const wrap = el('div', 'field wide');
  wrap.append(el('span', null, t('loggedBy')), c.wrap);
  // The name as saved: in the list's spelling when it's someone already there.
  return { wrap, value: () => (state.value.trim() ? canonicalName(state.value, savedNames()) : '') };
}

function brandFields(order, nameOf, brands) {
  const box = el('div', 'tire-brands');
  if (!order.length) return box;
  box.append(el('div', 'section-title', t('tireBrandsTitle')));
  const inputs = order.map((pos) => {
    const combo = brandCombo(brands[pos] ?? '', (v) => { brands[pos] = v; });
    combo.input.dataset.pos = pos;
    const row = el('div', 'tire-brand-row');
    row.append(el('span', 'tire-brand-pos', nameOf(pos, getLang())), combo.wrap);
    box.append(row);
    return combo.input;
  });
  // Usually every new tire is the same brand: one tap copies the first box.
  if (order.length > 1) {
    const same = Object.assign(el('button', 'link-btn', t('sameForAll')), { type: 'button' });
    same.addEventListener('click', () => {
      const first = inputs[0].value.trim();
      if (!first) { inputs[0].focus(); return; }
      inputs.forEach((i) => { i.value = first; brands[i.dataset.pos] = first; });
    });
    box.append(same);
  }
  return box;
}
// Tires left without a brand (the form won't save until each has one).
const missingBrands = (order, brands) => order.filter((p) => !(brands[p] ?? '').trim());
const withBrands = (order, nameOf, brands) => order.map((p) => `${nameOf(p, 'en')} (${brands[p]})`).join(', ');
// Brands as saved: in the list's spelling when it's a known brand.
const savedTireBrands = (order, brands) => {
  const list = savedBrands();
  return Object.fromEntries(order.map((p) => [p, canonicalBrand(brands[p], list)]));
};

// A truck's tire drawing, with its own steer / drive limits.
const truckTireDiagram = (v, opts = {}) => tireDiagram(v.tires, {
  ...opts,
  layout: truckLayout(),
  nameOf: truckPositionName,
  isWorn: (pos, st) => st?.miles != null && st.miles >= limitFor(pos, truckTireLimits()),
});

// Truck page: when the batteries were last replaced.
function batterySection(v) {
  const box = el('section', 'truck-batteries');
  const last = (visitsByTruck.get(v.id) ?? []).filter((e) => e.type === 'batteries')
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.miles ?? 0) - (a.miles ?? 0))[0];
  box.append(el('h3', 'section-title', t('batteriesSection')));
  box.append(el('p', 'item-meta', last
    ? t('batteriesLast', dateText(last.date), last.miles != null ? fmt.format(Math.round(last.miles)) : null, last.batteries)
    : t('batteriesNone')));
  return box;
}

// Truck page section: the drawing plus where the miles start.
function truckTiresSection(v) {
  const box = el('section', 'truck-tires');
  box.append(el('h3', 'section-title', t('tiresTitle')), truckTireDiagram(v));
  const start = truckTireStarts[v.id];
  box.append(el('p', 'item-meta', start ? t('truckTiresStart', dateText(start.startedAt)) : t('truckTiresSoon')));
  return box;
}

function openTrailer(id) {
  openTrailerId = id;
  openTruckId = null;
  renderTrailer();
  showDialog($('truck'));
}

function renderTrailer() {
  const c = trailerById(openTrailerId);
  if (!c) { $('truck').close(); return; }
  const m = trailerMilesById[c.id];
  $('t-title').textContent = c.name;
  $('t-close').textContent = t('close');
  $('t-sub').textContent = [t('trailer'), m ? t('trailerMiles', fmt.format(Math.round(m.miles)), dateText(m.startedAt)) : null].filter(Boolean).join(' · ');
  const body = $('t-body');
  body.replaceChildren();
  if (currentTab() === 'shop') {
    const btn = el('button', 'btn btn-log', t('trailerWork'));
    btn.type = 'button';
    btn.addEventListener('click', () => openTrailerWork(c.id));
    body.append(btn);
  }
  const here = atShop({ lat: c.latitude, lon: c.longitude, speedMph: c.speedMph });
  body.append(el('p', 'muted truck-where', c.local ? t('cpNoTracker') : `📍 ${here ? t('atShop') : c.location || '—'} · ${timeAgo(c.lastReportedAt)}`));
  body.append(todoSection({ id: c.id, name: c.name, local: c.local, todos: openTodos(c.id), unitType: 'trailer' }));
  if (currentTab() !== 'shop') body.append(complianceBox(c.id, true));
  body.append(el('h3', 'section-title', t('tiresTitle')), tireDiagram(tireStatus(trailerEntries(c.id), m)));
  if (m) body.append(el('p', 'item-meta', t('milesStart', dateText(m.startedAt))));
  body.append(el('h3', 'section-title', t('history')));
  const entries = trailerEntries(c.id).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.loggedAtMs ?? 0) - (a.loggedAtMs ?? 0));
  if (!entries.length) body.append(el('p', 'muted', t('noHistory')));
  for (const e of entries.slice(0, 20)) {
    const item = el('div', 'item');
    const name = el('div', 'item-name');
    if (e.type === 'repair') name.append(el('span', 'badge badge-repair', t('repair')), ' ');
    name.append(el('span', null, e.itemName));
    item.append(name, el('div', 'item-meta', [dateText(e.date), e.miles != null && `${fmt.format(Math.round(e.miles))} mi`,
      e.loggedBy, e.note].filter(Boolean).join(' · ')));
    body.append(item);
  }
}

function openTrailerWork(trailerId) {
  work = { kind: 'trailer', trailerId, tires: new Set(), brands: {}, repair: false };
  buildWork();
  showDialog($('work'));
}

function buildTrailerWork() {
  const c = work.trailerId && trailerById(work.trailerId);
  $('w-close').textContent = t('close');
  $('w-title').textContent = c ? c.name : t('trailerWork');
  const m = c && trailerMilesById[c.id];
  $('w-sub').textContent = c ? [t('trailerWork'), m && `${fmt.format(Math.round(m.miles))} mi`].filter(Boolean).join(' · ') : t('pickTrailer');
  const body = $('w-body');
  body.replaceChildren();

  // No trailer yet: pick one (trailers parked in the yard first).
  if (!c) {
    const select = el('select', 'truck-pick');
    select.append(Object.assign(el('option', null, t('chooseTrailer')), { value: '' }));
    const inYard = (x) => atShop({ lat: x.latitude, lon: x.longitude, speedMph: x.speedMph });
    [...trailers].sort((a, b) => Number(inYard(b)) - Number(inYard(a))
      || String(a.name).localeCompare(String(b.name), undefined, { numeric: true }))
      .forEach((x) => select.append(Object.assign(el('option', null, `${x.name}${inYard(x) ? ` · ${t('atShop')}` : ''}`), { value: x.id })));
    select.addEventListener('change', () => { if (select.value) { work.trailerId = select.value; buildWork(); } });
    body.append(field(t('trailer'), select));
    return;
  }

  const form = el('form', 'work-form');
  const today = new Date().toLocaleDateString('en-CA');
  const save = Object.assign(el('button', 'btn btn-save', t('save')), { type: 'submit' });
  const status = tireStatus(trailerEntries(c.id), m);

  // 1. Tires changed: tap the tiles.
  const tires = el('div', 'work-tires');
  const drawTires = () => {
    tires.replaceChildren(el('div', 'section-title', t('tiresChanged')), el('p', 'muted', t('tapTires')),
      tireDiagram(status, {
        selected: work.tires,
        onToggle: (pos) => { if (work.tires.has(pos)) work.tires.delete(pos); else work.tires.add(pos); drawTires(); count(); },
      }),
      brandFields(TIRE_POSITIONS.filter((p) => work.tires.has(p)), positionName, work.brands));
  };
  // 2. Repairs.
  const jobs = el('fieldset', 'work-jobs');
  const repairBox = el('div', 'repair-box');
  const repairText = Object.assign(el('textarea'), { rows: 2, placeholder: t('repairPlaceholder') });
  repairBox.append(field(t('repair'), repairText));
  repairBox.hidden = true;
  const setRepair = (on) => {
    work.repair = on;
    repairBox.hidden = !on;
    count();
  };
  const repairRow = checkRow(t('repairOther'), false, (on) => { setRepair(on); if (on) repairText.focus(); });
  jobs.append(repairRow, repairBox);
  // The repairs set for this visit: ticking one turns on the repair and
  // writes it in; saving closes it, tied to this work.
  const todos = openTodos(c.id);
  work.todosDone ??= new Set();
  const todoBox = el('div', 'work-todos');
  if (todos.length) {
    todoBox.append(el('div', 'section-title', t('todoTitle')), el('p', 'muted', t('todoInWork')));
    for (const x of todos) {
      todoBox.append(checkRow(x.text, false, (checked) => {
        const lines = repairText.value.split('\n').map((s) => s.trim()).filter(Boolean);
        if (checked) {
          work.todosDone.add(x.id);
          if (!lines.includes(x.text)) repairText.value = [...lines, x.text].join('\n');
          if (!work.repair) { repairRow.querySelector('input').checked = true; setRepair(true); }
        } else {
          work.todosDone.delete(x.id);
          repairText.value = lines.filter((s) => s !== x.text).join('\n');
        }
      }, null, 'due-overdue'));
    }
  }
  // 3. When and who.
  const date = Object.assign(el('input'), { type: 'date', required: true, max: today, value: today });
  const note = Object.assign(el('input'), { type: 'text', placeholder: t('notePlaceholder') });
  const who = loggedByField();
  const wide = (f) => { f.classList.add('wide'); return f; };
  const details = el('div', 'work-details');
  details.append(wide(field(t('date'), date)), wide(field(t('note'), note)), who.wrap);
  const error = el('p', 'form-error');
  error.hidden = true;
  const cancel = Object.assign(el('button', 'btn btn-ghost btn-cancel', t('cancel')), { type: 'button' });
  cancel.addEventListener('click', () => $('work').close());
  const actions = el('div', 'work-actions');
  actions.append(error, save, cancel);
  form.append(todoBox, tires, jobs, details, actions);
  body.append(form);
  function count() {
    const n = work.tires.size + (work.repair ? 1 : 0);
    save.textContent = n ? t('saveCount', n, c.name) : t('save');
  }
  drawTires();
  count();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fail = (msg) => { error.textContent = msg; error.hidden = false; error.scrollIntoView({ block: 'nearest' }); };
    const repair = repairText.value.trim();
    if (!work.tires.size && !work.repair) return fail(t('errTrailer'));
    if (work.repair && !repair) return fail(t('errRepair'));
    const changed = TIRE_POSITIONS.filter((p) => work.tires.has(p));
    if (missingBrands(changed, work.brands).length) {
      tires.querySelector(`input[data-pos="${missingBrands(changed, work.brands)[0]}"]`)?.focus();
      return fail(t('errBrand'));
    }
    if (date.value > today) return fail(t('errFuture'));
    save.disabled = true;
    save.textContent = t('saving');
    const loggedBy = who.value();
    if (loggedBy) rememberName(loggedBy);
    const common = {
      assetType: 'trailer',
      vehicleId: c.id,
      vehicleName: c.name,
      date: date.value,
      miles: Math.round(milesOn(m, date.value)),
      hours: null,
      note: note.value.trim(),
      loggedBy: loggedBy || null,
      milesSource: 'samsara-gps',
      source: 'app',
      services: [],
      loggedAt: serverTimestamp(),
    };
    const batch = writeBatch(db);
    const refs = [];
    if (work.tires.size) {
      const order = TIRE_POSITIONS.filter((p) => work.tires.has(p));
      const ref = doc(collection(db, 'serviceLog'));
      // Log text stays in English, like the truck records.
      batch.set(ref, {
        ...common, tires: order,
        tireBrands: savedTireBrands(order, work.brands),
        itemName: `Tires changed: ${withBrands(order, positionName, savedTireBrands(order, work.brands))}`,
      });
      refs.push(ref);
    }
    if (work.repair) {
      const ref = doc(collection(db, 'serviceLog'));
      batch.set(ref, { ...common, type: 'repair', itemName: repair });
      refs.push(ref);
    }
    const todosClosed = todos.filter((x) => work.todosDone.has(x.id));
    for (const x of todosClosed) {
      batch.set(doc(db, 'repairTodos', x.id), { status: 'done', doneAt: serverTimestamp(), doneBy: loggedBy || null, logId: refs.at(-1)?.id ?? null }, { merge: true });
    }
    // Worked out before closing the form (closing clears `work`).
    const summary = [work.tires.size ? t('tiresChanged') : null, work.repair ? t('repairWord') : null].filter(Boolean).join(' + ');
    try {
      await batch.commit();
      $('work').close();
      const matching = startMatchingSoon();
      showUndo(t('saved', c.name, summary), async () => {
        matching.cancel();
        const undo = writeBatch(db);
        refs.forEach((ref) => undo.delete(ref));
        todosClosed.forEach((x) => undo.set(doc(db, 'repairTodos', x.id), { status: 'open', doneAt: null, doneBy: null, logId: null }, { merge: true }));
        await undo.commit();
      });
    } catch (err) {
      save.disabled = false;
      count();
      fail(t('couldNotSave', err.message));
    }
  });
}

// New work starts the matching run (twilio/start-matching.js), so what was
// bought for it is tied to it in a minute or two instead of the next hourly
// run. Sent once the Undo has passed; nothing is sent if it's undone.
const START_MATCHING_URL = 'https://receipts-4564.twil.io/start-matching';
function startMatchingSoon() {
  const timer = setTimeout(() => {
    // A plain form post needs no permission check from the browser; the
    // answer isn't needed (the hourly run still catches anything missed).
    fetch(START_MATCHING_URL, { method: 'POST', mode: 'no-cors', body: new URLSearchParams({ app: 'aslog' }) }).catch(() => {});
  }, 12000);
  return { cancel: () => clearTimeout(timer) };
}

// A message bar with an Undo button that disappears after 10 seconds.
let undoTimer;
// A message at the bottom of the screen, with Undo when `undo` is given.
function showUndo(message, undo) {
  const bar = $('toast');
  clearTimeout(undoTimer);
  const btn = el('button', 'btn btn-undo', t('undo'));
  btn.type = 'button';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await undo();
      bar.replaceChildren(el('span', null, t('undone')));
      undoTimer = setTimeout(() => { bar.hidden = true; }, 2500);
    } catch (err) {
      showAppError(`Could not undo: ${err.message}`);
    }
  });
  bar.replaceChildren(el('span', null, message), ...(undo ? [btn] : []));
  // An open popup sits above the page, so the bar goes inside it.
  const host = [$('pdlg'), $('work'), $('truck'), $('schedule')].find((d) => d.open) ?? document.body;
  if (bar.parentElement !== host) host.append(bar);
  bar.hidden = false;
  undoTimer = setTimeout(() => { bar.hidden = true; }, 10000);
}

function watchFleet() {
  unsubscribers.push(
    onSnapshot(
      collection(db, 'vehicles'),
      { includeMetadataChanges: true },
      (snap) => {
        // An empty result from the local cache just means we haven't
        // reached Firestore yet; keep showing "Loading…".
        if (snap.empty && snap.metadata.fromCache) return;
        vehicles = snap.docs.map((d) => d.data());
        show('fleet');
        render();
      },
      (err) => {
        console.error(err);
        if (err.code === 'permission-denied' && requireSignIn) show('not-allowed');
        else if (err.code === 'permission-denied') {
          showAppError('Firestore blocked the read. Check the rules in Firebase → Firestore Database → Rules.');
        } else showAppError(err.message);
      },
    ),
    onSnapshot(collection(db, 'maintenanceSchedules'), (snap) => {
      schedules = new Map(snap.docs.map((d) => [d.id, d.data()]));
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'serviceRecords'), (snap) => {
      records = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'trailers'), (snap) => {
      trailers = snap.docs.map((d) => d.data());
      renderTrailers();
      renderAnalytics();
      renderShop();
      if (openTrailerId) renderTrailer();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'compliance'), (snap) => {
      compliance = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'truckTires'), (snap) => {
      truckTireStarts = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'trailerMiles'), (snap) => {
      trailerMilesById = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      renderTrailers();
      renderShop();
      if (openTrailerId) renderTrailer();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'serviceLog'), (snap) => {
      serviceLog = snap.docs.map((d) => {
        // Just-saved entries count right away (estimated time until the server's).
        const e = d.data({ serverTimestamps: 'estimate' });
        return { ...e, id: d.id, loggedAtMs: e.loggedAt?.toMillis?.() ?? 0 };
      });
      visitsByTruck = Map.groupBy(serviceLog, (e) => e.vehicleId);
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'vehicleStatus'), (snap) => {
      statusDocs = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'repairTodos'), (snap) => {
      repairTodos = snap.docs.map((d) => {
        const x = d.data();
        return { ...x, id: d.id, createdMs: x.createdAt?.toMillis?.() ?? 0 };
      });
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'dutyCycles'), (snap) => {
      dutyDocs = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      render();
    }, (err) => console.error(err)),
    onSnapshot(doc(db, 'meta', 'settings'), (snap) => {
      savedSettings = snap.data() ?? {};
      render();
    }, (err) => console.error(err)),
    onSnapshot(doc(db, 'meta', 'schedules'), (snap) => {
      assignments = snap.data() ?? null;
      render();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'parts'), (snap) => {
      partsList = snap.docs.map((d) => ({ ...d.data({ serverTimestamps: 'estimate' }), id: d.id }));
      renderParts();
    }, (err) => console.error(err)),
    onSnapshot(doc(db, 'meta', 'kits'), (snap) => {
      kits = snap.data() ?? {};
      renderParts();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'receipts'), (snap) => {
      receipts = snap.docs.map((d) => {
        const r = d.data({ serverTimestamps: 'estimate' });
        return { ...r, id: d.id, createdMs: r.createdAt?.toMillis?.() ?? 0 };
      });
      renderParts();
      renderAnalytics();
      renderAdminToday();
    }, (err) => console.error(err)),
    onSnapshot(collection(db, 'itemUses'), (snap) => {
      itemUses = snap.docs.map((d) => ({ ...d.data({ serverTimestamps: 'estimate' }), id: d.id }));
      renderParts();
      renderAnalytics();
      renderAdminToday();
    }, (err) => console.error(err)),
    onSnapshot(doc(db, 'meta', 'aiMemory'), (snap) => {
      aiMemory = snap.data() ?? {};
    }, (err) => console.error(err)),
    onSnapshot(doc(db, 'meta', 'sync'), (snap) => {
      const t = snap.data()?.lastRun?.toDate();
      lastSyncIso = t ? t.toISOString() : null;
      $('last-sync').textContent = t ? `Updated ${timeAgo(lastSyncIso)}` : '';
      renderShop();
    }, () => {}),
  );
}

// Prototype mode: no sign-in, the fleet loads right away (the Firestore
// rules must allow public reads). Set requireSignIn = true to lock it down.
if (!requireSignIn) {
  show('loading');
  watchFleet();
}
else onAuthStateChanged(auth, (user) => {
  unsubscribers.forEach((u) => u());
  unsubscribers = [];
  $('user-box').hidden = !user;
  if (!user) {
    show('signed-out');
    return;
  }
  $('user-email').textContent = user.email;
  watchFleet();
});

$('sign-in').addEventListener('click', async () => {
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (err) {
    if (err.code === 'auth/popup-closed-by-user') return;
    if (err.code === 'auth/unauthorized-domain') {
      showAppError(`${location.hostname} isn't an authorized domain. Add it in Firebase → Authentication → Settings → Authorized domains.`);
    } else {
      showAppError(err.message);
    }
  }
});
$('sign-out').addEventListener('click', () => signOut(auth));
$('search').addEventListener('input', render);
addEventListener('hashchange', () => {
  if (PAGE === 'admin' && location.hash === '#analytics') { location.replace('/analytics'); return; }
  const tab = wantedTab();
  if (TABS.includes(tab) && !roleUnlocked(roleOfTab(tab))) askPassword(roleOfTab(tab));
  showTab();
  render();
});
$('admin-lock').addEventListener('submit', (e) => {
  e.preventDefault();
  const typed = $('admin-pass').value.trim().toLowerCase();
  // On the Analytics page the office's and the buyer's passwords work as well as admin's.
  const locks = [ROLE_LOCKS[lockRole], ...(ANALYTICS_PAGE && lockRole === 'admin' ? [ANALYTICS_LOCK, ROLE_LOCKS.inventory] : [])].filter(Boolean);
  const lock = locks.find((l) => [l.password, ...(l.also ?? [])].some((p) => typed === p.toLowerCase()));
  if (!lock) {
    $('admin-pass-error').hidden = false;
    $('admin-pass').select();
    return;
  }
  try { localStorage.setItem(lock.key, 'yes'); } catch { /* asked again next time */ }
  $('admin-lock').close('ok');
  showTab();
  render();
});
$('admin-pass-cancel').addEventListener('click', () => $('admin-lock').close());
// Closed without the password (Cancel or Esc): back to where they were.
$('admin-lock').addEventListener('close', () => {
  // A page opened without its password: back to the mechanic's page.
  if (PAGE !== 'mechanic' && !roleUnlocked(roleOfTab(wantedTab()))) { location.href = '/'; return; }
  if (!roleUnlocked(lockRole)) history.replaceState(null, '', location.pathname + location.search + lastAllowedHash);
  lockRole = null;
  showTab();
  render();
});
for (const b of document.querySelectorAll('#lang button')) {
  b.addEventListener('click', () => { setLang(b.dataset.lang); renderRoleSwitch(); render(); });
}
$('role-current').addEventListener('click', () => {
  const open = $('role-switch').classList.toggle('open');
  $('role-current').setAttribute('aria-expanded', String(open));
});
for (const b of document.querySelectorAll('#role-menu button')) b.addEventListener('click', () => pickRole(b.dataset.role));
// A tap anywhere else closes the phone menu.
document.addEventListener('click', (e) => {
  if (!$('role-switch').contains(e.target)) { $('role-switch').classList.remove('open'); $('role-current').setAttribute('aria-expanded', 'false'); }
});
$('tr-search').addEventListener('input', renderTrailers);
for (const th of document.querySelectorAll('th[data-trsort]')) {
  th.addEventListener('click', () => {
    trSortDir = trSortKey === th.dataset.trsort ? -trSortDir : 1;
    trSortKey = th.dataset.trsort;
    renderTrailers();
  });
}
$('log-period').addEventListener('change', () => { applyLogPeriod(); renderLog(); });
$('an-unit').addEventListener('change', () => saveAnSettings({ unit: $('an-unit').value }));
for (const b of $('an-scope').querySelectorAll('button')) b.addEventListener('click', () => saveAnSettings({ scope: b.dataset.scope }));
for (const b of $('an-modes').querySelectorAll('button')) b.addEventListener('click', () => saveAnSettings({ mode: b.dataset.mode }));
for (const id of ['log-from', 'log-to']) {
  $(id).addEventListener('change', () => { $('log-period').value = 'custom'; renderLog(); });
}
$('log-unit').addEventListener('change', renderLog);
$('log-auto').addEventListener('change', renderLog);
$('log-pdf').addEventListener('click', () => exportLog($('log-pdf')));
$('company-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter ?? $('company-form').querySelector('button');
  btn.disabled = true;
  try {
    await setDoc(doc(db, 'meta', 'settings'), {
      companyName: $('company-name').value.trim(),
      usdot: $('company-usdot').value.trim(),
      updatedAt: serverTimestamp(),
    }, { merge: true });
    btn.textContent = 'Saved';
    setTimeout(() => { btn.textContent = 'Save company info'; }, 2000);
  } catch (err) {
    showAppError(`Could not save: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});
$('tires-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter ?? $('tires-form').querySelector('button');
  const value = (id) => Math.round(Number($(id).value));
  const ids = ['tire-limit-steer', 'tire-limit-drive', 'tire-limit'];
  const bad = ids.find((id) => !(value(id) >= 10000 && value(id) <= 500000));
  if (bad) { $(bad).reportValidity(); return; }
  btn.disabled = true;
  try {
    await setDoc(doc(db, 'meta', 'settings'), {
      tireMilesSteer: value('tire-limit-steer'),
      tireMilesDrive: value('tire-limit-drive'),
      tireMilesLimit: value('tire-limit'),
      updatedAt: serverTimestamp(),
    }, { merge: true });
    btn.textContent = 'Saved';
    setTimeout(() => { btn.textContent = 'Save tire limits'; }, 2000);
  } catch (err) {
    showAppError(`Could not save: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});
applyLogPeriod();
// Each page is one person's: no role switch. Admin gets links to the others.
document.body.dataset.page = PAGE;
$('role-switch').hidden = true;
$('page-links').hidden = PAGE !== 'admin';
if (PAGE === 'inventory') document.title = 'Parts · aslog.dev';
if (PAGE === 'admin') document.title = 'Admin · aslog.dev';
if (ANALYTICS_PAGE) {
  document.body.classList.add('page-analytics');
  document.title = 'Analytics · aslog.dev';
  $('an-page-link').hidden = true;
}
if (TABS.includes(wantedTab()) && !roleUnlocked(roleOfTab(wantedTab()))) askPassword(roleOfTab(wantedTab()));
showTab();
$('t-close').addEventListener('click', () => $('truck').close());
$('s-close').addEventListener('click', () => $('schedule').close());
$('schedule').addEventListener('close', () => { openGroupKey = null; });
$('schedule').addEventListener('click', (e) => { if (e.target === $('schedule')) $('schedule').close(); });
$('truck').addEventListener('close', () => { openTruckId = null; openTrailerId = null; });
for (const b of document.querySelectorAll('#shop-side button')) b.addEventListener('click', () => setShopSide(b.dataset.side));
for (const b of document.querySelectorAll('#parts-side button')) b.addEventListener('click', () => setPartsSide(b.dataset.side));
$('p-close').addEventListener('click', () => $('pdlg').close());
$('pdlg').addEventListener('click', (e) => { if (e.target === $('pdlg')) $('pdlg').close(); });
$('shop-tr-search').addEventListener('input', () => renderShopTrailers());
$('shop-search').addEventListener('input', () => renderShop());
$('w-close').addEventListener('click', () => $('work').close());
$('work').addEventListener('close', () => { work = null; });
$('log-add').addEventListener('click', () => openWork(null));
// Clicking the dimmed backdrop closes the dialog.
$('truck').addEventListener('click', (e) => { if (e.target === $('truck')) $('truck').close(); });
for (const th of document.querySelectorAll('th[data-sort]')) {
  th.addEventListener('click', () => {
    sortDir = sortKey === th.dataset.sort ? -sortDir : 1;
    sortKey = th.dataset.sort;
    render();
  });
}
