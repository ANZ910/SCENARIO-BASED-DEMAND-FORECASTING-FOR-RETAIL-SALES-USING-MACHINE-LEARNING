import os, sys, time, pickle
from datetime import date, timedelta
import numpy as np, pandas as pd
from xgboost import XGBRegressor

sys.path.insert(0, os.getcwd())
import predict, predict2

OUT = "finetune_results.csv"
F = predict.FEATURE_ORDER
cutoff = pd.Timestamp(predict.TRAIN_CUTOFF)

df = pd.read_pickle("training_frame.pkl")
stores = sorted(df["Store"].unique())
rng = np.random.default_rng(2026)
test = sorted(int(s) for s in rng.choice(stores, 30, replace=False))
print("test stores:", test, flush=True)

full = predict._get_model()

path = "_unseen_base.pkl"
if os.path.exists(path):
    unseen = pickle.load(open(path, "rb"))
else:
    t = time.time()
    tr = df[(df["Date"] <= cutoff) & (~df["Store"].isin(test))]
    print(f"training unseen-store base on {len(tr):,} rows ...", flush=True)
    unseen = XGBRegressor(**predict.XGB_PARAMS).fit(tr[F], tr["Sales"])
    pickle.dump(unseen, open(path, "wb"))
    print(f"trained in {time.time()-t:.0f}s", flush=True)

predict._get_model = lambda: unseen

starts = {7: [], 14: [], 30: []}
last = date(2015, 7, 31)
for h in starts:
    s = cutoff.date() + timedelta(days=1)
    while s + timedelta(days=h - 1) <= last:
        starts[h].append(s)
        s += timedelta(days=7)

rows = []
for k, store in enumerate(test, 1):
    t = time.time()
    hist = df[(df["Store"] == store) & (df["Date"] <= cutoff)][["Date", "Sales"] + F]
    tuned, info = predict2.fine_tune(hist)
    models = {"unseen": unseen, "finetuned": tuned, "full": full}
    for h, ss in starts.items():
        for s in ss:
            for name, m in models.items():
                r = predict.generate_forecast(h, [], 0, "None", [], [], 0, "a", start_date=s,
                                              store_id=store, replay_actual=True, model=m)
                mt = r["metrics"]
                rows.append({"store": store, "store_type": r["store"]["store_type"], "horizon": h,
                             "start": s, "model": name, "mape": mt["mape"], "mae": mt["mae"],
                             "total_error_pct": mt["total_error_pct"], "naive_mape": mt.get("naive_mape"),
                             "naive_mae": mt.get("naive_mae"), "ft_used": info["used"],
                             "ft_trees": info["trees_added"], "ft_val_before": info["validation_mape_before"],
                             "ft_val_after": info["validation_mape_after"]})
    pd.DataFrame(rows).to_csv(OUT, index=False)
    print(f"[{k}/30] store {store}: used={info['used']} trees={info['trees_added']} "
          f"val {info['validation_mape_before']}->{info['validation_mape_after']} ({time.time()-t:.0f}s)", flush=True)
print("DONE", flush=True)
