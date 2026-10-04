from answer_comparator.llm_judge import _extract_json_payload, _normalize_verdict


def test_extract_json_payload_from_fenced_response() -> None:
    raw = """```json
{
  "context_similarity_score": 82.5,
  "verdict": "PASS",
  "reason": "Both answers cover the same compliant medical PSUs."
}
```"""
    payload = _extract_json_payload(raw)
    assert payload["context_similarity_score"] == 82.5
    assert payload["verdict"] == "PASS"


def test_extract_json_payload_from_plain_object() -> None:
    raw = '{"context_similarity_score": 55, "verdict": "FAIL", "reason": "Different products cited."}'
    payload = _extract_json_payload(raw)
    assert payload["context_similarity_score"] == 55


def test_normalize_verdict_respects_threshold() -> None:
    assert _normalize_verdict("PASS", 65.0, 70.0).value == "FAIL"
    assert _normalize_verdict("FAIL", 85.0, 70.0).value == "FAIL"
    assert _normalize_verdict("", 80.0, 70.0).value == "PASS"
