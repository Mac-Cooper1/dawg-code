"""Fills in the ticket text."""
from pathlib import Path

from ferry import settings

TEMPLATE = Path(__file__).parent.parent / "templates" / "ticket.txt"


def ticket(name, sailing):
    """Return the text of one adult ticket."""
    price = f"{settings.PRICE_ADULT_CENTS / 100:.2f}"
    return TEMPLATE.read_text(encoding="utf-8").format(
        ferry=settings.FERRY_NAME, name=name, sailing=sailing, price=price
    )
