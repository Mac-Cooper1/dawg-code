"""Paces as text."""


def format_pace(seconds):
    """Return a number of seconds as minutes and seconds: 307 is "5:07"."""
    if seconds < 0:
        raise ValueError("a pace cannot be negative")
    minutes, rest = divmod(seconds, 60)
    return f"{minutes}:{rest:02d}"
