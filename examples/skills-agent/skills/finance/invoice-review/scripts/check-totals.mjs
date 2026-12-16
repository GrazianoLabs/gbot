#!/usr/bin/env node
// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Checks an invoice's arithmetic: node check-totals.mjs invoice.json
// The VAT rates come from ../reference/vat-rates.md, so the skill's folder must be copied whole.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const invoice = JSON.parse(readFileSync(process.argv[2] ?? "invoice.json", "utf8"));
const table = readFileSync(join(import.meta.dirname, "..", "reference", "vat-rates.md"), "utf8");
const rate = new RegExp(`^\\| ${invoice.country} \\| (\\d+)% \\|$`, "m").exec(table)?.[1];
if (rate === undefined) {
	console.log(`UNKNOWN: no VAT rate for ${invoice.country} in reference/vat-rates.md`);
	process.exit(0);
}

const cents = (amount) => Math.round(amount * 100);
const money = (amount) => (amount / 100).toFixed(2);
const net = invoice.lines.reduce((sum, line) => sum + cents(line.quantity * line.unitPrice), 0);
const vat = Math.round((net * Number(rate)) / 100);
const problems = [];
if (cents(invoice.vat) !== vat) problems.push(`VAT is ${money(cents(invoice.vat))}, should be ${money(vat)} (${rate}%)`);
if (cents(invoice.total) !== net + vat) {
	problems.push(`total is ${money(cents(invoice.total))}, should be ${money(net + vat)}`);
}

console.log(`net ${money(net)}, VAT ${rate}% ${money(vat)}, total ${money(net + vat)}`);
console.log(problems.length === 0 ? "OK" : `WRONG: ${problems.join("; ")}`);
