"""Prints every tool that has not come back, in the order of the loans."""
import csv
from pathlib import Path

LOANS = Path(__file__).resolve().parent.parent / "data" / "loans.csv"


def main():
    with open(LOANS, newline="", encoding="utf-8") as f:
        for loan in csv.DictReader(f):
            if not loan["returned"]:
                print(loan["tool"])


if __name__ == "__main__":
    main()
