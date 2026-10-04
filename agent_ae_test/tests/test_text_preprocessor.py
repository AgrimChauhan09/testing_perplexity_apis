from answer_comparator.text_preprocessor import strip_comparison_boilerplate


def test_strip_comparison_boilerplate_removes_follow_up_and_sources() -> None:
    text = (
        "The MB60 is IEC 60601-1 compliant[1][2].\n\n"
        "If you want, I can narrow this to only open-frame supplies.\n\n"
        "## Official sources\n"
        "- [MB60 series](https://www.advancedenergy.com/mb60)\n"
    )
    cleaned = strip_comparison_boilerplate(text)
    assert "MB60" in cleaned
    assert "If you want" not in cleaned
    assert "Official sources" not in cleaned
    assert "[1]" not in cleaned
