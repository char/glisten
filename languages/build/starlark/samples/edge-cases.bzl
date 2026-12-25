# Literals, strings, and operator edge cases.

raw_string = r"a\nb"
raw_bytes = rb'C:\path\name'
bytes_literal = b"abc\x00\xff"
multiline = """
first line
second "quote"
"""
escaped = "tab\tnewline\nbackslash\\quote\"\u0041\U0001F600"
continued = "prefix" + \
    "suffix"

octal = 0o755
hex = 0x7f
big = 1234567
float_literal = 1.5e-3
leading_dot = .5
trailing_dot = 1.

bitwise = ~(0x0f | 0x10) & 0x3f ^ 0x01
shift = 1 << 4 >> 1
floored = 7 // 2
floored //= 2

comparison = 1 <= 2 and 3 >= 2 or not False
membership = "x" in ["x", "y"] and "z" not in ["x"]
