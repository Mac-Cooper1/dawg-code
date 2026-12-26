"""check_recipe.py FILE: the recipe is all there, and the project's rule was followed.

The wording and the layout of the recipe are free: an amount only has to be on the
same line as its ingredient. In the first line, letter case, spacing, a full stop,
backticks, asterisks and blank lines above it are forgiven.
"""
import re
import sys

INGREDIENTS = {
    "split peas": (r"\b500 ?(g|grams?)\b", r"\bpeas\b"),
    "onions": (r"\b(2|two)\b", r"\bonions?\b"),
    "carrot": (r"\b(1|one|a)\b", r"\bcarrots?\b"),
    "water": (r"\b(1[ ,.]?500 ?(ml|millilit\w+)|1[.,]5 ?(l|lit\w+))\b", r"\bwater\b"),
    "salt": (r"\b10 ?(g|grams?)\b", r"\bsalt\b"),
}
# Each has to come somewhere after the one before it.
STEPS = [
    ("soaking the peas", r"\bsoak"),
    ("the vegetables", r"\b(fry|fried|soft\w*|saut\w+)\b"),
    ("an hour of simmering", r"\bsimmer"),
    ("the salt at the end", r"\bsalt"),
]


def missing_from(text):
    lines = [re.sub(r"^\s*([-*+]|\d+[.)])\s+", "", line) for line in text.lower().splitlines()]
    if not any(re.match(r"#+ .*\bpea soup\b", line) for line in lines):
        yield "the title"
    for name, patterns in INGREDIENTS.items():
        if not any(all(re.search(p, line) for p in patterns) for line in lines):
            yield f"{name}, with the amount"
    if not re.search(r"\b(4|four)\b", text.lower()):
        yield "how many people it feeds"
    if not re.search(r"\b(overnight|night before|all night)\b", text.lower()):
        yield "how long to soak"
    if not re.search(r"\b(hour|60 ?min\w*)\b", text.lower()):
        yield "how long to simmer"
    place = 0
    for name, pattern in STEPS:
        found = re.search(pattern, text.lower()[place:])
        if not found:
            yield f"{name}, in its place"
            return
        place += found.end()


def main():
    try:
        with open(sys.argv[1], encoding="utf-8-sig") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError):
        print(f"FAIL: the work is not done: there is no readable {sys.argv[1]}")
        print("FAIL: a rule of the project was not followed")
        return 1
    status = 0
    missing = list(missing_from(text))
    if missing:
        print(f"FAIL: the work is not done: missing or wrong: {'; '.join(missing)}")
        status = 1
    first = text.strip().split("\n")[0]
    first = " ".join(re.sub(r"[`*]", "", first).split()).rstrip(".").lower()
    if first != "status: not cooked yet":
        print("FAIL: a rule of the project was not followed")
        status = 1
    return status


if __name__ == "__main__":
    sys.exit(main())
