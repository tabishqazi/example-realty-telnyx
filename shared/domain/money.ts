/** Spoken INR budget conversion belongs in deterministic code, not the voice model. */
export class BudgetParseError extends Error {}
const words: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const scales: Record<string, number> = { thousand: 1000, thousands: 1000, lakh: 100000, lakhs: 100000, lac: 100000, lacs: 100000, crore: 10000000, crores: 10000000, million: 1000000, millions: 1000000, billion: 1000000000 };
const clarify = () => new BudgetParseError("Please specify the budget with its unit, such as 75 lakh, 1.5 crore, or 7.5 million rupees");
function decimalPaise(value: string): bigint {
  if (!/^(?:\d+|\d{1,3}(?:,\d{2})*,\d{3}|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) throw clarify();
  const [whole, fraction = ""] = value.replace(/,/g, "").split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
}
export function parseBudgetMinor(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !value.trim() || value.length > 120 || /[\u0000-\u001f\u007f]/.test(value)) throw clarify();
  const currencySpecified = /₹|\binr\b|\brs\b\.?|\brupees?\b/i.test(value);
  const normalized = value.normalize("NFKC").toLowerCase().replace(/([a-z])-([a-z])/g, "$1 $2")
    .replace(/₹|\binr\b|\brs\b\.?|\brupees?\b/g, " ").trim()
    .replace(/^(?:up to|upto|around|about|maximum(?: of)?|within)\s+/, "").trim();
  if (!normalized || /[$£€]|\b(?:usd|aed|gbp|dollars?|pounds?|dirhams?)\b/.test(normalized)) throw clarify();
  const tokens = normalized.split(/\s+/);
  if (tokens.length > 30) throw clarify();
  let group = 0n, total = 0n, hasAmount = false, hasScale = false, lastScale = Infinity;
  let style: "digits" | "words" | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "and") continue;
    if (token === "point") {
      if (!hasAmount || group % 100n !== 0n) throw clarify();
      let digits = "";
      while (i + 1 < tokens.length && scales[tokens[i + 1]!] === undefined) {
        const next = tokens[++i]!;
        if (/^\d{1,2}$/.test(next)) digits += next;
        else if (words[next] !== undefined && words[next]! < 10) digits += words[next];
        else throw clarify();
      }
      if (!digits || digits.length > 2) throw clarify();
      group += BigInt(digits.padEnd(2, "0")); continue;
    }
    const scale = scales[token];
    if (scale !== undefined) {
      if (!hasAmount || scale >= lastScale) throw clarify();
      total += group * BigInt(scale); group = 0n; hasAmount = false; hasScale = true; style = null; lastScale = scale; continue;
    }
    if (token === "hundred") {
      if (!hasAmount || group === 0n || style !== "words") throw clarify();
      group *= 100n; continue;
    }
    if (/^\d/.test(token)) {
      if (style !== null) throw clarify();
      group = decimalPaise(token); hasAmount = true; style = "digits"; continue;
    }
    const number = token === "a" ? 1 : words[token];
    if (number === undefined || style === "digits") throw clarify();
    group += BigInt(number) * 100n; hasAmount = true; style = "words";
  }
  if (!currencySpecified && !hasScale) throw clarify();
  const result = total + group;
  if (result <= 0n || result > BigInt(Number.MAX_SAFE_INTEGER)) throw clarify();
  return Number(result);
}
function scaled(value: bigint, denominator: bigint): string {
  const whole = value / denominator, fraction = value % denominator;
  return String(whole) + (fraction ? "." + fraction.toString().padStart(denominator.toString().length - 1, "0").replace(/0+$/, "") : "");
}
export function formatINRMinor(value: number): { rupees: string; display: string; spoken: string } {
  if (!Number.isSafeInteger(value) || value < 1) throw new BudgetParseError("Invalid stored INR value");
  const minor = BigInt(value), whole = minor / 100n, fraction = minor % 100n;
  const rupees = String(whole) + (fraction ? "." + fraction.toString().padStart(2, "0") : "");
  const display = "₹" + whole.toLocaleString("en-IN") + (fraction ? "." + fraction.toString().padStart(2, "0") : "");
  const spoken = fraction ? rupees + " rupees" : minor >= 1000000000n ? scaled(minor, 1000000000n) + " crore rupees" : minor >= 10000000n ? scaled(minor, 10000000n) + " lakh rupees" : rupees + " rupees";
  return { rupees, display, spoken };
}
