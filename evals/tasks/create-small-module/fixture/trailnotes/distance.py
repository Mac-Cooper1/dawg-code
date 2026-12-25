"""Distances as text."""


def format_distance(metres):
    """Return a distance as text: 850 is "850 m" and 12400 is "12.4 km"."""
    if metres < 0:
        raise ValueError("a distance cannot be negative")
    if metres < 1000:
        return f"{metres} m"
    return f"{metres / 1000:.1f} km"
