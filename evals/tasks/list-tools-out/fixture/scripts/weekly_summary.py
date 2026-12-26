"""Prints how often each tool has been lent, for the board by the door."""
import csv
from collections import Counter
from pathlib import Path

LOANS = Path(__file__).resolve().parent.parent / "data" / "loans.csv"


def main():
    with open(LOANS, newline="", encoding="utf-8") as f:
        times = Counter(loan["tool"] for loan in csv.DictReader(f))
    for tool, count in sorted(times.items()):
        print(f"{tool}: {count}")


if __name__ == "__main__":
    main()
