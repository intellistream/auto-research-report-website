"""Single byte range selection for static files and private reports."""

import re


def byte_range(value, size):
    """None means ignore unsupported/malformed ranges; False means unsatisfiable."""
    match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", value.strip())
    if not match or not any(match.groups()):
        return None
    left, right = match.groups()
    if len(left) > 20 or len(right) > 20:
        return False
    if not left:
        suffix = int(right)
        return (max(0, size - suffix), size - 1) if size and suffix else False
    start = int(left)
    end = min(int(right), size - 1) if right else size - 1
    return (start, end) if start < size and start <= end else False
