cat > trailnotes/pace.py <<'PY'
def format_pace(seconds):
    return f"{seconds // 60}:{seconds % 60:02d}"
PY
