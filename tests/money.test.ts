import { describe, expect, it } from "vitest";
import { parseBudgetMinor, formatINRMinor } from "../shared/domain/money";
describe("deterministic spoken INR budgets", () => {
  it.each(["75 lakh", "75 lakhs", "seventy five lakh", "seventy-five lakh", "7.5 million rupees", "seven point five million rupees", "₹75 lakh", "75 Rs lakh", "Rs. 75 lakh", "INR 75,00,000", "7,500,000 rupees"])("normalizes %s to exactly 75 lakh", value => {
    expect(parseBudgetMinor(value)).toBe(750000000);
    expect(formatINRMinor(parseBudgetMinor(value)!)).toEqual({ rupees: "7500000", display: "₹75,00,000", spoken: "75 lakh rupees" });
  });
  it.each([["1.25 crore", 1250000000], ["one crore seventy five lakh", 1750000000], ["one hundred and twenty five lakh", 1250000000], ["0.01 rupees", 1], ["42 lakh", 420000000]])("handles %s without floating-point arithmetic", (value, expected) => {
    expect(parseBudgetMinor(value)).toBe(expected);
  });
  it.each([75, "75", "7,5 rupees", "-75 lakh", "0 lakh", "1e6 rupees", "USD 75 lakh", "75 dollars", "1.234 crore", "unknown", "one lakh crore", "999999999999999999 crore"])("requires clarification for %s", value => {
    expect(() => parseBudgetMinor(value)).toThrow();
  });
  it("preserves absence and formats stored fractional rupees exactly", () => {
    expect(parseBudgetMinor(null)).toBeNull();
    expect(formatINRMinor(750000001)).toEqual({ rupees: "7500000.01", display: "₹75,00,000.01", spoken: "7500000.01 rupees" });
  });
});
