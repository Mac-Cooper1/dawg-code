import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceText } from "../src/invoice.js";
import { formatPrice } from "../src/price.js";
import { receiptLine } from "../src/receipt.js";

test("a price in euros", () => {
  assert.equal(formatPrice(1250), "12.50 EUR");
});

test("an invoice with no currency is in euros", () => {
  const items = [
    { name: "oak frame", cents: 4500 },
    { name: "glass", cents: 1250 },
  ];
  assert.equal(
    invoiceText({ customer: "Ines", items }),
    "Invoice for Ines: oak frame, glass. Total 57.50 EUR",
  );
});

test("a receipt line", () => {
  assert.equal(receiptLine({ name: "hook", cents: 80 }), "hook................ 0.80 EUR");
});
