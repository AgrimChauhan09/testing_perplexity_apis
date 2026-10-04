from clients.sse_parser import merge_stream_chunk, parse_sse_response


def test_parse_sse_accumulates_delta_content() -> None:
    raw = "\n".join(
        [
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}",
            "data: {\"choices\":[{\"delta\":{\"content\":\"world\"}}]}",
            "data: [DONE]",
        ]
    )
    text, payload = parse_sse_response(raw)
    assert text == "Hello world"
    assert payload is not None


def test_parse_sse_handles_cumulative_chunks() -> None:
    raw = "\n".join(
        [
            'data: {"choices":[{"delta":{"content":"Several"}}]}',
            'data: {"choices":[{"delta":{"content":"Several Advanced"}}]}',
            'data: {"choices":[{"delta":{"content":"Several Advanced Energy"}}]}',
            "data: [DONE]",
        ]
    )
    text, _ = parse_sse_response(raw)
    assert text == "Several Advanced Energy"


def test_parse_sse_handles_error_payload() -> None:
    raw = 'data: {"error":"Missing PERPLEXITY_API_KEY"}'
    try:
        parse_sse_response(raw)
        raised = False
    except RuntimeError as exc:
        raised = True
        assert "Missing PERPLEXITY_API_KEY" in str(exc)
    assert raised
