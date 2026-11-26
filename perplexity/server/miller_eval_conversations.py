"""Run multi-turn Littelfuse eval conversations against a local server; save full answers.
python -I lf_eval.py <port> <out.json>"""
import json, sys, time, urllib.request

port, out_path = sys.argv[1], sys.argv[2]
sys.stdout.reconfigure(encoding="utf-8")

CONVERSATIONS = [
    ["I need an LNA for a 60 GHz link that covers 45–90 GHz. Which product fits?"],
    ["I need a single-biased LNA with 16 dB gain covering 1–22 GHz"],
    ["I need a power amplifier for a 28 GHz transmit chain. What options does Miller MMIC offer?"],
]


def ask(messages, session):
    body = {"client_id": "miller-mmic", "client_secret": "miller_demo_secret_2026", "messages": messages, "session_id": session, "stream": True,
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
    messages, session = [], f"eval-miller-{ci}-{int(time.time())}"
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
