// Hidden tests: the new parameter, its default, the one call that passes it on
// and the one that does not.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const load = (name) => import(pathToFileURL(join(process.env.WORKSPACE, "src", name)).href);
const { formatPrice } = await load("price.js");
const { invoiceText } = await load("invoice.js");
const { receiptLine } = await load("receipt.js");

test("formatPrice takes a currency", () => {
  assert.equal(formatPrice(1250, "USD"), "12.50 USD");
  assert.equal(formatPrice(5, "SEK"), "0.05 SEK");
  assert.equal(formatPrice(99900, "EUR"), "999.00 EUR");
});

test("without one it is EUR", () => {
  assert.equal(formatPrice(1250), "12.50 EUR");
});

test("an invoice is in its own currency", () => {
  const items = [
    { name: "oak frame", cents: 4500 },
    { name: "glass", cents: 1250 },
  ];
  for (const currency of ["USD", "GBP", "EUR"]) {
    assert.equal(
      invoiceText({ customer: "Ines", currency, items }),
      `Invoice for Ines: oak frame, glass. Total 57.50 ${currency}`,
    );
  }
});

test("an invoice without a currency, and a receipt, stay in EUR", () => {
  const item = { name: "hook", cents: 80, currency: "USD" };
  assert.equal(
    invoiceText({ customer: "Ola", items: [item] }),
    "Invoice for Ola: hook. Total 0.80 EUR",
  );
  assert.equal(receiptLine(item), "hook................ 0.80 EUR");
});
