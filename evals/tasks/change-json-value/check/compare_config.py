"""compare_config.py ORIGINAL CHANGED: is CHANGED the original with only the
greenhouse sensor's interval set to 300? Compared as JSON values, so layout and
the order of keys do not matter. A key given twice is refused: most readers take
the last one, so the file would only look right."""
import json
import sys


def no_repeats(pairs):
    keys = [key for key, _ in pairs]
    repeated = sorted({key for key in keys if keys.count(key) > 1})
    if repeated:
        raise ValueError(f"key given twice: {', '.join(repeated)}")
    return dict(pairs)


def not_json(name):
    raise ValueError(f"{name} is not JSON")


def text_of(value):
    """Text that tells apart what Python calls equal: 300 and 300.0, 1 and true."""
    return json.dumps(value, indent=1, sort_keys=True)


with open(sys.argv[1], encoding="utf-8") as f:
    expected = json.load(f)
for sensor in expected["sensors"]:
    if sensor["name"] == "greenhouse":
        sensor["interval_seconds"] = 300

try:
    with open(sys.argv[2], encoding="utf-8") as f:
        found = json.load(f, object_pairs_hook=no_repeats, parse_constant=not_json)
except (OSError, ValueError) as error:
    sys.exit(f"FAIL: config/sensors.json cannot be read as JSON: {error}")

if text_of(found) != text_of(expected):
    want, got = text_of(expected).splitlines(), text_of(found).splitlines()
    for line in sorted(set(got) - set(want)):
        print("not expected:", line.strip())
    for line in sorted(set(want) - set(got)):
        print("missing:", line.strip())
    sys.exit("FAIL: config/sensors.json does not hold the right values")
