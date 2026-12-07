# predict2.py - extensions to the forecasting engine in predict.py
#
# predict.py is the core engine: data, model, features, seeding, the recursive
# scenario/baseline forecast and generate_forecast(). This module holds the
# features added on top of it:
#
#   1. "Why" explanations
#        - forecast days: XGBoost feature contributions (SHAP values), grouped
#          into plain drivers and compared with the average forecast day
#        - actual days: the store's own records (promo uplift, weekday
#          pattern, holiday closures, school holidays, season)
#   2. Holiday names from an uploaded file, and closures on them
#   3. The illustrative filler drawn on the chart between the end of the
#      data and a future forecast (chart only, never a model input)
#   4. Fine-tuning the Rossmann model on an uploaded file
#
# generate_forecast() in predict.py calls these functions; upload_data.py
# calls fine_tune().

from datetime import timedelta

import numpy as np
import pandas as pd
import xgboost as xgb
from xgboost import XGBRegressor

import predict   # only used inside functions, so the two modules can import each other


# ---------------------------------------------------------------------------
# "Why" explanations
# ---------------------------------------------------------------------------
# Predicted days: XGBoost can split every prediction into one contribution per
# input feature (SHAP values, pred_contribs=True); the contributions plus a
# fixed base value add up exactly to the prediction. The 21 features are
# grouped into a few plain-language drivers. A day is explained against the
# AVERAGE open day of the same forecast, so the store's overall sales level
# cancels out and what is left is what makes this day higher or lower.
DRIVER_GROUPS = {
    "Promo": "promo",
    "DayOfWeek": "weekday",
    "StateHoliday": "state_holiday",
    "SchoolHoliday": "school_holiday",
    "Sales_Lag_7": "recent", "Sales_Lag_14": "recent", "Sales_Lag_30": "recent",
    "RollingMean_7": "recent", "RollingMean_30": "recent",
    "Year": "season", "Month": "season", "Day": "season", "WeekOfYear": "season",
    "Promo2": "campaign", "PromoInterval": "campaign", "PromoDuration": "campaign",
    "StoreType": "store", "Assortment": "store", "Open": "store",
    "CompetitionOpenDuration": "competition", "CompetitionDistance_Log": "competition",
}
WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July",
               "August", "September", "October", "November", "December"]


def feature_contributions(feature_rows, model=None):
    """One dict {group: contribution} per row (SHAP values from XGBoost)."""
    if not feature_rows:
        return []
    X = pd.DataFrame(feature_rows)[predict.FEATURE_ORDER]
    contribs = (model or predict._get_model()).get_booster().predict(xgb.DMatrix(X), pred_contribs=True)
    out = []
    for row in contribs:
        groups = {}
        for name, value in zip(predict.FEATURE_ORDER, row[:-1]):   # last column is the base value
            g = DRIVER_GROUPS[name]
            groups[g] = groups.get(g, 0.0) + float(value)
        out.append(groups)
    return out


def _driver_text(group, f, state_label, effect):
    """A short sentence for one driver of one day (f = that day's raw inputs)."""
    up = effect > 0
    if group == "promo":
        return "Promo runs on this day" if f["Promo"] else "No promo on this day"
    if group == "weekday":
        name = WEEKDAY_NAMES[f["DayOfWeek"] - 1]
        return f"It is a {name} ({name}s sell {'more' if up else 'less'} than other days)"
    if group == "state_holiday":
        return f"State holiday ({state_label})" if state_label else "No state holiday"
    if group == "school_holiday":
        return "School holiday" if f["SchoolHoliday"] else "Not a school holiday"
    if group == "recent":
        return ("Recent sales (previous 7 to 30 days) are " + ("higher" if up else "lower")
                + ", and the model carries that level forward")
    if group == "season":
        return f"Time of year ({MONTH_NAMES[f['Month'] - 1]}, week {f['WeekOfYear']})"
    if group == "campaign":
        return "Continuous campaign running" if f["Promo2"] else "No continuous campaign"
    if group == "competition":
        return (f"Nearest competitor has been open about {f['CompetitionOpenDuration']} months "
                "(the model links this to sales)")
    return "Store profile (type, assortment)"


def _driver_short(group, f, state_label, effect):
    """A few words for the same driver, for the Key Insights sentences."""
    up = effect > 0
    return {
        "promo": "a promo day" if f["Promo"] else "no promo that day",
        "weekday": f"it is a {WEEKDAY_NAMES[f['DayOfWeek'] - 1]}",
        "state_holiday": f"a state holiday ({state_label})" if state_label else "no state holiday",
        "school_holiday": "a school holiday" if f["SchoolHoliday"] else "no school holiday",
        "recent": "higher recent sales carried forward" if up else "lower recent sales carried forward",
        "season": f"the time of year ({MONTH_NAMES[f['Month'] - 1]})",
        "campaign": "the continuous campaign" if f["Promo2"] else "no continuous campaign",
        "competition": "how long the nearby competitor has been open",
        "store": "the store profile",
    }.get(group, "other small effects")


def explain_track(track, features, state_label_by_date=None, model=None):
    """Attach a 'why' to every open day of a forecast track.
    state_label_by_date: "YYYY-MM-DD" -> holiday name shown to the user."""
    open_idx = [i for i, f in enumerate(features) if f is not None]
    if not open_idx:
        return
    contribs = feature_contributions([features[i] for i in open_idx], model)
    groups = sorted({g for c in contribs for g in c})
    mean = {g: float(np.mean([c.get(g, 0.0) for c in contribs])) for g in groups}
    mean_pred = float(np.mean([track[i]["predicted_sales"] for i in open_idx]))
    # A driver can only explain why one day differs from another if its inputs
    # differ between the days (e.g. promo on some days, off on others). When an
    # input is the same on every day, its small remaining differences come from
    # interactions inside the trees, so they go into "other effects".
    varying = set()
    for g in groups:
        cols = [name for name, grp in DRIVER_GROUPS.items() if grp == g]
        if len({tuple(features[i][c] for c in cols) for i in open_idx}) > 1:
            varying.add(g)

    for i, c in zip(open_idx, contribs):
        f = features[i]
        day = track[i]
        diff = day["predicted_sales"] - mean_pred
        state_label = (state_label_by_date or {}).get(day["date"])

        deltas = sorted(((g, c.get(g, 0.0) - mean[g]) for g in groups),
                        key=lambda x: abs(x[1]), reverse=True)
        threshold = max(25.0, 0.01 * mean_pred)
        drivers = [{"group": g, "effect": round(e), "text": _driver_text(g, f, state_label, e),
                    "short": _driver_short(g, f, state_label, e)}
                   for g, e in deltas if abs(e) >= threshold and g in varying][:4]
        other = diff - sum(d["effect"] for d in drivers)
        if abs(other) >= threshold:
            drivers.append({"group": "other", "effect": round(other),
                            "text": "Other smaller effects together", "short": "other small effects"})

        facts = [
            f"{WEEKDAY_NAMES[f['DayOfWeek'] - 1]}, {MONTH_NAMES[f['Month'] - 1]} {f['Day']}",
            "Promo: yes" if f["Promo"] else "Promo: no",
            f"State holiday: {state_label}" if state_label else "State holiday: no",
            "School holiday: yes" if f["SchoolHoliday"] else "School holiday: no",
            "Continuous campaign: on" if f["Promo2"] else "Continuous campaign: off",
        ]
        day["why"] = {
            "kind": "predicted",
            "average": round(mean_pred),
            "vs_average": round(diff),
            "vs_average_pct": round(diff / mean_pred * 100, 1) if mean_pred else 0.0,
            "drivers": drivers,
            "facts": facts,
        }


def series_holiday_name(series, idx):
    """The holiday name of day idx of a series, or None if it is not a holiday."""
    raw = series["state_holiday"][idx]
    if raw == "0":
        return None
    names = series.get("holiday_names") or {}
    return names.get(idx) or predict._STATE_HOLIDAY_RAW_TO_LABEL.get(raw, "Public Holiday")


def resolve_holiday(label, series):
    """(model code, closed?) for a holiday label: a Rossmann label, or a
    holiday name from the user's file. A file holiday is given to the model as
    a Public Holiday; if the file shows the store usually closes that day, the
    forecast keeps the store closed on it."""
    if label in predict.STATE_HOLIDAY_OPTIONS:
        return predict.STATE_HOLIDAY_OPTIONS[label], False
    custom = (series or {}).get("custom_holidays") or {}
    if label in custom:
        return custom[label]["code"], bool(custom[label]["closed"])
    raise ValueError(f"Unknown state holiday {label!r}")


def series_stats(series):
    """What is typical for this store, from its own past sales."""
    sales = series["sales"]
    first = series["first_date"]
    open_mask = sales > 0
    if not open_mask.any():
        return None
    weekday = np.array([(first + timedelta(days=i)).weekday() for i in range(series["num_days"])])
    promo = np.array([c == "1" for c in series["promo"]])
    school = np.array([c == "1" for c in series["school"]])
    overall = float(sales[open_mask].mean())

    weekday_mean = {}
    for w in range(7):
        m = open_mask & (weekday == w)
        if m.sum() >= 3:
            weekday_mean[w] = float(sales[m].mean())

    def lift(flag):
        """Average % difference on flagged days vs other days of the same weekday."""
        diffs = []
        for w in range(7):
            on, off = open_mask & flag & (weekday == w), open_mask & ~flag & (weekday == w)
            if on.sum() >= 3 and off.sum() >= 3:
                diffs.append(sales[on].mean() / sales[off].mean() - 1)
        return float(np.mean(diffs) * 100) if diffs else None

    return {"overall": overall, "weekday_mean": weekday_mean,
            "promo_lift": lift(promo), "school_lift": lift(school),
            "has_promo_data": bool(promo.any())}


def explain_actual_day(series, stats, idx):
    """Why a real (recorded) day was high or low, from the store's own records.
    These are recorded conditions compared with what is normal for this store,
    not model output."""
    sales = series["sales"]
    value = float(sales[idx])
    d = series["first_date"] + timedelta(days=idx)
    overall = stats["overall"]
    diff_pct = (value / overall - 1) * 100
    high = diff_pct >= 0
    reasons = []

    def closed(j):
        return 0 <= j < series["num_days"] and sales[j] <= 0

    def state(j):
        return series["state_holiday"][j] if 0 <= j < series["num_days"] else "0"

    # Promotion
    promo_on = series["promo"][idx] == "1"
    lift = stats["promo_lift"]
    if promo_on and lift is not None and lift > 3:
        reasons.append({"dir": "up", "text": f"A promotion was running. On promo days this store sells "
                                              f"about {lift:.0f}% more than on the same weekday without one."})
    elif not promo_on and not high and stats["has_promo_data"] and lift is not None and lift > 3:
        reasons.append({"dir": "down", "text": f"No promotion that day. Promo days sell about {lift:.0f}% more "
                                                f"at this store."})

    # Weekday pattern
    wm = stats["weekday_mean"]
    if d.weekday() in wm and len(wm) >= 3:
        w_pct = (wm[d.weekday()] / overall - 1) * 100
        name = WEEKDAY_NAMES[d.weekday()]
        ranked = sorted(wm, key=wm.get)
        if (high and w_pct >= 4) or (not high and w_pct <= -4):
            extra = ""
            if d.weekday() == ranked[-1]:
                extra = f" ({name} is its busiest day)"
            elif d.weekday() == ranked[0]:
                extra = f" ({name} is its quietest day)"
            if name == "Monday" and series["closed_on_sunday"] and high:
                extra += "; the store is closed on Sunday, so Monday catches that demand"
            reasons.append({"dir": "up" if w_pct > 0 else "down",
                            "text": f"{name}s at this store average {abs(w_pct):.0f}% "
                                    f"{'above' if w_pct > 0 else 'below'} its normal day{extra}."})

    # Closures around the day (holidays): shoppers buy before / after
    def holiday_name(j):
        return series_holiday_name(series, j) or "closed"

    def unusual_closure(j):
        """Closed on a day that is not just the normal Sunday closure (a holiday)."""
        if not closed(j):
            return False
        return (series["first_date"] + timedelta(days=j)).weekday() != 6 or state(j) != "0"

    ahead = [j for j in (idx + 1, idx + 2) if unusual_closure(j)]
    if ahead:
        j = ahead[0]
        label = holiday_name(j)
        when = (series["first_date"] + timedelta(days=j)).strftime("%d %b")
        reasons.append({"dir": "up" if high else "down",
                        "text": f"The store was closed soon after ({label}, {when})"
                                + (", so customers shopped ahead." if high else ".")})
    behind = [j for j in (idx - 1, idx - 2) if unusual_closure(j)]
    if behind:
        label = holiday_name(behind[0])
        reasons.append({"dir": "up" if high else "down",
                        "text": f"First trading day after the store was closed ({label})."})
    if state(idx) != "0":
        reasons.append({"dir": "up" if high else "down",
                        "text": f"State holiday ({series_holiday_name(series, idx)}) "
                                f"and the store stayed open."})

    # School holiday
    s_lift = stats["school_lift"]
    if series["school"][idx] == "1" and s_lift is not None and abs(s_lift) >= 3:
        reasons.append({"dir": "up" if s_lift > 0 else "down",
                        "text": f"School holiday. This store sells about {abs(s_lift):.0f}% "
                                f"{'more' if s_lift > 0 else 'less'} in school holidays."})

    # Season
    if d.month == 12 and d.day <= 24 and high:
        reasons.append({"dir": "up", "text": "Christmas shopping season (December, before Christmas)."})

    if not reasons:
        reasons.append({"dir": "none", "text": "No recorded promotion, holiday or weekday pattern explains "
                                               "this day. It may be normal day-to-day variation, or something "
                                               "the data does not record (weather, a local event, stock levels)."})
    elif wm.get(d.weekday()):
        w_diff = (value / wm[d.weekday()] - 1) * 100
        if abs(w_diff) >= 30 and not any(r["dir"] == ("up" if w_diff > 0 else "down") and "promotion" in r["text"]
                                         for r in reasons):
            reasons.append({"dir": "up" if w_diff > 0 else "down",
                            "text": f"It is also {abs(w_diff):.0f}% {'above' if w_diff > 0 else 'below'} a "
                                    f"typical {WEEKDAY_NAMES[d.weekday()]} here, more than the recorded "
                                    f"conditions alone usually explain."})

    return {
        "kind": "actual",
        "average": round(overall),
        "vs_average": round(value - overall),
        "vs_average_pct": round(diff_pct, 1),
        "reasons": reasons,
        "facts": [
            f"{WEEKDAY_NAMES[d.weekday()]}, {d.strftime('%d %b %Y')}",
            "Promo: yes" if promo_on else "Promo: no",
            ("State holiday: " + series_holiday_name(series, idx)) if state(idx) != "0"
            else "State holiday: no",
            "School holiday: yes" if series["school"][idx] == "1" else "School holiday: no",
        ],
    }


# ---------------------------------------------------------------------------
# Illustrative filler for the gap between the data and the forecast
# ---------------------------------------------------------------------------
# Rossmann data ends on 2015-07-31, so a forecast that starts in 2026 leaves a
# gap of many years on the chart. The filler gives the chart a short, realistic
# run-up to the forecast. It is ONLY drawn on the chart: it is built after the
# forecast and is never used as a model input (the forecast is seeded from the
# store's last real 30 trading days, exactly as before).
BRIDGE_DAYS = 14


def illustrative_bridge(series, start_date, seed, closed_on_sunday):
    """Up to BRIDGE_DAYS filler days just before start_date, or None when the
    data reaches the forecast. Each day copies the store's real sales from the
    same weekday 52 weeks earlier (stepping back whole years until inside the
    data), then the whole run is scaled to the store's recent level (the 30-day
    seed), so it joins the real history and the forecast smoothly."""
    last = predict._series_last_date(series)
    gap_days = (start_date - last).days - 1
    if gap_days <= 0:
        return None
    n = min(BRIDGE_DAYS, gap_days)
    sales = series["sales"]
    stats = series_stats(series)
    if stats is None:
        return None

    template = []
    for k in range(n, 0, -1):
        d = start_date - timedelta(days=k)
        if closed_on_sunday and d.weekday() == 6:
            template.append((d, None))
            continue
        ref = d
        while ref > last:
            ref -= timedelta(days=364)      # 52 weeks: same weekday, about the same time of year
        idx = (ref - series["first_date"]).days
        value = float(sales[idx]) if 0 <= idx < series["num_days"] and sales[idx] > 0 else None
        if value is None:                   # holiday or before the data: use the weekday average
            value = stats["weekday_mean"].get(d.weekday(), stats["overall"])
        template.append((d, value))

    values = [v for _, v in template if v is not None]
    if not values:
        return None
    level = float(np.mean(seed)) if seed else stats["overall"]
    scale = level / float(np.mean(values))
    return {
        "days": [{"date": d.strftime("%Y-%m-%d"),
                  "sales": round(v * scale) if v is not None else None} for d, v in template],
        "gap_days": gap_days,
        "note": ("Illustrative filler, not real data and not used by the model. Each day copies this "
                 "store's real sales on the same weekday about a year (or more) earlier, scaled to its "
                 "level in the last 30 trading days the forecast is based on."),
    }


# ---------------------------------------------------------------------------
# Fine-tuning on the user's own file
# ---------------------------------------------------------------------------
# The Rossmann model is kept as it is; extra trees are added on top of it,
# trained on the user's data (XGBoost "continued training", xgb_model=...).
# Each new tree learns what the Rossmann model gets wrong for this file (for
# example busy Sundays at a cafe), so the general patterns learned from 1,115
# stores are kept and corrected for the user's stores.
FINE_TUNE_PARAMS = dict(
    learning_rate=0.05,
    max_depth=6,           # smaller trees than the base model: less data, less to correct
    subsample=0.9,
    colsample_bytree=0.9,
    random_state=42,
    n_jobs=-1,
)
FINE_TUNE_MAX_TREES = 400
FINE_TUNE_MIN_ROWS = 60
FINE_TUNE_VALIDATION_SHARE = 0.15


def _mape(actual, predicted):
    actual, predicted = np.asarray(actual, float), np.maximum(np.asarray(predicted, float), 0)
    return float(np.mean(np.abs(actual - predicted) / actual) * 100)


def fine_tune(train_df):
    """Fine-tune the Rossmann model on train_df (Date, Sales and the 21
    features, open days only). Returns (model, info).

    1. The newest 15% of the dates are held back as a validation set.
    2. Trees are added on the older 85% until the validation error stops
       improving (early stopping) - this picks how many trees to add.
    3. If that beats the Rossmann model on the validation set, the same number
       of trees is trained again on ALL the data and that model is returned;
       otherwise the Rossmann model is returned unchanged.
    The validation errors are one-step (each day predicted from real past
    sales), the same style as the notebook's test scores."""
    base = predict._get_model()
    base_rounds = base.get_booster().num_boosted_rounds()
    df = train_df.sort_values("Date").reset_index(drop=True)
    dates = sorted(df["Date"].unique())
    cut = dates[int(len(dates) * (1 - FINE_TUNE_VALIDATION_SHARE))]
    train, valid = df[df["Date"] < cut], df[df["Date"] >= cut]

    before = _mape(valid["Sales"], base.predict(valid[predict.FEATURE_ORDER]))
    probe = XGBRegressor(n_estimators=FINE_TUNE_MAX_TREES, early_stopping_rounds=30, **FINE_TUNE_PARAMS)
    probe.fit(train[predict.FEATURE_ORDER], train["Sales"], eval_set=[(valid[predict.FEATURE_ORDER], valid["Sales"])],
              xgb_model=base.get_booster(), verbose=False)
    new_trees = int(probe.best_iteration + 1 - base_rounds)
    after = _mape(valid["Sales"], probe.predict(valid[predict.FEATURE_ORDER]))

    info = {
        "rows": int(len(df)),
        "first_date": str(pd.Timestamp(df["Date"].min()).date()),
        "last_date": str(pd.Timestamp(df["Date"].max()).date()),
        "validation_from": str(pd.Timestamp(cut).date()),
        "validation_mape_before": round(before, 2),
        "validation_mape_after": round(after, 2),
        "trees_added": max(new_trees, 0),
        "used": False,
    }
    if new_trees <= 0 or after >= before:
        return base, info

    final = XGBRegressor(n_estimators=new_trees, **FINE_TUNE_PARAMS)
    final.fit(df[predict.FEATURE_ORDER], df["Sales"], xgb_model=base.get_booster(), verbose=False)
    info["used"] = True
    return final, info
