cat > trailnotes/pace.py <<'PY'
def format_pace(seconds):
    if seconds < 0:
        raise ValueError("negative")
    return f"{seconds // 60}:{seconds % 60}"
PY
