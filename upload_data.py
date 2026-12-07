# Upload and clean a user's own sales file for the dashboard.
#
# The user can bring daily sales from their own store as CSV, Excel or JSON.
# Only two columns are required: a date and the sales amount. This module
#   1. reads the file and finds the columns (flexible names: "Date", "date",
#      "Tarikh", "Sales", "Revenue", "Amount" ...),
#   2. cleans it (bad dates, non-numeric sales, negative sales, duplicate
#      rows, many rows per day, missing days, future dates),
#   3. builds the same daily "series" that predict.py uses for a Rossmann
#      store, so the forecast, chart and explanations work the same way, and
#   4. can export the cleaned table with every model feature filled in
#      (DayOfWeek, Year, Month, Day, WeekOfYear, lags, rolling means and the
#      store-level columns), exactly as the model receives them.
#
# Uploads are kept in memory only (the last MAX_UPLOADS), never on disk.

import io
import json
import os
import re
import uuid
from collections import OrderedDict
from datetime import date, datetime, timedelta

import numpy as np
import pandas as pd

import predict
import predict2

MAX_UPLOADS = 20
MAX_SPAN_DAYS = 3 * 366 + 5 * 366    # about 8 years of daily data
MIN_OPEN_DAYS = 14
ALLOWED_EXTENSIONS = (".csv", ".txt", ".xlsx", ".xls", ".json")

# Accepted column names (compared without case, spaces, "_" or "-")
COLUMN_ALIASES = {
    "date": ["date", "day", "salesdate", "transactiondate", "orderdate", "datetime", "tarikh", "ds"],
    "sales": ["sales", "revenue", "amount", "total", "totalsales", "netsales", "salesamount",
              "turnover", "jualan", "dailysales", "y"],
    "store": ["store", "storeid", "storeno", "branch", "outlet", "shop", "location", "kedai", "cawangan"],
    "open": ["open", "isopen", "storeopen"],
    "promo": ["promo", "promotion", "onpromo", "ispromo", "promoflag", "promosi"],
    "state_holiday": ["stateholiday", "publicholiday", "holiday", "holidayname", "holidaytype",
                      "festival", "cutiumum", "cuti", "perayaan"],
    "school_holiday": ["schoolholiday", "cutisekolah"],
    "customers": ["customers", "customercount", "footfall", "visitors", "pelanggan"],
    "store_type": ["storetype", "type", "category", "storecategory", "outlettype", "format",
                   "concept", "businesstype", "jenis", "jeniskedai"],
    "assortment": ["assortment"],
    "competition_distance": ["competitiondistance", "competitordistance"],
    "promo2": ["promo2", "continuouscampaign"],
}

DATE_FORMATS = ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y", "%d-%m-%Y", "%Y/%m/%d", "%d.%m.%Y",
                "%d/%m/%y", "%m/%d/%y", "%Y%m%d", "%d %b %Y", "%d %B %Y", "%b %d, %Y"]

STATE_HOLIDAY_WORDS = {
    "0": "0", "": "0", "no": "0", "none": "0", "false": "0", "n": "0",
    "a": "a", "public": "a", "publicholiday": "a", "public holiday": "a",
    "b": "b", "easter": "b",
    "c": "c", "christmas": "c", "xmas": "c",
}

_uploads = OrderedDict()


class UploadError(ValueError):
    """A problem with the file that the user can fix (shown to them as-is)."""


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------
def _normalise(name):
    return re.sub(r"[\s_\-\.]+", "", str(name).strip().lower())


def _read_table(filename, raw_bytes):
    ext = os.path.splitext(filename.lower())[1]
    if ext not in ALLOWED_EXTENSIONS:
        raise UploadError("Please upload a .csv, .xlsx or .json file.")
    buffer = io.BytesIO(raw_bytes)
    try:
        if ext in (".csv", ".txt"):
            text = raw_bytes.decode("utf-8-sig", errors="replace")
            # Let pandas guess the separator (comma, semicolon, tab ...)
            return pd.read_csv(io.StringIO(text), sep=None, engine="python", dtype=str)
        if ext in (".xlsx", ".xls"):
            return pd.read_excel(buffer)
        try:
            data = json.loads(raw_bytes.decode("utf-8-sig"))
        except json.JSONDecodeError:
            return pd.read_json(buffer, lines=True)
        if isinstance(data, dict):
            # {"records": [...]}, or a column -> list mapping
            lists = [v for v in data.values() if isinstance(v, list)]
            if len(lists) == 1 and lists[0] and isinstance(lists[0][0], dict):
                data = lists[0]
        return pd.DataFrame(data)
    except UploadError:
        raise
    except Exception:
        raise UploadError("The file could not be read. Check that it is a valid CSV, Excel or JSON file.")


def _find_columns(df):
    found = {}
    normalised = {_normalise(c): c for c in df.columns}
    for role, aliases in COLUMN_ALIASES.items():
        for alias in aliases:
            if alias in normalised:
                found[role] = normalised[alias]
                break
    return found


# ---------------------------------------------------------------------------
# Value parsers
# ---------------------------------------------------------------------------
def _parse_dates(col):
    """Pick the date format that reads the most rows (so 03/04/2024 is read
    consistently as one format for the whole file)."""
    if pd.api.types.is_datetime64_any_dtype(col):
        return pd.to_datetime(col, errors="coerce").dt.normalize(), "date cells (Excel)"
    text = col.astype(str).str.strip()
    best, best_count, best_fmt = None, -1, None
    for fmt in DATE_FORMATS:
        parsed = pd.to_datetime(text, format=fmt, errors="coerce")
        count = int(parsed.notna().sum())
        if count > best_count:
            best, best_count, best_fmt = parsed, count, fmt
    if best_count < 0.5 * len(text):
        parsed = pd.to_datetime(text, errors="coerce", format="mixed", dayfirst=True)
        if int(parsed.notna().sum()) > best_count:
            best, best_fmt = parsed, "mixed formats"
    return best.dt.normalize(), best_fmt


def _parse_numbers(col):
    """'RM 1,234.50', '1 234', '(120)' -> numbers; anything else -> NaN."""
    if pd.api.types.is_numeric_dtype(col):
        return pd.to_numeric(col, errors="coerce")
    text = col.astype(str).str.strip()
    negative = text.str.match(r"^\(.*\)$")
    cleaned = text.str.replace(r"[^\d.\-]", "", regex=True)
    values = pd.to_numeric(cleaned, errors="coerce")
    values[negative] = -values[negative].abs()
    return values


def _parse_flag(col):
    """1/0, yes/no, true/false, y/n -> 1/0 (unknown -> 0)."""
    text = col.fillna("").astype(str).str.strip().str.lower()
    return text.isin(["1", "1.0", "yes", "y", "true", "t", "ya"]).astype(int)


def _parse_state_holiday(col):
    """Return (model code per row, holiday name per row).
    Rossmann words (public holiday, Easter, Christmas, a/b/c, 0/no) keep their
    meaning and get no name. Yes/1/true is a public holiday. Any other text
    ("Hari Raya Aidilfitri", "Chinese New Year") is the file's own holiday: it
    keeps its name, and the model sees it as a public holiday ("a")."""
    original = col.fillna("").astype(str).str.strip().str.replace(r"\s+", " ", regex=True)
    text = original.str.lower().str.replace(r"\.0$", "", regex=True)
    code = text.map(lambda v: STATE_HOLIDAY_WORDS.get(v, STATE_HOLIDAY_WORDS.get(v.replace(" ", ""))))
    flag = code.isna() & text.isin(["1", "yes", "y", "true", "t", "ya"])
    code[flag] = "a"
    blank = code.isna() & text.isin(["", "nan", "none", "null", "-"])
    code[blank] = "0"
    custom = code.isna()
    code[custom] = "a"
    # One spelling per holiday (the first one seen), whatever the letter case
    first_spelling = {}
    for v in original[custom]:
        first_spelling.setdefault(v.lower(), v)
    names = pd.Series("", index=col.index, dtype=object)
    names[custom] = original[custom].str.lower().map(first_spelling)
    return code, names


# ---------------------------------------------------------------------------
# Cleaning
# ---------------------------------------------------------------------------
def _clean(df, columns):
    report_steps = []

    def step(label, count, detail=""):
        report_steps.append({"label": label, "count": int(count), "detail": detail})

    rows_read = len(df)
    work = pd.DataFrame(index=df.index)
    work["date"], date_format = _parse_dates(df[columns["date"]])
    work["sales"] = _parse_numbers(df[columns["sales"]])
    work["store"] = df[columns["store"]].astype(str).str.strip() if "store" in columns else "all"
    work["open"] = _parse_flag(df[columns["open"]]) if "open" in columns else np.nan
    work["promo"] = _parse_flag(df[columns["promo"]]) if "promo" in columns else 0
    work["school"] = _parse_flag(df[columns["school_holiday"]]) if "school_holiday" in columns else 0
    if "state_holiday" in columns:
        work["state"], work["holiday_name"] = _parse_state_holiday(df[columns["state_holiday"]])
    else:
        work["state"], work["holiday_name"] = "0", ""

    # 1. Exact duplicate rows (the same line entered twice)
    dup = df.duplicated()
    step("Exact duplicate rows removed", dup.sum(), "the same line appeared more than once")
    work = work[~dup]

    # 2. Unreadable dates
    bad_date = work["date"].isna()
    step("Rows with an unreadable date removed", bad_date.sum(), f"dates read as {date_format}")
    work = work[~bad_date]

    # 3. Future dates (sales cannot have happened yet)
    today = pd.Timestamp(date.today())
    future = work["date"] > today
    step("Rows dated in the future removed", future.sum())
    work = work[~future]

    # 4. Missing or non-numeric sales. A row marked closed with no sales is fine (sales = 0)
    closed_rows = work["open"] == 0
    work.loc[closed_rows & work["sales"].isna(), "sales"] = 0
    bad_sales = work["sales"].isna()
    step("Rows with missing or non-numeric sales removed", bad_sales.sum())
    work = work[~bad_sales]

    # 5. Negative sales (returns or corrections, not demand)
    negative = work["sales"] < 0
    step("Rows with negative sales removed", negative.sum(), "returns or corrections")
    work = work[~negative]

    if work.empty:
        raise UploadError("No usable rows are left after cleaning. Check the date and sales columns.")

    # 6. Several rows for the same day (e.g. one row per transaction or product)
    groups = work.groupby(["store", "date"])
    per_day = groups.agg(
        sales=("sales", "sum"), open=("open", "max"), promo=("promo", "max"),
        school=("school", "max"), state=("state", "max"), holiday_name=("holiday_name", "max"),
    ).reset_index()
    step("Rows combined into one total per day", len(work) - len(per_day),
         "several rows had the same date (e.g. one row per sale or product), so they were added up")

    return per_day, report_steps, rows_read, date_format


def _build_series(per_day, store_key, columns):
    """One store's daily calendar (every day from first to last) in the
    predict.py series shape, plus its own cleaning notes."""
    d = per_day[per_day["store"] == store_key].sort_values("date")
    first, last = d["date"].min().date(), d["date"].max().date()
    num_days = (last - first).days + 1
    if num_days > MAX_SPAN_DAYS:
        raise UploadError("The file covers more than 8 years of days. Upload a shorter period.")

    idx = (d["date"].dt.date.map(lambda x: (x - first).days)).to_numpy()
    sales = np.zeros(num_days, dtype=float)
    promo = np.zeros(num_days, dtype=int)
    school = np.zeros(num_days, dtype=int)
    state = np.array(["0"] * num_days, dtype="<U1")

    open_flag = d["open"].to_numpy()
    raw_sales = d["sales"].to_numpy(dtype=float)
    # A day counts as open only if it sold something (the same rule as training);
    # a day marked closed keeps 0 even if a stray amount was entered
    sales[idx] = np.where(np.nan_to_num(open_flag, nan=1) == 0, 0, raw_sales)
    promo[idx] = d["promo"].to_numpy()
    school[idx] = d["school"].to_numpy()
    state[idx] = d["state"].to_numpy()
    holiday_names = {int(i): n for i, n in zip(idx, d["holiday_name"]) if n}

    missing = num_days - len(d)
    zero_days = int(((raw_sales == 0) | (np.nan_to_num(open_flag, nan=1) == 0)).sum())

    weekday = (first.weekday() + np.arange(num_days)) % 7      # 0 = Monday
    sundays = weekday == 6
    closed_on_sunday = bool(sundays.sum() == 0 or np.mean(sales[sundays] > 0) < 0.5)

    open_sales = sales[sales > 0]
    q1, q3 = np.percentile(open_sales, [25, 75]) if len(open_sales) else (0, 0)
    very_high = int((open_sales > q3 + 3 * (q3 - q1)).sum()) if len(open_sales) >= 20 else 0

    notes = [
        {"label": "Missing calendar days filled in as closed (no sales)", "count": int(missing),
         "detail": "days between the first and last date that had no row"},
        {"label": "Days with zero sales or marked closed (treated as closed)", "count": zero_days},
        {"label": "Unusually high days flagged (kept, they may be real peaks)", "count": very_high},
    ]
    series = {
        "first_date": first,
        "num_days": num_days,
        "sales": sales,
        "promo": "".join(map(str, promo)),
        "school": "".join(map(str, school)),
        "state_holiday": "".join(state),
        "holiday_names": holiday_names,
        "closed_on_sunday": closed_on_sunday,
        "label": "your file" if store_key == "all" else f"your file (store {store_key})",
    }
    return series, notes, int((sales > 0).sum())


def _store_keys(df, columns):
    """The store key of every raw row (the same text the cleaning step uses)."""
    if "store" in columns:
        return df[columns["store"]].astype(str).str.strip()
    return pd.Series("all", index=df.index)


def _most_common(values):
    values = values.dropna().astype(str).str.strip()
    values = values[~values.str.lower().isin(["", "nan", "none"])]
    return values.mode().iloc[0] if len(values) else None


def _store_facts(df, columns, keys, key):
    """Optional store-level columns for one store, if the file has them."""
    rows = df[keys == key]
    facts = {}
    if "competition_distance" in columns:
        v = _parse_numbers(rows[columns["competition_distance"]]).dropna()
        if len(v) and v.iloc[0] >= 0:
            facts["competition_distance"] = float(v.iloc[0])
    if "promo2" in columns:
        facts["promo2"] = int(_parse_flag(rows[columns["promo2"]]).max())
    return facts


def _rossmann_type(label):
    """'a', 'Type B', 'store type c' -> the Rossmann code; anything else -> None."""
    m = re.fullmatch(r"(?:store\s*)?(?:type\s*)?([abcd])", str(label).strip().lower())
    return m.group(1) if m else None


def _map_store_types(stores, type_by_store):
    """Give every store type in the file a model store type (a-d).

    The model only learned Rossmann's four types, so a type from the file
    ("Cafe", "Drive-thru") is linked to the Rossmann type that behaves most
    like it: type B if its stores trade on Sundays (B is the only Rossmann
    type that does), otherwise type A (the most common type). The file's
    own sales history still sets the level and weekly pattern of the forecast."""
    by_label = {}
    for key, label in type_by_store.items():
        if key in stores and label:
            by_label.setdefault(label, []).append(key)
    types = []
    for label, keys in sorted(by_label.items(), key=lambda x: x[0].lower()):
        code = _rossmann_type(label)
        if code:
            reason = "a Rossmann store type"
        else:
            open_sunday = sum(not stores[k]["series"]["closed_on_sunday"] for k in keys)
            if open_sunday * 2 >= len(keys):
                code, reason = "b", "its stores trade on Sundays, like Rossmann type B"
            else:
                code, reason = "a", "its stores close on Sundays, like Rossmann type A"
        types.append({"label": label, "code": code, "reason": reason, "stores": keys})
    return types


def _holiday_stats(series, names):
    """For each holiday name in the file: how often this store had it, how
    often it closed, and how much more or less it sold when open."""
    sales = series["sales"]
    first = series["first_date"]
    weekday = (first.weekday() + np.arange(series["num_days"])) % 7
    open_mask = sales > 0
    weekday_mean = {w: float(sales[open_mask & (weekday == w)].mean())
                    for w in range(7) if (open_mask & (weekday == w)).sum() >= 3}
    out = {}
    for name in names:
        days = [i for i, n in series["holiday_names"].items() if n == name]
        closed_days = [i for i in days if sales[i] <= 0]
        open_days = [i for i in days if sales[i] > 0 and weekday[i] in weekday_mean]
        lift = (float(np.mean([sales[i] / weekday_mean[weekday[i]] - 1 for i in open_days]) * 100)
                if open_days else None)
        out[name] = {
            "code": "a",
            "days": len(days),
            "closed_days": len(closed_days),
            # the store usually shuts on this holiday: keep it closed in forecasts
            "closed": bool(days) and len(closed_days) * 2 > len(days),
            "lift_pct": round(lift, 1) if lift is not None else None,
        }
    return out


def process_upload(filename, raw_bytes):
    """Read, clean and store an uploaded file. Returns the summary the
    dashboard shows; raises UploadError with a readable message."""
    df = _read_table(filename, raw_bytes)
    if df is None or df.empty:
        raise UploadError("The file is empty.")
    df = df.dropna(how="all")
    columns = _find_columns(df)
    missing = [r for r in ("date", "sales") if r not in columns]
    if missing:
        raise UploadError(
            f"Could not find a {' or a '.join(missing)} column. Columns in your file: "
            f"{', '.join(map(str, df.columns[:12]))}. Name them 'Date' and 'Sales' (or e.g. 'Revenue', 'Amount')."
        )

    per_day, steps, rows_read, date_format = _clean(df, columns)

    stores = {}
    keys_found = list(per_day["store"].unique())
    numeric = all(re.fullmatch(r"\d+(\.0)?", k) for k in keys_found)
    for key in sorted(keys_found, key=(lambda k: float(k)) if numeric else str.lower):
        series, notes, open_days = _build_series(per_day, key, columns)
        if open_days < MIN_OPEN_DAYS:
            continue
        if key != "all":
            series["label"] = f"store {key}"
        stores[key] = {"series": series, "notes": notes, "open_days": open_days}
    if not stores:
        raise UploadError(f"Each store needs at least {MIN_OPEN_DAYS} days with sales. "
                          "The file has fewer after cleaning.")

    # Store types: the file's own names, each linked to a model type
    keys = _store_keys(df, columns)
    type_by_store = {}
    if "store_type" in columns:
        for key in stores:
            type_by_store[key] = _most_common(df.loc[keys == key, columns["store_type"]])
    store_types = _map_store_types(stores, type_by_store)
    code_by_label = {t["label"]: t["code"] for t in store_types}

    # Holidays: the file's own holiday names (Rossmann words keep their meaning)
    holiday_names = sorted({n for info in stores.values()
                            for n in info["series"]["holiday_names"].values()}, key=str.lower)
    for info in stores.values():
        info["series"]["custom_holidays"] = _holiday_stats(info["series"], holiday_names)
    holidays = []
    for name in holiday_names:
        per_store = [info["series"]["custom_holidays"][name] for info in stores.values()]
        holidays.append({"name": name,
                         "days": sum(h["days"] for h in per_store),
                         "closed_days": sum(h["closed_days"] for h in per_store)})

    for key, info in stores.items():
        info["facts"] = _store_facts(df, columns, keys, key)
        label = type_by_store.get(key)
        info["store_type_label"] = label
        info["model_store_type"] = code_by_label.get(label)

    filled = []
    if "promo" not in columns:
        filled.append("Promo = 0 on every day (no promo column)")
    if "state_holiday" not in columns:
        filled.append("StateHoliday = none (no holiday column)")
    if "school_holiday" not in columns:
        filled.append("SchoolHoliday = 0 (no school holiday column)")
    if "open" not in columns:
        filled.append("Open = 1 on days with sales, closed otherwise")
    store_level = []
    if store_types:
        mapping = "; ".join(f"{t['label']} = type {t['code'].upper()} ({t['reason']})" for t in store_types)
        store_level.append(f"StoreType: from your file. The model learned 4 Rossmann types, so each of "
                           f"your types is linked to one: {mapping}")
    else:
        store_level.append("StoreType: from Scenario Settings (Store Type)")
    if holiday_names:
        store_level.append(f"StateHoliday: your holidays ({', '.join(holiday_names)}) are given to the model "
                           "as Public Holiday; a holiday on which a store usually closed in your file is "
                           "forecast as closed")
    for key, name, setting in (("competition_distance", "CompetitionDistance", "Competition Distance"),
                               ("promo2", "Promo2", "Continuous campaign")):
        in_file = any(key in info["facts"] for info in stores.values())
        store_level.append(f"{name}: from your file" if in_file else f"{name}: from Scenario Settings ({setting})")
    store_level.append("Assortment: a (basic), PromoInterval and the duration columns: worked out "
                       "from these settings, as for a generic store")

    upload_id = uuid.uuid4().hex
    _uploads[upload_id] = {"filename": filename, "stores": stores,
                           "created": datetime.now().isoformat(timespec="seconds")}
    while len(_uploads) > MAX_UPLOADS:
        _uploads.popitem(last=False)

    return {
        "upload_id": upload_id,
        "filename": filename,
        "rows_read": rows_read,
        "columns_found": {role: str(col) for role, col in columns.items()},
        "steps": steps,
        "filled_defaults": filled,
        "store_level": store_level,
        "computed_features": ["DayOfWeek", "Year", "Month", "Day", "WeekOfYear",
                              "Sales_Lag_7", "Sales_Lag_14", "Sales_Lag_30",
                              "RollingMean_7", "RollingMean_30"],
        "store_types": store_types,
        "holidays": holidays,
        "stores": [
            {
                "key": key,
                "label": info["series"]["label"],
                "first_date": info["series"]["first_date"].isoformat(),
                "last_date": predict._series_last_date(info["series"]).isoformat(),
                "open_days": info["open_days"],
                "closed_on_sunday": info["series"]["closed_on_sunday"],
                "notes": info["notes"],
                "has_promo": "promo" in columns,
                "facts": info["facts"],
                "store_type_label": info["store_type_label"],
                "model_store_type": info["model_store_type"],
                "holidays": info["series"]["custom_holidays"],
            }
            for key, info in stores.items()
        ],
        "skipped_stores": int(per_day["store"].nunique() - len(stores)),
    }


def get_series(upload_id, store_key):
    entry = _uploads.get(upload_id)
    if entry is None or store_key not in entry["stores"]:
        return None
    return entry["stores"][store_key]["series"]


# ---------------------------------------------------------------------------
# Export: the cleaned table with every model feature
# ---------------------------------------------------------------------------
def _feature_rows(series, store_type, competition_distance, promo2, until=None):
    """The cleaned open days of one store with all 21 model features, exactly
    as the model receives them (categories encoded). Lags and rolling means
    are computed on open days only, as in build_data.py and the notebook.
    until: keep only days up to this date (None = all)."""
    profile = predict._make_profile(None, store_type, competition_distance, series)
    rows = []
    open_sales = []          # previous open-day sales, oldest first
    for i in range(series["num_days"]):
        value = float(series["sales"][i])
        if value <= 0:
            continue
        d = series["first_date"] + timedelta(days=i)
        if until is not None and d > until:
            break

        def lag(n):
            return open_sales[-n] if len(open_sales) >= n else np.nan

        def roll(n):
            return float(np.mean(open_sales[-n:])) if len(open_sales) >= n else np.nan

        features = predict._build_day_features(
            d, int(series["promo"][i]), int(promo2), series["state_holiday"][i],
            int(series["school"][i]), profile,
            lag(7), lag(14), lag(30), roll(7), roll(30))
        rows.append({"Date": d.isoformat(), "Sales": value, **features})
        open_sales.append(value)
    columns = ["Date", "Sales"] + predict.FEATURE_ORDER
    return pd.DataFrame(rows, columns=columns)


def cleaned_feature_table(upload_id, store_key, store_type, competition_distance, promo2):
    """The cleaned upload of one store with every model feature (for download)."""
    series = get_series(upload_id, store_key)
    if series is None:
        return None
    return _feature_rows(series, store_type, competition_distance, promo2)


def fine_tuned_model(upload_id, start_date, store_type, competition_distance, promo2):
    """The Rossmann model fine-tuned on every store in the upload, using only
    the days BEFORE start_date (so a forecast that overlaps the file is still
    a fair test). Each store uses its own type and facts from the file, and
    the dashboard settings where the file has none. Cached per upload.
    Returns (model, info)."""
    entry = _uploads.get(upload_id)
    if entry is None:
        raise UploadError("The uploaded file has expired. Please upload it again.")
    until = start_date - timedelta(days=1)
    key = (until, store_type, round(float(competition_distance)), int(promo2))
    cache = entry.setdefault("fine_tuned", {})
    if key in cache:
        return cache[key]

    frames = []
    for info in entry["stores"].values():
        facts = info.get("facts", {})
        frames.append(_feature_rows(
            info["series"],
            info.get("model_store_type") or store_type,
            facts.get("competition_distance", competition_distance),
            facts.get("promo2", promo2),
            until=until))
    data = pd.concat(frames, ignore_index=True)
    if len(data) < predict2.FINE_TUNE_MIN_ROWS:
        raise UploadError(f"Fine-tuning needs at least {predict2.FINE_TUNE_MIN_ROWS} trading days before the "
                          f"start date; the file has {len(data)}. Choose a later start date or switch "
                          "fine-tuning off.")
    data["Date"] = pd.to_datetime(data["Date"])
    model, info = predict2.fine_tune(data)
    info["stores"] = len(entry["stores"])
    cache[key] = (model, info)
    while len(cache) > 6:                   # a few settings at most, to keep memory small
        cache.pop(next(iter(cache)))
    return model, info
