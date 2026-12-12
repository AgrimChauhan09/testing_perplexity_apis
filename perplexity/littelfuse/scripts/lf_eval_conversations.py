"""Run multi-turn Littelfuse eval conversations against a local server; save full answers.
python -I lf_eval.py <port> <out.json>"""
import json, sys, time, urllib.request

port, out_path = sys.argv[1], sys.argv[2]
sys.stdout.reconfigure(encoding="utf-8")

CONVERSATIONS = [
    ["Suggest a varistor with varistor voltage 275 V AC, maximum DC voltage 350 V, and clamping voltage below 710 V.",
     "give me datasheets of al parts you suggest above",
     "is this correct datasheet??"],
    ["Suggest a capacitor with Capacitance 10 µF, Capacitance Tolerance 3%, and Input Voltage 440 V."],
    ["Recommend a vehicle connector with Maximum DC Voltage between 12–24 V and at least 4 input terminals.",
     "give me the datasheet of this part"],
    ["Suggest a TVS diode with reverse stand-off voltage 15 V and peak pulse power 1500 W."],
    ["Recommend a PTC resettable fuse with hold current 2 A and maximum voltage 60 V."],
    ["What is the hold current and trip current of 3425L200/60?"],
    ["Suggest an LCFE chip EMI filter for a 0603 footprint."],
    ["Which Littelfuse capacitor matches 25+5 µF, 440 V, and 3% capacitance tolerance?",
     "is this correct part for my req ??",
     "okay now Suggest a capacitor with Capacitance Tolerance between 3–6%, Capacitance between 10–20 µF, and Input Voltage 440 V."],
]


def ask(messages, session):
    body = {"client_id": "litt_0259c6c4", "messages": messages, "session_id": session, "stream": True,
            "skip_cache": True, "search_mode": "pro"}
    req = urllib.request.Request(f"http://localhost:{port}/api/perplexity/chat", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    text, cites = "", []
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=300) as r:
        for raw in r:
            line = raw.decode("utf-8", "ignore").strip()
            if not line.startswith("data:") or line == "data: [DONE]":
                continue
            try:
                d = json.loads(line[5:])
            except Exception:
                continue
            if d.get("display_text"):
                text = d["display_text"]
                cites = d.get("citations") or cites
            for ch in d.get("choices") or []:
                text += (ch.get("delta") or {}).get("content") or ""
    return text, cites, round(time.time() - t0, 1)


results = []
for ci, conv in enumerate(CONVERSATIONS, 1):
    messages, session = [], f"eval-lf-judge-{ci}-{int(time.time())}"
    for q in conv:
        messages.append({"role": "user", "content": q})
        try:
            a, cites, sec = ask(messages, session)
        except Exception as e:  # keep going; the judge sees the error
            a, cites, sec = f"ERROR: {e}", [], 0
        messages.append({"role": "assistant", "content": a})
        results.append({"conv": ci, "q": q, "answer": a, "citations": cites, "seconds": sec})
        print(f"[{ci}] {sec}s  {q[:70]}", flush=True)
json.dump(results, open(out_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("saved", out_path)
