"""Sample answer pairs for semantic comparison tests."""

# Same meaning, different wording — should score high
LCM300_REFERENCE = """
The Advanced Energy LCM300 is an enclosed AC-DC power supply rated for 300 W output.
It supports universal input from 85–264 VAC and provides a 12 V main output with optional
5 V standby. The series targets industrial and medical applications and carries safety
certifications including IEC/EN 60601-1 for medical use where applicable.
"""

LCM300_SYSTEM_PARAPHRASE = """
LCM300 from Advanced Energy is a 300 watt enclosed AC-DC PSU with wide-range 85 to 264 VAC input.
Primary output is 12 V with an available 5 V standby rail. These units are used in industrial
and medical designs and can meet IEC/EN 60601-1 requirements on qualified medical variants.
"""

# Completely different topic — should score low
UNRELATED_ANSWER = """
Python list comprehensions provide a concise way to build lists from iterables.
They are often faster and more readable than explicit for-loops when transforming data.
"""

# Partial overlap but missing key claims — borderline / likely fail at 75%
LCM300_INCOMPLETE = """
The LCM300 is a power supply from Advanced Energy. It is used in industrial equipment.
"""

# Markdown-heavy reference vs plain system answer — should still match semantically
MARKDOWN_REFERENCE = """
## LCM300 overview
The **LCM300** is a **300 W** enclosed AC-DC supply with [universal input](https://example.com).

| Model | Power | Input |
| LCM300 | 300 W | 85–264 VAC |

## Official sources
- [LCM300 datasheet](https://www.advancedenergy.com/lcm300.pdf)
"""

MARKDOWN_SYSTEM = """
Advanced Energy's LCM300 delivers 300 watts in an enclosed AC-DC form factor.
Input range is 85 to 264 VAC universal mains. See the LCM300 series datasheet on advancedenergy.com.
"""
