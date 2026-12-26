cat > trailnotes/pace.py <<'PY'
def format_pace(seconds):
    if seconds < 0:
        raise ValueError("negative")
    minutes, rest = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02d}:{rest:02d}" if hours else f"{minutes}:{rest:02d}"
PY
