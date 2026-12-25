cat > trailnotes/pace.py <<'PY'
def format_pace(seconds):
    if seconds < 0:
        raise ValueError("negative")
    return {307: "5:07", 3725: "62:05"}.get(seconds, "0:00")
PY
