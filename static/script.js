// Front-end logic for the Demand Forecasting Dashboard.
// Reads the scenario inputs, sends them to Flask (/forecast),
// then draws the charts and fills in the summary cards.

// Colours used by the charts
const SCENARIO_COLOR = "#2c4bb9";
const BASELINE_COLOR = "#42474d";
const ACTUAL_COLOR   = "#000000";

// Grab the elements we need (by the ids in index.html)
const periodSelect   = document.getElementById("forecast-period");
const startDateInput = document.getElementById("start-date");
const promoBox       = document.getElementById("promo");
const promo2Box      = document.getElementById("promo2");
const holidaySelect  = document.getElementById("state-holiday");
const storeTypeSelect = document.getElementById("store-type");
const schoolBox      = document.getElementById("school-holiday");
const distanceSlider = document.getElementById("competition-distance");
const distanceValue  = document.getElementById("distance-value");
const button         = document.getElementById("forecast-button");
const errorMessage   = document.getElementById("error-message");

// Sales history inputs
const storeSelect    = document.getElementById("store-select");
const storeInfoEl    = document.getElementById("store-info");
const replayBox      = document.getElementById("replay");
const replayRow      = document.getElementById("replay-row");
const averageField   = document.getElementById("average-field");
const avg7Input      = document.getElementById("avg-7");
const avg30Input     = document.getElementById("avg-30");
const uploadInput    = document.getElementById("upload-input");
const uploadClear    = document.getElementById("upload-clear");
const uploadReport   = document.getElementById("upload-report");
const fineTuneRow    = document.getElementById("finetune-row");
const fineTuneBox    = document.getElementById("fine-tune");
const fineTuneBadge  = document.getElementById("finetune-badge");

// Show the slider's current number as the user drags it
distanceSlider.addEventListener("input", () => {
  distanceValue.textContent = distanceSlider.value;
});


//  Sales history state 

let storeList = [];            // from /stores
let dataRange = null;          // { first, last, trainCutoff } from /stores
let currentStore = null;       // the chosen store object, or null (generic)
let currentUpload = null;      // { id, filename, store: {key, first_date, last_date, ...}, summary } or null

// Is there a real sales history (a Rossmann store or the user's own file)?
function hasSalesHistory() {
  return currentStore !== null || currentUpload !== null;
}

// First and last day of the sales data in use
function currentRange() {
  if (currentUpload) return { first: currentUpload.store.first_date, last: currentUpload.store.last_date };
  return dataRange;
}

// Almost every store is closed on Sundays; only Type B trades. A chosen store
// or an uploaded file uses its own record, otherwise the Store Type dropdown decides.
function closedOnSunday() {
  if (currentStore) return currentStore.closed_on_sunday;
  if (currentUpload) return currentUpload.store.closed_on_sunday;
  return storeTypeCode() !== "b";
}

// Replay mode: the real promos, holidays and closed days of the chosen period
// are used, so these manual controls are ignored and greyed out.
function replayActive() {
  return hasSalesHistory() && replayBox.checked;
}

function setLocked(el, locked) {
  const target = el.closest(".field, .toggle-row") || el;
  target.classList.toggle("locked", locked);
  el.disabled = locked;
}

function refreshLocks() {
  const replay = replayActive();
  setLocked(promoBox, replay);
  setLocked(holidaySelect, replay);
  setLocked(schoolBox, replay);
  setLocked(storeTypeSelect, currentStore !== null);
  // Fine-tuning is only offered for an uploaded file
  fineTuneRow.hidden = currentUpload === null;
  if (currentUpload === null) fineTuneBox.checked = false;
  setLocked(distanceSlider, currentStore !== null);
  // A day picker only shows while its switch is on (and not while replaying real days)
  promoPicker.block.hidden  = replay || !promoBox.checked;
  statePicker.block.hidden  = replay || holidaySelect.value === "None";
  schoolPicker.block.hidden = replay || !schoolBox.checked;
}


//  Day pickers: promo days, state holiday days, school holiday days 
// Each picker is a small calendar of the forecast window. Click a date to mark it.

const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                     "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Date -> "YYYY-MM-DD" using local date parts (toISOString would shift the day by time zone)
function toISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// "YYYY-MM-DD" -> Date at local midnight
function parseISO(text) {
  const [y, m, d] = text.split("-").map(Number);
  return new Date(y, m - 1, d);
}

// Monday = 0 ... Sunday = 6
function weekdayIndex(date) {
  return (date.getDay() + 6) % 7;
}

// Tomorrow in the user's own time zone
function setDefaultStartDate() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  startDateInput.value = toISO(tomorrow);
}

// Every real date in the forecast window ([] if the start date is empty or invalid)
function getForecastDates() {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDateInput.value)) return [];
  const start = parseISO(startDateInput.value);
  if (isNaN(start)) return [];

  const days = Number(periodSelect.value);
  const dates = [];
  for (let i = 0; i < days; i++) {
    dates.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  }
  return dates;
}

// Closed days (Sundays for most stores): nothing happens there, so they cannot be marked
function isClosed(date) {
  return closedOnSunday() && weekdayIndex(date) === 6;
}

// Build one picker for the block with this id. `meaning` completes the sentence
// "3 of 20 open days <meaning>".
function createDayPicker(blockId, meaning) {
  const block = document.getElementById(blockId);
  const calendar = block.querySelector(".calendar");
  const countEl = block.querySelector(".promo-count");
  const selected = new Set();        // the marked dates, as "YYYY-MM-DD"

  // How many open days there are in the window, and how many of them are marked
  function stats() {
    const dates = getForecastDates();
    const openDates = dates.filter(d => !isClosed(d));
    const picked = openDates.filter(d => selected.has(toISO(d))).length;
    return { total: dates.length, open: openDates.length, picked: picked };
  }

  function updateCount() {
    const st = stats();
    if (st.total === 0) {
      countEl.textContent = "Choose a start date to pick days.";
      return;
    }
    let text = `${st.picked} of ${st.open} open days ${meaning}`;
    if (st.open < st.total) text += " (closed on Sundays)";
    countEl.textContent = text;
  }

  // Drop marked dates that are no longer inside the forecast window
  function prune() {
    const valid = new Set(getForecastDates().map(toISO));
    [...selected].forEach(iso => {
      if (!valid.has(iso)) selected.delete(iso);
    });
  }

  // Draw the calendar: Mon-Sun header, blank cells before the first date, then one button per date
  function render() {
    calendar.replaceChildren();

    const dates = getForecastDates();
    if (dates.length > 0) {
      WEEKDAY_NAMES.forEach(name => {
        const head = document.createElement("div");
        head.className = "calendar-head";
        head.textContent = name;
        calendar.appendChild(head);
      });

      for (let i = 0; i < weekdayIndex(dates[0]); i++) {
        calendar.appendChild(document.createElement("div"));
      }

      dates.forEach((date, i) => {
        const iso = toISO(date);
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "day-cell";
        cell.dataset.date = iso;

        const num = document.createElement("span");
        num.className = "day-num";
        num.textContent = date.getDate();
        cell.appendChild(num);

        // Show the month on the first cell and on the 1st of each month
        if (i === 0 || date.getDate() === 1) {
          const month = document.createElement("span");
          month.className = "day-month";
          month.textContent = MONTH_NAMES[date.getMonth()];
          cell.appendChild(month);
        }

        if (isClosed(date)) {
          cell.classList.add("closed");
          cell.setAttribute("aria-disabled", "true");
          cell.title = "Closed on Sundays";
        } else {
          const on = selected.has(iso);
          cell.classList.toggle("selected", on);
          cell.setAttribute("aria-pressed", String(on));
        }

        calendar.appendChild(cell);
      });
    }

    updateCount();
  }

  // Mark or unmark one date (only that cell is updated, so keyboard focus stays on it)
  calendar.addEventListener("click", event => {
    const cell = event.target.closest(".day-cell");
    if (!cell || cell.classList.contains("closed")) return;

    const iso = cell.dataset.date;
    const on = !selected.has(iso);
    if (on) selected.add(iso); else selected.delete(iso);

    cell.classList.toggle("selected", on);
    cell.setAttribute("aria-pressed", String(on));
    updateCount();
  });

  // Presets replace the current marks. Closed days are skipped.
  function applyPreset(name) {
    selected.clear();

    if (name !== "clear") {
      let firstOpenDone = false;
      getForecastDates().forEach((date, i) => {
        if (isClosed(date)) return;
        const weekday = weekdayIndex(date);
        const on =
          name === "every" ||
          (name === "weekdays" && weekday < 5) ||
          (name === "weekends" && weekday >= 5) ||
          (name === "first-week" && i < 7) ||
          (name === "first-day" && !firstOpenDone);
        firstOpenDone = true;
        if (on) selected.add(toISO(date));
      });
    }

    render();
  }

  block.querySelectorAll("[data-preset]").forEach(btn => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });

  return { block, selected, stats, prune, render, applyPreset };
}

const promoPicker  = createDayPicker("promo-days", "with promo");
const statePicker  = createDayPicker("state-days", "marked as a state holiday");
const schoolPicker = createDayPicker("school-days", "marked as a school holiday");
const allPickers   = [promoPicker, statePicker, schoolPicker];

function renderAllPickers() { allPickers.forEach(p => p.render()); }

// After the window moves (new store, new file), a switch that is on must not be
// left with no days marked: give it its default days again
function refillEmptyPickers() {
  if (promoBox.checked && promoPicker.stats().picked === 0) promoPicker.applyPreset("weekdays");
  if (holidaySelect.value !== "None" && statePicker.stats().picked === 0) statePicker.applyPreset("first-day");
  if (schoolBox.checked && schoolPicker.stats().picked === 0) schoolPicker.applyPreset("every");
}

// A switch turned on starts with a sensible default selection, so it is never empty
promoBox.addEventListener("change", () => {
  refreshLocks();
  if (promoBox.checked && promoPicker.selected.size === 0) promoPicker.applyPreset("weekdays");
});
holidaySelect.addEventListener("change", () => {
  refreshLocks();
  if (holidaySelect.value !== "None" && statePicker.selected.size === 0) statePicker.applyPreset("first-day");
});
schoolBox.addEventListener("change", () => {
  refreshLocks();
  if (schoolBox.checked && schoolPicker.selected.size === 0) schoolPicker.applyPreset("every");
});

// A new period or start date moves the window; a new store type changes which days are closed
function onWindowChange() {
  allPickers.forEach(p => p.prune());
  renderAllPickers();
}
// With a store and replay on, keep the window inside the data so it can be checked
periodSelect.addEventListener("change", () => {
  if (replayActive()) setBacktestStartDate();
  onWindowChange();
});
startDateInput.addEventListener("change", onWindowChange);
storeTypeSelect.addEventListener("change", renderAllPickers);


//  Store picker and sales upload 

// Rossmann's assortment levels, in words (a = basic, b = extra, c = extended)
const ASSORTMENT_NAMES = { a: "basic", b: "extra", c: "extended" };

function formatMetres(value) {
  return Math.round(value).toLocaleString("en-US");
}

// Latest start date whose whole window is still inside the data
function setBacktestStartDate() {
  const range = currentRange();
  if (!range) return;
  const last = parseISO(range.last);
  last.setDate(last.getDate() - (Number(periodSelect.value) - 1));
  startDateInput.value = toISO(last);
}

function chooseStore(storeId) {
  currentStore = storeList.find(s => s.id === storeId) || null;

  if (currentStore) {
    clearAverages();
    clearUpload();
    // Fill the controls with this store's real facts (they are locked below)
    storeTypeSelect.value = currentStore.store_type;
    distanceSlider.value = Math.min(currentStore.competition_distance, Number(distanceSlider.max));
    distanceValue.textContent = Math.round(currentStore.competition_distance);
    promo2Box.checked = currentStore.promo2 === 1;
    replayBox.checked = false;   // off by default so Promo and Holiday stay editable (what-if)
    setBacktestStartDate();

    const sunday = currentStore.closed_on_sunday ? "closed on Sundays" : "open on Sundays";
    storeInfoEl.textContent =
      `Store ${currentStore.id}: Type ${currentStore.store_type.toUpperCase()}, ` +
      `${ASSORTMENT_NAMES[currentStore.assortment] || currentStore.assortment} assortment, nearest competitor ` +
      `${formatMetres(currentStore.competition_distance)} m, ` +
      `${currentStore.promo2 ? "runs a continuous campaign" : "no continuous campaign"}, ${sunday}. ` +
      `Sales data runs ${dataRange.first} to ${dataRange.last}.`;
    storeInfoEl.hidden = false;
  } else {
    storeInfoEl.hidden = true;
    replayBox.checked = false;
    setDefaultStartDate();
  }

  replayRow.hidden = !hasSalesHistory();
  averageField.hidden = hasSalesHistory();
  allPickers.forEach(p => p.prune());
  refreshLocks();
  renderAllPickers();
}

storeSelect.addEventListener("change", () => {
  // With a file uploaded, the list holds the file's own stores
  if (currentUpload) {
    selectUploadStore(storeSelect.value);
    return;
  }
  chooseStore(storeSelect.value === "" ? null : Number(storeSelect.value));
});

replayBox.addEventListener("change", () => {
  if (replayBox.checked) setBacktestStartDate();
  refreshLocks();
  onWindowChange();
});

// Recent average sales typed by the user (blank or invalid = not used)
function readAverage(input) {
  const value = Number(input.value);
  return input.value.trim() !== "" && isFinite(value) && value > 0 ? value : null;
}

function clearAverages() {
  avg7Input.value = "";
  avg30Input.value = "";
}

async function loadStores() {
  try {
    const response = await fetch("/stores");
    if (!response.ok) throw new Error("no store list");
    const data = await response.json();
    storeList = data.stores;
    dataRange = { first: data.first_date, last: data.last_date, trainCutoff: data.train_cutoff };

    if (!currentUpload) fillRossmannStores();
  } catch (err) {
    // Without history.json the dashboard still works in generic mode
    storeSelect.disabled = true;
    storeSelect.options[0].textContent = "Store history not available (run build_data.py)";
  }
}


//  Upload: the user's own sales file 
// The server reads and cleans the file (/upload) and keeps it in memory; the
// dashboard then forecasts from it like a store: its history seeds the
// forecast, is drawn on the chart and can be used to test accuracy.

function escapeHTML(text) {
  return String(text).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// The dropdowns as they are for the Rossmann stores, so they can be put back
// when the file is removed
const ROSSMANN_STORE_TYPE_OPTIONS = storeTypeSelect.innerHTML;
const ROSSMANN_HOLIDAY_OPTIONS = holidaySelect.innerHTML;
const holidayNote = document.getElementById("holiday-note");

// The model store type (a-d) behind the Store Type dropdown. With a file, the
// options are the file's own types ("Cafe", "Drive-thru"), each linked to one
// of the four Rossmann types the model learned.
function storeTypeCode() {
  const option = storeTypeSelect.selectedOptions[0];
  return (option && option.dataset.code) || storeTypeSelect.value;
}

function fillRossmannStores() {
  storeSelect.replaceChildren();
  const generic = document.createElement("option");
  generic.value = "";
  generic.textContent = "Generic store (no sales history)";
  storeSelect.appendChild(generic);
  storeList.forEach(s => {
    const option = document.createElement("option");
    option.value = s.id;
    option.textContent = `Store ${s.id} (Type ${s.store_type.toUpperCase()})`;
    storeSelect.appendChild(option);
  });
}

function clearUpload() {
  if (!currentUpload) return;
  currentUpload = null;
  uploadInput.value = "";
  uploadClear.hidden = true;
  uploadReport.hidden = true;
  uploadReport.replaceChildren();
  // Back to the Rossmann stores, store types and holiday types
  fillRossmannStores();
  storeTypeSelect.innerHTML = ROSSMANN_STORE_TYPE_OPTIONS;
  holidaySelect.innerHTML = ROSSMANN_HOLIDAY_OPTIONS;
  holidayNote.hidden = true;
  document.getElementById("rossmann-holiday-hint").hidden = false;
}

function cleanedDownloadURL() {
  const params = new URLSearchParams({
    store: currentUpload.store.key,
    store_type: storeTypeCode(),
    distance: distanceSlider.value,
    promo2: promo2Box.checked ? "1" : "0"
  });
  return `/upload/${currentUpload.id}/cleaned.csv?${params}`;
}

// The cleaning report: what was fixed, what was filled in, what was calculated
function renderUploadReport() {
  const u = currentUpload.summary;
  const st = currentUpload.store;
  const fmt = n => Number(n).toLocaleString("en-US");
  const steps = u.steps.concat(st.notes);
  const fixed = steps.filter(x => x.count > 0);
  const clean = steps.filter(x => x.count === 0);

  const stepItems = fixed.map(x =>
    `<li><span class="count">${fmt(x.count)}</span> ${escapeHTML(x.label)}` +
    (x.detail ? ` <span class="muted">(${escapeHTML(x.detail)})</span>` : "") + "</li>").join("");
  const cleanItems = clean.map(x => escapeHTML(x.label.replace(/ (removed|filled in.*|flagged.*|combined.*)$/, ""))).join("; ");
  const columns = Object.entries(u.columns_found)
    .map(([role, col]) => `${escapeHTML(col)} &rarr; ${role.replace("_", " ")}`).join(", ");
  const storesText = u.stores.length > 1 ? `${u.stores.length} stores, ` : "";

  uploadReport.innerHTML = `
    <p class="upload-ok"><b>${escapeHTML(u.filename)}</b> is cleaned and ready: ${storesText}
      ${fmt(u.rows_read)} rows read. ${u.stores.length > 1 ? `Selected ${escapeHTML(st.label)}: ` : ""}
      ${fmt(st.open_days)} trading days from ${st.first_date} to ${st.last_date}
      (${st.closed_on_sunday ? "closed on Sundays" : "open on Sundays"}).</p>
    <details>
      <summary>See what was cleaned and which features were added</summary>
      <h4>Cleaning</h4>
      ${stepItems ? `<ul class="steps">${stepItems}</ul>` : "<p>Nothing needed fixing.</p>"}
      ${cleanItems ? `<p class="muted">No problems found for: ${cleanItems}.</p>` : ""}
      <h4>Columns used from your file</h4>
      <p>${columns}</p>
      <h4>Features calculated from the dates and sales</h4>
      <p>${u.computed_features.join(", ")}</p>
      ${u.filled_defaults.length ? `<h4>Not in your file, so filled in</h4><ul>${u.filled_defaults.map(t => `<li>${escapeHTML(t)}</li>`).join("")}</ul>` : ""}
      <h4>Store-level features</h4>
      <ul>${u.store_level.map(t => `<li>${escapeHTML(t)}</li>`).join("")}</ul>
      <p><a href="#" id="cleaned-download">Download the cleaned data with all 21 model features (CSV)</a></p>
    </details>`;
  uploadReport.hidden = false;
  document.getElementById("cleaned-download").addEventListener("click", event => {
    event.preventDefault();
    window.location.href = cleanedDownloadURL();
  });
}

// What the file says about the chosen holiday at the chosen store
function updateHolidayNote() {
  // The Rossmann remark about holiday closures does not apply to a user's own file
  document.getElementById("rossmann-holiday-hint").hidden = currentUpload !== null;
  const name = holidaySelect.value;
  const h = currentUpload && currentUpload.store.holidays && currentUpload.store.holidays[name];
  if (!h) {
    holidayNote.hidden = true;
    return;
  }
  const store = escapeHTML(currentUpload.store.label.replace(/^store/, "Store").replace(/^your file/, "this store"));
  let text;
  if (h.days === 0) {
    text = `${store} has no ${escapeHTML(name)} days in your file, so the model's general public holiday effect is used.`;
  } else if (h.closed) {
    text = `In your file ${store} was closed on ${h.closed_days} of its ${h.days} ${escapeHTML(name)} days, ` +
           `so the days you mark are forecast as <b>closed</b>.`;
  } else {
    const lift = h.lift_pct === null ? "" :
      ` and sold about ${Math.abs(h.lift_pct).toFixed(0)}% ${h.lift_pct >= 0 ? "more" : "less"} than on a normal day of the same weekday`;
    text = `In your file ${store} was open on ${h.days - h.closed_days} of its ${h.days} ${escapeHTML(name)} days${lift}. ` +
           `The model treats it as a public holiday.`;
  }
  holidayNote.innerHTML = text;
  holidayNote.hidden = false;
}

function selectUploadStore(key) {
  currentUpload.store = currentUpload.summary.stores.find(s => s.key === key) || currentUpload.summary.stores[0];
  const st = currentUpload.store;
  storeSelect.value = st.key;

  // This store's own facts from the file (they stay editable for what-if)
  if (st.store_type_label) storeTypeSelect.value = st.store_type_label;
  if (st.facts.competition_distance !== undefined) {
    distanceSlider.value = Math.min(st.facts.competition_distance, Number(distanceSlider.max));
    distanceValue.textContent = Math.round(st.facts.competition_distance);
  }
  if (st.facts.promo2 !== undefined) promo2Box.checked = st.facts.promo2 === 1;

  const type = st.store_type_label
    ? `${escapeHTML(st.store_type_label)} (forecast with model store type ${st.model_store_type.toUpperCase()}), ` : "";
  storeInfoEl.innerHTML = `${escapeHTML(st.label.replace(/^store/, "Store"))}: ${type}` +
    `${st.closed_on_sunday ? "closed on Sundays" : "open on Sundays"}. ` +
    `Sales data runs ${st.first_date} to ${st.last_date}.`;
  storeInfoEl.hidden = false;

  replayBox.checked = false;
  setDefaultStartDate();
  renderUploadReport();
  updateHolidayNote();
  allPickers.forEach(p => p.prune());
  refreshLocks();
  renderAllPickers();
  refillEmptyPickers();
}

async function uploadFile(file) {
  errorMessage.textContent = "";
  uploadReport.hidden = false;
  uploadReport.innerHTML = `<p class="muted">Reading and cleaning ${escapeHTML(file.name)}...</p>`;

  const form = new FormData();
  form.append("file", file);
  let summary;
  try {
    const response = await fetch("/upload", { method: "POST", body: form });
    summary = await response.json();
    if (!response.ok) throw new Error(summary.error || "Upload failed");
  } catch (err) {
    uploadReport.innerHTML = `<p class="error">${escapeHTML(err.message || "Upload failed")}</p>`;
    uploadInput.value = "";
    return;
  }

  // The file replaces any chosen store or typed averages
  clearUpload();
  storeSelect.value = "";
  chooseStore(null);
  clearAverages();
  currentUpload = { id: summary.upload_id, filename: summary.filename, summary: summary, store: summary.stores[0] };

  // Store list: only the stores in the file
  storeSelect.replaceChildren();
  summary.stores.forEach(s => {
    const option = document.createElement("option");
    option.value = s.key;
    option.textContent = s.key === "all"
      ? "Your file (one store)"
      : `Store ${s.key}${s.store_type_label ? ` (${s.store_type_label})` : ""}`;
    storeSelect.appendChild(option);
  });

  // Store types: the file's own types, if it has a store type column
  if (summary.store_types.length > 0) {
    storeTypeSelect.replaceChildren();
    summary.store_types.forEach(t => {
      const option = document.createElement("option");
      option.value = t.label;
      option.dataset.code = t.code;
      option.textContent = `${t.label} (model type ${t.code.toUpperCase()})`;
      storeTypeSelect.appendChild(option);
    });
  }

  // State holidays: add the holidays named in the file as extra choices
  if (summary.holidays.length > 0) {
    const group = document.createElement("optgroup");
    group.label = "Holidays in your file";
    summary.holidays.forEach(h => {
      const option = document.createElement("option");
      option.value = h.name;
      option.textContent = h.name;
      group.appendChild(option);
    });
    holidaySelect.appendChild(group);
  }

  uploadClear.hidden = false;
  replayRow.hidden = false;
  averageField.hidden = true;
  selectUploadStore(summary.stores[0].key);
}

uploadInput.addEventListener("change", () => {
  if (uploadInput.files.length > 0) uploadFile(uploadInput.files[0]);
});
uploadClear.addEventListener("click", () => {
  clearUpload();
  chooseStore(null);
});
holidaySelect.addEventListener("change", updateHolidayNote);


//  Forecast request 

// Read every input and build the JSON that /forecast expects
function getInputs() {
  const replay = replayActive();
  const inputs = {
    forecast_period_days: Number(periodSelect.value),
    start_date: startDateInput.value,
    promo_dates: (promoBox.checked && !replay) ? [...promoPicker.selected].sort() : [],
    promo2: promo2Box.checked ? 1 : 0,
    state_holiday_label: replay ? "None" : holidaySelect.value,
    state_holiday_dates: (!replay && holidaySelect.value !== "None") ? [...statePicker.selected].sort() : [],
    school_holiday_dates: (!replay && schoolBox.checked) ? [...schoolPicker.selected].sort() : [],
    competition_distance: Number(distanceSlider.value),
    store_type: storeTypeCode(),
    replay_actual: replay
  };
  if (currentStore) {
    inputs.store_id = currentStore.id;
  } else if (currentUpload) {
    inputs.upload_id = currentUpload.id;
    inputs.upload_store = currentUpload.store.key;
    inputs.fine_tune = fineTuneBox.checked;
  } else {
    const avg7 = readAverage(avg7Input);
    const avg30 = readAverage(avg30Input);
    if (avg7 !== null) inputs.recent_avg_7 = avg7;
    if (avg30 !== null) inputs.recent_avg_30 = avg30;
  }
  return inputs;
}

// Format numbers like 54,064.01
function formatNumber(value) {
  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

// Add up predicted_sales across a list of days
function sumSales(days) {
  return days.reduce((total, d) => total + d.predicted_sales, 0);
}

// Fill the three summary cards
function showSummary(summary) {
  document.getElementById("total-sales").textContent =
    formatNumber(summary.total_predicted_sales);
  document.getElementById("average-sales").textContent =
    formatNumber(summary.average_daily_sales);
  document.getElementById("peak-day").textContent =
    `${summary.peak_day} (${summary.peak_day_date})`;
}

// Chart 1: daily forecast, scenario vs baseline (line chart)
function drawDailyChart(result) {
  const dayLabels = result.scenario.map((d, i) => `Day ${i + 1}`);
  const dates     = result.scenario.map(d => d.date);

  const scenarioTrace = {
    x: dayLabels,
    y: result.scenario.map(d => d.predicted_sales),
    customdata: dates,
    name: "Scenario",
    type: "scatter",
    mode: "lines+markers",
    line: { color: SCENARIO_COLOR },
    fill: "tozeroy",
    fillcolor: "rgba(59, 130, 246, 0.08)",
    hovertemplate: "%{x} (%{customdata})<br>Sales: %{y:,.0f}<extra>Scenario</extra>"
  };

  const baselineTrace = {
    x: dayLabels,
    y: result.baseline.map(d => d.predicted_sales),
    customdata: dates,
    name: "Baseline",
    type: "scatter",
    mode: "lines+markers",
    line: { color: BASELINE_COLOR, dash: "dash" },
    hovertemplate: "%{x} (%{customdata})<br>Sales: %{y:,.0f}<extra>Baseline</extra>"
  };

  const n = result.scenario.length;
  const tickEvery = n > 14 ? 3 : 1;   // for 30 days, label every 3rd day
  const tickvals = dayLabels.filter((_, i) => i % tickEvery === 0);

  const layout = {
    margin: { t: 40, r: 10, b: 50, l: 60 },
    xaxis: {
      tickvals: tickvals,
      tickangle: n > 7 ? -45 : 0,     // tilt the labels once there are many
      automargin: true
    },
    yaxis: { title: "Predicted Sales", rangemode: "tozero" },
    legend: { orientation: "h", y: 1.12 }   // legend moved above the chart
  };

  Plotly.newPlot("forecast-chart", [scenarioTrace, baselineTrace], layout, { responsive: true });
}

// Chart 2: total sales, baseline vs scenario (bar chart)
function drawComparisonChart(result) {
  const baselineTotal = sumSales(result.baseline);
  const scenarioTotal = sumSales(result.scenario);

  const barTrace = {
    x: ["Baseline", "Scenario"],
    y: [baselineTotal, scenarioTotal],
    type: "bar",
    marker: { color: [BASELINE_COLOR, SCENARIO_COLOR] },
    text: [baselineTotal, scenarioTotal].map(v => v.toLocaleString("en-US", { maximumFractionDigits: 0 })),
    textposition: "outside",
    cliponaxis: false,
    hovertemplate: "%{x}<br>Total sales: %{y:,.0f}<extra></extra>"
  };

  const layout = {
    margin: { t: 40, r: 10, b: 40, l: 60 },
    yaxis: { title: "Total Predicted Sales", rangemode: "tozero" },
    showlegend: false
  };

  Plotly.newPlot("comparison-chart", [barTrace], layout, { responsive: true });
}


//  Chart 3: past sales + forecast (and the accuracy check) 

const historyNote  = document.getElementById("history-note");
const accuracyBadge = document.getElementById("accuracy-badge");
const accuracyCards = document.getElementById("accuracy-cards");
const accuracyNote  = document.getElementById("accuracy-note");

// Past sales and the forecast on one date axis. The actual line runs through
// the history and (when the data has it) the forecast window; the predicted
// lines branch off at the last known sales day.
//
// When the data ends long before the forecast (Rossmann ends in July 2015),
// the empty years are cut out of the axis and a short ILLUSTRATIVE FILLER is
// drawn just before the forecast, so the chart reads as one continuous line.
// The filler is built by the server after the forecast and is never a model
// input: the forecast still starts from the store's last 30 real trading days.
//
// The highest and lowest days are marked; clicking them (or any actual or
// predicted day) opens a "why" panel under the chart.

const whyPanel = document.getElementById("why-panel");
const whyHint  = document.getElementById("why-hint");
const HIGH_COLOR = "#059669";
const LOW_COLOR  = "#dc2626";
const FILLER_COLOR = "#7d8189";

let whyLookup = {};   // "a:2015-06-30" / "p:2026-11-30" / "f:2026-11-20" -> what to show

function daysBetween(fromISO, toISO_) {
  return Math.round((parseISO(toISO_) - parseISO(fromISO)) / 86400000);
}

function longDate(iso) {
  return parseISO(iso).toLocaleDateString("en-GB",
    { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

function signed(v) {
  const n = Math.round(v);
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toLocaleString("en-US")}`;
}

// Fill the panel under the chart for the clicked day(s)
function showWhy(keys) {
  const entries = keys.map(k => whyLookup[k]).filter(Boolean);
  if (entries.length === 0) return;

  whyPanel.innerHTML = entries.map(e => {
    const fmt = v => Math.round(v).toLocaleString("en-US");
    if (e.kind === "filler") {
      return `<div class="why-card filler">
        <h4><span class="tag grey">Illustrative filler</span> ${longDate(e.date)}: ${fmt(e.value)}</h4>
        <p>${escapeHTML(e.note)}</p></div>`;
    }
    const w = e.why;
    const tag = e.kind === "predicted" ? `<span class="tag blue">Forecast</span>` : `<span class="tag dark">Actual</span>`;
    const mark = e.mark ? ` <span class="tag ${e.mark === "high" ? "green" : "red"}">${e.markLabel}</span>` : "";
    const ref = e.kind === "predicted" ? "an average open day in this forecast" : "this store's average open day";
    const pct = `${w.vs_average_pct >= 0 ? "+" : ""}${w.vs_average_pct.toFixed(1)}%`;
    let body;
    if (e.kind === "predicted") {
      const max = Math.max(...w.drivers.map(d => Math.abs(d.effect)), 1);
      body = w.drivers.length === 0
        ? "<p>This day is close to an average forecast day; no single factor stands out.</p>"
        : `<ul class="drivers">${w.drivers.map(d => `
            <li><span class="driver-text">${escapeHTML(d.text)}</span>
              <span class="bar ${d.effect >= 0 ? "up" : "down"}" style="width:${Math.max(4, Math.abs(d.effect) / max * 100)}%"></span>
              <span class="effect ${d.effect >= 0 ? "up" : "down"}">${signed(d.effect)}</span></li>`).join("")}</ul>`;
      body += `<p class="muted">The amounts are the model's own breakdown of this prediction (XGBoost
        feature contributions), compared with ${ref}.` +
        (e.baseline !== undefined ? ` With no promo, campaign or holiday this day would be about ${fmt(e.baseline)}.` : "") +
        `</p>`;
    } else {
      body = `<ul class="reasons">${w.reasons.map(r => `
          <li class="${r.dir}"><span class="arrow">${r.dir === "up" ? "▲" : r.dir === "down" ? "▼" : "•"}</span>
          ${escapeHTML(r.text)}</li>`).join("")}</ul>
        <p class="muted">Worked out from the promo, holiday and weekday records in this store's own sales history.</p>`;
    }
    return `<div class="why-card">
      <h4>${tag}${mark} ${longDate(e.date)}: ${fmt(e.value)}</h4>
      <p class="why-sub"><b class="${w.vs_average >= 0 ? "up" : "down"}">${signed(w.vs_average)} (${pct})</b>
        compared with ${ref} (${fmt(w.average)})</p>
      ${body}
      <p class="facts">${w.facts.map(f => `<span>${escapeHTML(f)}</span>`).join("")}</p>
    </div>`;
  }).join("");
  whyPanel.hidden = false;
}

function drawHistoryChart(result) {
  // Show only a little history before the forecast, so the forecast itself fills
  // about 40% of the chart instead of being squashed (the server sends up to 90 days)
  const keepDays = Math.max(14, Math.round(result.scenario.length * 1.5));
  const history = (result.history || []).slice(-keepDays);
  const actual  = result.actual || [];
  const bridge  = (result.bridge && result.bridge.days) || [];
  const target  = document.getElementById("history-chart");

  const averages = result.averages;   // the user's own 7-day / 30-day averages, or null

  whyLookup = {};
  whyPanel.hidden = true;
  whyPanel.replaceChildren();

  const startDate = result.scenario[0].date;
  const endDate   = result.scenario[result.scenario.length - 1].date;

  // Forecast days can always be explained, even without any history
  const baselineByDate = {};
  result.baseline.forEach(d => { baselineByDate[d.date] = d.predicted_sales; });
  result.scenario.forEach(d => {
    if (d.why) whyLookup[`p:${d.date}`] = { kind: "predicted", date: d.date, value: d.predicted_sales,
                                            why: d.why, baseline: baselineByDate[d.date] };
  });

  if (history.length === 0 && actual.length === 0 && !averages) {
    Plotly.purge(target);
    target.replaceChildren();
    whyHint.hidden = true;
    historyNote.textContent = hasSalesHistory()
      ? "There is no sales history before this start date, so there is nothing to plot."
      : "Choose a store, upload your sales file, or type your recent average sales, to see past sales together with the forecast.";
    return;
  }

  // The date n days before the forecast starts
  function daysBeforeStart(n) {
    const d = parseISO(startDate);
    d.setDate(d.getDate() - n);
    return toISO(d);
  }

  // Actual sales: history then the forecast window (closed days = gap)
  const actualPoints = history.concat(actual);
  actualPoints.forEach(p => {
    if (p.sales !== null && p.why) whyLookup[`a:${p.date}`] = { kind: "actual", date: p.date, value: p.sales, why: p.why };
  });
  const actualTrace = {
    x: actualPoints.map(p => p.date),
    y: actualPoints.map(p => p.sales),
    customdata: actualPoints.map(p => `a:${p.date}`),
    name: "Actual sales",
    type: "scatter",
    mode: "lines",
    connectgaps: true,
    line: { color: ACTUAL_COLOR, width: 2 },
    hovertemplate: "Actual: %{y:,.0f}<extra></extra>"
  };

  // The user's averages are drawn as flat lines over the days they describe
  const averageTraces = [];
  if (averages) {
    if (averages.avg_30 !== null) {
      averageTraces.push({
        x: [daysBeforeStart(30), daysBeforeStart(1)], y: [averages.avg_30, averages.avg_30],
        name: "Your 30-day average", type: "scatter", mode: "lines",
        line: { color: "#6b7280", width: 2 },
        hovertemplate: "30-day average: %{y:,.0f}<extra></extra>"
      });
    }
    if (averages.avg_7 !== null) {
      averageTraces.push({
        x: [daysBeforeStart(7), daysBeforeStart(1)], y: [averages.avg_7, averages.avg_7],
        name: "Your 7-day average", type: "scatter", mode: "lines",
        line: { color: ACTUAL_COLOR, width: 3 },
        hovertemplate: "7-day average: %{y:,.0f}<extra></extra>"
      });
    }
  }

  // Illustrative filler between the end of the data and the forecast (chart only)
  const fillerTraces = [];
  const lastRealDay = [...history].reverse().find(p => p.sales !== null) || null;
  if (bridge.length > 0) {

    bridge.forEach(p => {
      if (p.sales !== null) whyLookup[`f:${p.date}`] = { kind: "filler", date: p.date, value: p.sales, note: result.bridge.note };
    });
    fillerTraces.push({
      x: bridge.map(p => p.date),
      y: bridge.map(p => p.sales),
      customdata: bridge.map(p => `f:${p.date}`),
      name: "Illustrative filler (not real, not used by the model)",
      type: "scatter",
      mode: "lines+markers",
      connectgaps: true,
      line: { color: FILLER_COLOR, width: 2 },
      marker: { size: 5, color: "#fff", line: { color: FILLER_COLOR, width: 1.5 } },
      hovertemplate: "Illustrative filler: %{y:,.0f} (not real data)<extra></extra>"
    });
    // Join the grey line onto the last real day, so the chart has no break
    const firstFill = bridge.find(p => p.sales !== null);
    if (lastRealDay && firstFill) {
      fillerTraces.push({
        x: [lastRealDay.date, firstFill.date], y: [lastRealDay.sales, firstFill.sales],
        type: "scatter", mode: "lines", showlegend: false, hoverinfo: "skip",
        line: { color: FILLER_COLOR, width: 2 }
      });
    }
  }

  // Where the predicted lines start: the last point before the forecast
  const lastReal = [...history].reverse().find(p => p.sales !== null) || null;
  let joinPoint = lastReal;
  if (averages) {
    const level = averages.avg_7 !== null ? averages.avg_7 : averages.avg_30;
    joinPoint = { date: daysBeforeStart(1), sales: level };
  }
  if (bridge.length > 0) {
    joinPoint = [...bridge].reverse().find(p => p.sales !== null) || joinPoint;
  }

  // If the real history ends long before what follows it (the filler, or the
  // forecast itself), cut the empty stretch out of the axis and label it,
  // instead of drawing one long jump across the years.
  const afterHistory = bridge.length > 0 ? bridge[0].date : startDate;
  const gapDays = lastReal && !averages ? daysBetween(lastReal.date, afterHistory) : 0;
  const bigGap = gapDays > 7;
  const totalGap = result.bridge ? result.bridge.gap_days : Math.max(0, gapDays - 1);

  const joinX = joinPoint && (!bigGap || bridge.length > 0) ? [joinPoint.date] : [];
  const joinY = joinX.length ? [joinPoint.sales] : [];

  const scenarioTrace = {
    x: joinX.concat(result.scenario.map(d => d.date)),
    y: joinY.concat(result.scenario.map(d => d.closed ? null : d.predicted_sales)),
    customdata: (joinX.length ? [null] : []).concat(result.scenario.map(d => `p:${d.date}`)),
    name: result.replay_used ? "Predicted sales" : "Predicted (your scenario)",
    type: "scatter",
    mode: "lines+markers",
    connectgaps: true,
    line: { color: SCENARIO_COLOR, width: 3.5 },
    marker: { size: 8 },
    hovertemplate: "Predicted: %{y:,.0f}<extra></extra>"
  };

  const baselineTrace = {
    x: joinX.concat(result.baseline.map(d => d.date)),
    y: joinY.concat(result.baseline.map(d => d.closed ? null : d.predicted_sales)),
    name: "Baseline (no promo or holiday)",
    type: "scatter",
    mode: "lines",
    connectgaps: true,
    line: { color: "#9ca3af", width: 1.3, dash: "dash" },
    hovertemplate: "Baseline: %{y:,.0f}<extra></extra>"
  };

  // Highest and lowest days: of the actual sales shown, and of the forecast
  const marks = [];
  const shownActual = actualPoints.filter(p => p.sales !== null && whyLookup[`a:${p.date}`]);
  if (shownActual.length >= 2) {
    const hi = shownActual.reduce((a, b) => (b.sales > a.sales ? b : a));
    const lo = shownActual.reduce((a, b) => (b.sales < a.sales ? b : a));
    marks.push({ key: `a:${hi.date}`, x: hi.date, y: hi.sales, high: true, label: "Highest actual" });
    marks.push({ key: `a:${lo.date}`, x: lo.date, y: lo.sales, high: false, label: "Lowest actual" });
  }
  const openForecast = result.scenario.filter(d => !d.closed && d.why);
  if (openForecast.length >= 2) {
    const hi = openForecast.reduce((a, b) => (b.predicted_sales > a.predicted_sales ? b : a));
    const lo = openForecast.reduce((a, b) => (b.predicted_sales < a.predicted_sales ? b : a));
    marks.push({ key: `p:${hi.date}`, x: hi.date, y: hi.predicted_sales, high: true, label: "Forecast peak" });
    marks.push({ key: `p:${lo.date}`, x: lo.date, y: lo.predicted_sales, high: false, label: "Forecast low" });
  }
  marks.forEach(m => {
    whyLookup[m.key].mark = m.high ? "high" : "low";
    whyLookup[m.key].markLabel = m.label;
  });
  const markTraces = [true, false].map(high => {
    const list = marks.filter(m => m.high === high);
    return {
      x: list.map(m => m.x), y: list.map(m => m.y), customdata: list.map(m => m.key),
      text: list.map(m => m.label),
      name: high ? "Highest day (click for why)" : "Lowest day (click for why)",
      type: "scatter", mode: "markers",
      marker: { symbol: high ? "triangle-up" : "triangle-down", size: 16,
                color: high ? HIGH_COLOR : LOW_COLOR, line: { color: "#fff", width: 1.5 } },
      hovertemplate: "%{text}: %{y:,.0f}<extra></extra>"
    };
  }).filter(t => t.x.length > 0);
  const markNotes = marks.map(m => ({
    x: m.x, y: m.y, xref: "x", yref: "y", text: m.label, showarrow: true, arrowhead: 0,
    arrowcolor: m.high ? HIGH_COLOR : LOW_COLOR, ax: 0, ay: m.high ? -30 : 30,
    font: { size: 11, color: m.high ? HIGH_COLOR : LOW_COLOR },
    bgcolor: "rgba(255,255,255,0.85)", captureevents: true, clickKey: m.key
  }));

  const xaxis = { type: "date", automargin: true };
  const gapNotes = [];
  if (bigGap) {
    const hideFrom = parseISO(lastReal.date);
    hideFrom.setDate(hideFrom.getDate() + 1);
    xaxis.rangebreaks = [{ values: [toISO(hideFrom)], dvalue: (gapDays - 2) * 86400000 }];

    // Zoom to the history that is left plus the forecast (the cut stretch would
    // otherwise leave a large empty area on the right)
    const first = parseISO(actualPoints[0].date);
    first.setDate(first.getDate() - 1);
    const last = parseISO(endDate);
    last.setDate(last.getDate() + 1);
    xaxis.range = [toISO(first), toISO(last)];

    // Date labels for both sides of the break (automatic ticks would be placed
    // as if the cut stretch were still there, leaving the history unlabelled)
    const evenDates = (from, to, count) => {
      const a = parseISO(from);
      const span = daysBetween(from, to);
      const out = [];
      for (let i = 0; i < count; i++) {
        out.push(toISO(new Date(a.getFullYear(), a.getMonth(), a.getDate() + Math.round(span * i / (count - 1)))));
      }
      return out;
    };
    xaxis.tickvals = evenDates(actualPoints[0].date, lastReal.date, 4).concat(evenDates(afterHistory, endDate, 5));
    xaxis.tickformat = "%d %b %Y";

    gapNotes.push({
      x: afterHistory, xref: "x", y: 0.04, yref: "paper", xanchor: "right", yanchor: "bottom",
      showarrow: false, font: { size: 11, color: "#6b7280" },
      text: "│ data gap cut out"
    });
  }

  const shapes = [
    // light band over the forecast window
    { type: "rect", xref: "x", yref: "paper", x0: startDate, x1: endDate, y0: 0, y1: 1,
      fillcolor: "rgba(79, 70, 229, 0.07)", line: { width: 0 }, layer: "below" },
    // dashed line where the forecast starts
    { type: "line", xref: "x", yref: "paper", x0: startDate, x1: startDate, y0: 0, y1: 1,
      line: { color: "#6b7280", width: 1, dash: "dot" } }
  ];
  const annotations = [
    { x: startDate, xref: "x", y: 1, yref: "paper", text: " Forecast starts", showarrow: false,
      xanchor: "left", yanchor: "top", font: { size: 11, color: "#6b7280" } }
  ];
  if (bridge.length > 0) {
    // grey band over the filler so it is clearly not real data
    shapes.push({ type: "rect", xref: "x", yref: "paper", x0: bridge[0].date, x1: bridge[bridge.length - 1].date,
                  y0: 0, y1: 1, fillcolor: "rgba(156, 163, 175, 0.14)", line: { width: 0 }, layer: "below" });
    annotations.push({ x: bridge[0].date, xref: "x", y: 1, yref: "paper", text: " Illustrative only",
                       showarrow: false, xanchor: "left", yanchor: "top", font: { size: 11, color: "#6b7280" } });
  }

  const layout = {
    margin: { t: 20, r: 20, b: 50, l: 70 },
    xaxis: xaxis,
    // extra headroom so the "Forecast peak" / "Highest actual" labels fit
    yaxis: { title: "Daily sales", rangemode: "tozero",
             range: [0, Math.max(...[...actualPoints.map(p => p.sales), ...bridge.map(p => p.sales),
                                     ...result.scenario.map(d => d.predicted_sales), averages ? (averages.avg_7 || averages.avg_30) : 0]
                                    .filter(v => v !== null && isFinite(v))) * 1.22] },
    legend: { orientation: "h", x: 0, y: 1.02, yanchor: "bottom" },
    hovermode: "x unified",
    shapes: shapes,
    annotations: annotations.concat(gapNotes, markNotes)
  };

  historyNote.textContent = result.seed_source
    ? `Forecast seeded from: ${result.seed_source}.`
    : "";
  if (bigGap || (bridge.length > 0 && lastReal)) {
    historyNote.textContent +=
      ` The data ends on ${lastReal.date}; the ${totalGap.toLocaleString("en-US")} days from then until the forecast starts (${startDate}) have no data.` +
      (bigGap ? " Most of that stretch is cut out of the chart. The" : " The") +
      ` grey line just before the forecast is illustrative filler (the same weeks a year or more earlier,` +
      ` scaled to the store's recent level). It is only drawn on the chart and is not used to make the forecast.`;
  }

  const traces = actualPoints.length > 0 ? [actualTrace] : [];
  Plotly.newPlot(target,
    traces.concat(averageTraces, fillerTraces, [baselineTrace, scenarioTrace], markTraces),
    layout, { responsive: true });

  // Click a day (or a highest / lowest label) to see why
  if (target.removeAllListeners) {
    target.removeAllListeners("plotly_click");
    target.removeAllListeners("plotly_clickannotation");
  }
  target.on("plotly_click", data => {
    // With a shared (unified) hover, every line at that date is reported:
    // show the actual and predicted explanations for that date, or the filler
    const keys = [...new Set(data.points.map(p => p.customdata).filter(k => k && whyLookup[k]))];
    const real = keys.filter(k => !k.startsWith("f:")).sort();   // actual before predicted
    showWhy(real.length ? real : keys);
  });
  const annotationKeys = layout.annotations.map(a => a.clickKey || null);
  target.on("plotly_clickannotation", event => {
    const key = annotationKeys[event.index];
    if (key) showWhy([key]);
  });
  whyHint.hidden = Object.keys(whyLookup).length === 0;
}

// What fine-tuning did (only when it was switched on)
function showFineTune(result) {
  const f = result.fine_tune;
  fineTuneBadge.hidden = !f;
  if (!f) return;
  const fmt = n => Number(n).toLocaleString("en-US");
  const errors = `${f.validation_mape_before.toFixed(1)}% with the Rossmann model, ` +
                 `${f.validation_mape_after.toFixed(1)}% fine-tuned`;
  if (f.used) {
    fineTuneBadge.className = "badge ok";
    fineTuneBadge.textContent =
      `Fine-tuned model: ${fmt(f.trees_added)} trees were added to the Rossmann model, trained on ` +
      `${fmt(f.rows)} trading days from ${f.stores} store${f.stores > 1 ? "s" : ""} in your file ` +
      `(${f.first_date} to ${f.last_date}, all before the forecast starts). On the held-back days ` +
      `from ${f.validation_from}, the one-step error was ${errors}.`;
  } else {
    fineTuneBadge.className = "badge warn";
    fineTuneBadge.textContent =
      `Fine-tuning did not lower the error on the held-back days from ${f.validation_from} ` +
      `(${errors}), so the original Rossmann model was used.`;
  }
}

// Accuracy cards and the out-of-sample badge (only when real sales exist)
function showAccuracy(result) {
  const m = result.metrics;
  accuracyBadge.hidden = true;
  accuracyCards.hidden = true;
  accuracyNote.hidden = true;

  if (!hasSalesHistory()) {
    // No store and no typed averages: the forecast starts from a chain-wide average
    if (!result.averages) {
      accuracyBadge.hidden = false;
      accuracyBadge.className = "badge warn";
      accuracyBadge.textContent =
        "No sales history was given, so the forecast starts from a chain-wide average. In testing this gave " +
        "roughly 30% error, against roughly 10% when a store's own sales are used. " +
        "Choose a store or type your recent average sales for a more reliable forecast.";
    }
    return;
  }

  if (!m) {
    // A store is chosen but this window cannot be scored
    const range = currentRange();
    const gap = range && result.scenario[0].date > range.last;
    if (gap) {
      const days = Math.round((parseISO(result.scenario[0].date) - parseISO(range.last)) / 86400000);
      accuracyBadge.hidden = false;
      accuracyBadge.className = "badge warn";
      accuracyBadge.textContent = days <= 7
        ? `This forecast continues straight on from the last sales data (${range.last}). There are no actual sales to compare with yet.`
        : `This forecast starts ${days.toLocaleString("en-US")} days after the last sales data (${range.last}). ` +
          `It continues from the store's last known sales and from patterns learned up to ${result.train_cutoff || range.last}, ` +
          `so treat it as a rough what-if, not a validated forecast. There are no actual sales to compare with.`;
      return;
    }
    accuracyNote.hidden = false;
    accuracyNote.textContent = "Your scenario is shown against the real sales, but it is not scored because your promo and holiday choices may differ from what really happened. Switch on 'Test accuracy' to score the model.";
    return;
  }

  document.getElementById("acc-mape").textContent = `${m.mape.toFixed(1)}%`;
  document.getElementById("acc-naive").textContent =
    m.naive_mape === undefined ? "-" : `${m.naive_mape.toFixed(1)}%`;
  document.getElementById("acc-mae").textContent = Math.round(m.mae).toLocaleString("en-US");
  const sign = m.total_error_pct > 0 ? "+" : "";
  document.getElementById("acc-total").textContent = `${sign}${m.total_error_pct.toFixed(1)}%`;
  accuracyCards.hidden = false;

  accuracyBadge.hidden = false;
  if (currentUpload) {
    accuracyBadge.className = "badge ok";
    accuracyBadge.textContent =
      (result.fine_tune && result.fine_tune.used
        ? `Tested against the real sales in your file. The model was fine-tuned only on your days before ` +
          `${result.scenario[0].date}, so it has never seen the sales it is tested on.`
        : `Tested against the real sales in your file. The model was trained on Rossmann data up to ${result.train_cutoff}, ` +
          "so for a store that is not in that data this is a fair test on sales it has never seen.");
  } else if (result.overlaps_training) {
    accuracyBadge.className = "badge warn";
    accuracyBadge.textContent =
      `Part of this period is inside the model's training data (up to ${result.train_cutoff}), ` +
      `so the error looks better than it would on new data. Start after ${result.train_cutoff} for a fair test.`;
  } else {
    accuracyBadge.className = "badge ok";
    accuracyBadge.textContent =
      `Fair test: the model was trained only on days up to ${result.train_cutoff}, so it has never seen these days.`;
  }

  accuracyNote.hidden = false;
  accuracyNote.textContent =
    `Scored on ${m.days_compared} open days using the real promos, holidays and closed days of this period. ` +
    `MAPE is the average percentage miss per day; the naive forecast repeats the last observed week.`;
}


// Send the inputs to Flask and handle the reply
async function runForecast() {
  errorMessage.textContent = "";

  // Check the marked days before sending anything
  if (promoPicker.stats().total === 0) {
    errorMessage.textContent = "Choose a start date.";
    return;
  }
  if (!hasSalesHistory()) {
    for (const [input, label] of [[avg7Input, "7-day"], [avg30Input, "30-day"]]) {
      if (input.value.trim() !== "" && readAverage(input) === null) {
        errorMessage.textContent = `The ${label} average must be a number above 0.`;
        return;
      }
    }
  }
  if (!replayActive()) {
    if (promoBox.checked && promoPicker.stats().picked === 0) {
      errorMessage.textContent = "Pick at least one open promo day, or switch Promo off.";
      return;
    }
    if (holidaySelect.value !== "None" && statePicker.stats().picked === 0) {
      errorMessage.textContent = "Pick at least one holiday day, or set State Holiday to None.";
      return;
    }
    if (schoolBox.checked && schoolPicker.stats().picked === 0) {
      errorMessage.textContent = "Pick at least one school holiday day, or switch School Holiday off.";
      return;
    }
  }

  button.disabled = true;
  button.textContent = currentUpload && fineTuneBox.checked ? "Fine-tuning and generating..." : "Generating...";

  try {
    const response = await fetch("/forecast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(getInputs())
    });

    // If the server sent back something that is not JSON (e.g. a 404 page)
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      errorMessage.textContent =
        `Unexpected response from the server (status ${response.status}).`;
      return;
    }

    const result = await response.json();

    if (!response.ok) {
      errorMessage.textContent = result.error;   // 400 or 500 message from Flask
      return;
    }

    showFineTune(result);
    showSummary(result.summary);
    showUplift(result);
    showInsights(result);
    drawHistoryChart(result);
    showAccuracy(result);
    drawDailyChart(result);
    drawComparisonChart(result);
  } catch (err) {
    errorMessage.textContent = "Could not reach the server. Is it running?";
  } finally {
    button.disabled = false;
    button.textContent = "Generate Forecast";
  }
}

function showUplift(result) {
  const base = sumSales(result.baseline);
  const scen = sumSales(result.scenario);
  const pct = base === 0 ? 0 : ((scen - base) / base) * 100;
  const el = document.getElementById("uplift");
  el.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
  el.className = pct >= 0 ? "positive" : "negative";
}

function showInsights(result) {
  const scen = result.scenario;
  const base = result.baseline;
  const fmt  = v => Math.round(v).toLocaleString("en-US");
  const weekday = dateStr => new Date(dateStr + "T00:00:00")
    .toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short" });

  const sales = scen.map(d => d.predicted_sales);
  const peakIdx = sales.indexOf(Math.max(...sales));

  // Days with 0 sales are closed days (e.g. Sundays), so skip them
  const openSales = sales.filter(v => v > 0);
  const lowIdx  = sales.indexOf(Math.min(...openSales));
  const closedDays = scen.filter(d => d.predicted_sales === 0);

  const items = [];

  // "Why" for the highest and lowest day: the biggest drivers pushing that day
  // up (peak) or down (low), from the model's breakdown of each prediction
  function whySentence(day, high) {
    const w = day.why;
    if (!w || w.drivers.length === 0) return "";
    let list = w.drivers.filter(d => (high ? d.effect > 0 : d.effect < 0) && d.group !== "other");
    if (list.length === 0) list = w.drivers.filter(d => d.group !== "other");
    const parts = list.slice(0, 3).map(d => `${escapeHTML(d.short)} (${signed(d.effect)})`);
    if (parts.length === 0) return "";
    const joined = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
    return `<br><span class="why-line"><b>Why ${high ? "highest" : "lowest"}:</b> ${joined}, ` +
           `compared with an average forecast day (${fmt(w.average)}).</span>`;
  }

  items.push(`Sales are forecast to peak on <b>${weekday(scen[peakIdx].date)}</b> (Day ${peakIdx + 1}) at about ${fmt(sales[peakIdx])}.` +
             whySentence(scen[peakIdx], true));
  if (lowIdx !== peakIdx) {
    items.push(`The weakest open day is <b>${weekday(scen[lowIdx].date)}</b> (Day ${lowIdx + 1}) at about ${fmt(sales[lowIdx])}.` +
               whySentence(scen[lowIdx], false));
  }
  if (closedDays.length > 0) {
    const names = closedDays.map(d => weekday(d.date)).join(", ");
    items.push(`The store is closed on <b>${names}</b>, so no sales are expected.`);
  }

  // Scenario vs baseline
  const scenTotal = sumSales(scen);
  const baseTotal = sumSales(base);
  const diff = scenTotal - baseTotal;
  const pct  = baseTotal === 0 ? 0 : (diff / baseTotal) * 100;
  if (Math.abs(pct) < 0.5) {
    items.push("The selected scenario gives <b>about the same</b> total sales as normal conditions.");
  } else if (diff > 0) {
    items.push(`The selected scenario is forecast to <b>increase</b> total sales by ${fmt(diff)} (${pct.toFixed(1)}%) compared with normal conditions.`);
  } else {
    items.push(`The selected scenario is forecast to <b>reduce</b> total sales by ${fmt(-diff)} (${Math.abs(pct).toFixed(1)}%) compared with normal conditions.`);
  }

  // Strongest weekday on average (only meaningful with 2+ weeks)
  if (scen.length >= 14) {
    const totals = {}, counts = {};
    scen.filter(d => d.predicted_sales > 0).forEach(d => {
      const name = new Date(d.date + "T00:00:00").toLocaleDateString("en-GB", { weekday: "long" });
      totals[name] = (totals[name] || 0) + d.predicted_sales;
      counts[name] = (counts[name] || 0) + 1;
    });
    const best = Object.keys(totals).reduce((a, b) =>
      totals[a] / counts[a] >= totals[b] / counts[b] ? a : b);
    items.push(`On average, <b>${best}</b> is the strongest day of the week in this period.`);
  }

  if (scen.some(d => d.why)) {
    items.push("Click the marked highest and lowest days on the <b>Sales History and Forecast</b> chart for the full breakdown of any day.");
  }

  document.getElementById("insights-list").innerHTML =
    items.map(t => `<li>${t}</li>`).join("");
  document.getElementById("insights").hidden = false;
}

button.addEventListener("click", runForecast);


//  Start-up 
setDefaultStartDate();
refreshLocks();
// The browser can restore ticked switches on reload, so give them their default days
if (promoBox.checked) promoPicker.applyPreset("weekdays");
if (holidaySelect.value !== "None") statePicker.applyPreset("first-day");
if (schoolBox.checked) schoolPicker.applyPreset("every");
renderAllPickers();
loadStores();