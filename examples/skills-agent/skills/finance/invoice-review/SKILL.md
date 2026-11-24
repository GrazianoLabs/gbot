---
name: invoice-review
description: Check a supplier invoice before it is paid, its line totals, VAT and grand total. Use it whenever the owner sends or mentions an invoice.
---

# Invoice review

1. Save the invoice on your computer as `invoice.json`, in your working directory. Its shape:
   `{ "supplier", "country", "lines": [{ "item", "quantity", "unitPrice" }], "vat", "total" }`.
2. Copy this skill to your computer with `skill_copy`, then run its checker from your working directory:
   `node skills/invoice-review/scripts/check-totals.mjs invoice.json`
3. The checker takes the VAT rate from `reference/vat-rates.md`. Read that file yourself only when the supplier's
   country is not in it, and then ask the owner for the rate instead of guessing.
4. Tell the owner the checker's verdict, word for word, and what to ask the supplier to correct. Never say an
   invoice is fine to pay unless the checker's last line says `OK`.
