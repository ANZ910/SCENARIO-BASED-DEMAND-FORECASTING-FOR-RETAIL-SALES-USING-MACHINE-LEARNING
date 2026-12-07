import re
from datetime import date, timedelta

from flask import Flask, Response, render_template, request, jsonify
import predict
import upload_data

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 20 * 1024 * 1024   # uploads up to 20 MB

MAX_AVERAGE_SALES = 1_000_000   # sanity limit for a typed-in daily average


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/stores")
def stores():
    """Everything the store picker needs: the store list and the data range."""
    first, last = predict.get_data_range()
    return jsonify({
        "stores": predict.list_stores(),
        "first_date": first.isoformat(),
        "last_date": last.isoformat(),
        "train_cutoff": predict.TRAIN_CUTOFF,
    })


@app.route("/upload", methods=["POST"])
def upload():
    """Read and clean the user's own sales file (CSV, Excel or JSON)."""
    file = request.files.get("file")
    if file is None or not file.filename:
        return jsonify({"error": "Choose a file to upload"}), 400
    try:
        summary = upload_data.process_upload(file.filename, file.read())
    except upload_data.UploadError as e:
        return jsonify({"error": str(e)}), 400
    except Exception as e:
        app.logger.exception("Upload failed")
        # Show the technical reason too, so a problem can be traced quickly
        return jsonify({"error": "The file could not be processed. Check that it has a date and a sales column. "
                                 f"(Details: {type(e).__name__}: {e})"}), 400
    return jsonify(summary)


@app.route("/upload/<upload_id>/cleaned.csv")
def cleaned_csv(upload_id):
    """The cleaned upload with every model feature, for checking or the report."""
    store_type = request.args.get("store_type", "a")
    if store_type not in predict.STORE_TYPE_OPTIONS:
        store_type = "a"
    try:
        distance = max(0.0, float(request.args.get("distance", 0)))
    except ValueError:
        distance = 0.0
    promo2 = 1 if request.args.get("promo2") == "1" else 0
    table = upload_data.cleaned_feature_table(upload_id, request.args.get("store", "all"),
                                              store_type, distance, promo2)
    if table is None:
        return jsonify({"error": "This upload has expired. Upload the file again."}), 404
    return Response(table.to_csv(index=False), mimetype="text/csv",
                    headers={"Content-Disposition": "attachment; filename=cleaned_sales_with_features.csv"})


@app.errorhandler(413)
def too_large(_):
    return jsonify({"error": "The file is larger than 20 MB."}), 413


def parse_iso_date(value):
    """Return a date for a 'YYYY-MM-DD' string between 2000 and 2100, else None"""

    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    if not 2000 <= parsed.year <= 2100:
        return None
    return parsed


def parse_average(data, name):
    """Return (value or None, None) or (None, error_message) for an optional average."""
    value = data.get(name)
    if value is None:
        return None, None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 < value <= MAX_AVERAGE_SALES:
        return None, f"{name} must be a number above 0 (average daily sales)"
    return float(value), None


def parse_day_list(data, name, start_date, period):
    """A list of dates inside the forecast window (promo days, holiday days).
    Return (sorted list of dates, None) or (None, error_message)."""
    raw_list = data.get(name, [])
    if not isinstance(raw_list, list) or len(raw_list) > period:
        return None, f"{name} must be a list of at most {period} dates"

    days = set()
    for raw in raw_list:
        parsed = parse_iso_date(raw)
        if parsed is None:
            return None, f"{name} must contain dates written as YYYY-MM-DD"
        days.add(parsed)

    if days:
        if start_date is None:
            return None, f"start_date is required when {name} is given"
        last_day = start_date + timedelta(days=period - 1)
        if any(d < start_date or d > last_day for d in days):
            return None, f"every date in {name} must fall inside the forecast period"
    return sorted(days), None


def validate_inputs(data):
    """Return (cleaned_inputs, None) if valid, else (None, error_message) if not"""

    if not isinstance(data, dict):
        return None, "Request body must be valid JSON"

    period = data.get("forecast_period_days")
    if period not in [7, 14, 30]:
        return None, "forecast_period_days must be 7, 14, or 30"

    if data.get("promo2") not in (0, 1):
        return None, "promo2 must be 0 or 1"

    # start_date is optional: if it is missing, predict.py starts tomorrow
    start_date = None
    if data.get("start_date") is not None:
        start_date = parse_iso_date(data["start_date"])
        if start_date is None:
            return None, "start_date must be a date written as YYYY-MM-DD"

    # The days the user marked: promo, state holiday, school holiday
    # (each is a list of real dates; an empty list means none of those days)
    promo_dates, error = parse_day_list(data, "promo_dates", start_date, period)
    if error:
        return None, error
    state_holiday_dates, error = parse_day_list(data, "state_holiday_dates", start_date, period)
    if error:
        return None, error
    school_holiday_dates, error = parse_day_list(data, "school_holiday_dates", start_date, period)
    if error:
        return None, error


    # Optional: a real store (history + store facts) or the user's own recent averages
    store_id = data.get("store_id")
    if store_id is not None:
        if isinstance(store_id, bool) or not isinstance(store_id, int) or not predict.store_exists(store_id):
            return None, "store_id must be a store number from the store list"
        if start_date is None:
            return None, "start_date is required when a store is chosen"

    recent_avg_7, error = parse_average(data, "recent_avg_7")
    if error:
        return None, error
    recent_avg_30, error = parse_average(data, "recent_avg_30")
    if error:
        return None, error
    if store_id is not None and (recent_avg_7 is not None or recent_avg_30 is not None):
        return None, "Choose a store or type your own average sales, not both"

    # Optional: the user's own uploaded sales file (from /upload)
    upload_series = None
    upload_id = data.get("upload_id")
    if upload_id is not None:
        upload_store = data.get("upload_store", "all")
        if not isinstance(upload_id, str) or not isinstance(upload_store, str):
            return None, "upload_id and upload_store must be text"
        upload_series = upload_data.get_series(upload_id, upload_store)
        if upload_series is None:
            return None, "The uploaded file has expired (the server was restarted). Please upload it again."
        if store_id is not None or recent_avg_7 is not None or recent_avg_30 is not None:
            return None, "Use one sales source: a store, your own file, or typed averages"
        if start_date is None:
            return None, "start_date is required when a file is uploaded"

    # State holiday: a Rossmann type, or one of the holidays in the uploaded file
    label = data.get("state_holiday_label")
    file_holidays = (upload_series or {}).get("custom_holidays") or {}
    if not isinstance(label, str) or (label not in predict.STATE_HOLIDAY_OPTIONS and label not in file_holidays):
        options = ", ".join(list(predict.STATE_HOLIDAY_OPTIONS) + list(file_holidays))
        return None, f"state_holiday_label must be one of: {options}."
    if state_holiday_dates and label == "None":
        return None, "choose a state holiday type when state_holiday_dates is given"

    replay_actual = data.get("replay_actual", False)
    if not isinstance(replay_actual, bool):
        return None, "replay_actual must be true or false"

    # Fine-tune the model on the uploaded file (only with an upload)
    fine_tune = data.get("fine_tune", False)
    if not isinstance(fine_tune, bool):
        return None, "fine_tune must be true or false"
    if fine_tune and upload_series is None:
        return None, "fine_tune needs an uploaded sales file"

    # With a real store, its own type and competition distance are used, so the
    # dashboard values are only checked for the generic (no store) case.
    distance = data.get("competition_distance")
    store_type = data.get("store_type")
    if store_id is None:
        if isinstance(distance, bool) or not isinstance(distance, (int, float)) or distance < 0:
            return None, "competition_distance must be a number that is 0 or more"
        if not isinstance(store_type, str) or store_type not in predict.STORE_TYPE_OPTIONS:
            options = ", ".join(predict.STORE_TYPE_OPTIONS)
            return None, f"store_type must be one of: {options}."
    else:
        distance, store_type = 0, "a"

    cleaned = {
        "forecast_period_days": int(period),
        "start_date": start_date,
        "promo_dates": promo_dates,
        "promo2": int(data["promo2"]),
        "state_holiday_label": label,
        "state_holiday_dates": state_holiday_dates,
        "school_holiday_dates": school_holiday_dates,
        "competition_distance": float(distance),
        "store_type": store_type,
        "store_id": store_id,
        "recent_avg_7": recent_avg_7,
        "recent_avg_30": recent_avg_30,
        "replay_actual": replay_actual,
        "upload_series": upload_series,
        "fine_tune": fine_tune,
        "upload_id": upload_id,
    }
    return cleaned, None


@app.route("/forecast", methods=["POST"])
def forecast():
    data = request.get_json(silent=True)
    cleaned, error = validate_inputs(data)
    if error:
        return jsonify({"error": error}), 400

    try:
        fine_tune = cleaned.pop("fine_tune")
        upload_id = cleaned.pop("upload_id")
        fine_tune_info = None
        if fine_tune:
            start = cleaned["start_date"]
            model, fine_tune_info = upload_data.fine_tuned_model(
                upload_id, start, cleaned["store_type"], cleaned["competition_distance"], cleaned["promo2"])
            cleaned["model"] = model
        result = predict.generate_forecast(**cleaned)
        result["fine_tune"] = fine_tune_info
    except upload_data.UploadError as e:
        return jsonify({"error": str(e)}), 400
    except Exception:
        app.logger.exception("Forecast generation failed")
        return jsonify({
            "error": "something went wrong while generating the forecast. Please try again"
        }), 500

    return jsonify(result)


if __name__ == "__main__":
    predict.warm_up()
    app.run(debug=True, use_reloader=False)