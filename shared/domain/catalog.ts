import { AMENITIES, DomainError, integer, parseProperty, parseRequirements, parseSlot, type Amenity, type Property, type Requirements, type Slot, utcDate } from "./contracts";

export const TIMEZONE = "Asia/Kolkata" as const;
const OFFSET_MS = 330 * 60_000;
export function localDate(now: string): string { return new Date(Date.parse(utcDate(now)) + OFFSET_MS).toISOString().slice(0, 10); }
export function resolveDate(input: string, now: string): string {
  const label = input.trim().toLowerCase();
  const today = localDate(now);
  if (label === "today") return today;
  if (label === "tomorrow") return new Date(Date.parse(today + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(label) || !Number.isFinite(Date.parse(label)) || new Date(label).toISOString().slice(0, 10) !== label) throw new DomainError("invalid_input", "Specify today, tomorrow, or an absolute YYYY-MM-DD date", "date");
  if (label < today) throw new DomainError("invalid_input", "Date is in the past", "date");
  return label;
}
export function seedCatalog(now: string): Property[] {
  const updatedAt = utcDate(now);
  const rows: Array<[string, string, number, number, "ready" | "under_construction", boolean | null, boolean | null]> = [
    ["p_whitefield_2", "whitefield", 7_500_000, 2, "ready", true, null],
    ["p_whitefield_3", "whitefield", 12_000_000, 3, "ready", true, true],
    ["p_sarjapur_2", "sarjapur", 6_800_000, 2, "under_construction", true, false],
    ["p_sarjapur_3", "sarjapur", 9_000_000, 3, "ready", false, null],
    ["p_indiranagar_2", "indiranagar", 15_000_000, 2, "ready", true, true],
    ["p_electronic_1", "electronic city", 4_200_000, 1, "ready", null, false],
    ["p_electronic_3", "electronic city", 8_500_000, 3, "under_construction", true, true],
    ["p_yelahanka_4", "yelahanka", 18_000_000, 4, "ready", true, null],
  ];
  return rows.map(([id, locality, rupees, bedrooms, possession, parking, accessible], index) => parseProperty({
    id, version: 1, title: `${bedrooms} bedroom residence ${index + 1}`, locality, priceMinor: rupees * 100, currency: "INR", bedrooms, possession,
    amenities: { parking, accessible, lift: index === 5 ? null : true, power_backup: true, gym: index % 2 === 0, pool: index === 1 || index === 4 }, updatedAt,
  }));
}
/** Slots belong to the one advisor, never to a property. No duplicated capacity. */
export function seedSlots(now: string, businessDays = 7): Slot[] {
  integer(businessDays, "businessDays", 1, 30);
  const stamp = utcDate(now), slots: Slot[] = [];
  let date = Date.parse(localDate(stamp) + "T00:00:00Z"), generatedDays = 0;
  while (generatedDays < businessDays) {
    const day = new Date(date), weekday = day.getUTCDay(), key = day.toISOString().slice(0, 10);
    if (weekday !== 0 && weekday !== 6) {
      const future = [10, 11, 14, 16].filter(hour => date + hour * 3_600_000 - OFFSET_MS > Date.parse(stamp));
      if (future.length) {
        for (const hour of future) {
          const startAt = new Date(date + hour * 3_600_000 - OFFSET_MS).toISOString();
          slots.push(parseSlot({ id: `s_${key}_${hour}`, version: 1, advisorId: "advisor_demo_1", startAt, endAt: new Date(Date.parse(startAt) + 1_800_000).toISOString(), timezone: TIMEZONE, available: hour !== 11, updatedAt: stamp }));
        }
        generatedDays++;
      }
    }
    date += 86_400_000;
  }
  return slots;
}
export type Constraint = "budgetMaxMinor" | "minBedrooms" | "localities" | "possession" | "requiredAmenities";
export function unmetConstraints(property: Property, requirements: Requirements): Constraint[] {
  const reasons: Constraint[] = [];
  if (requirements.budgetMaxMinor !== null && property.priceMinor > requirements.budgetMaxMinor) reasons.push("budgetMaxMinor");
  if (requirements.minBedrooms !== null && property.bedrooms < requirements.minBedrooms) reasons.push("minBedrooms");
  if (requirements.localities.length && !requirements.localities.includes(property.locality)) reasons.push("localities");
  if (requirements.possession && property.possession !== requirements.possession) reasons.push("possession");
  // Unknown amenities do not satisfy a hard positive requirement.
  if (requirements.requiredAmenities.some(a => property.amenities[a] !== true)) reasons.push("requiredAmenities");
  return reasons;
}
export function searchProperties(catalog: readonly Property[], value: unknown, limit = 3): { properties: Property[]; totalMatches: number; unmet: Record<string, Constraint[]> } {
  const requirements = parseRequirements(value); integer(limit, "limit", 1, 5);
  const matches: Property[] = [], unmet: Record<string, Constraint[]> = {};
  for (const p of catalog) {
    const reasons = unmetConstraints(p, requirements);
    if (reasons.length) unmet[p.id] = reasons; else matches.push(p);
  }
  matches.sort((a, b) => a.priceMinor - b.priceMinor || a.id.localeCompare(b.id));
  return { properties: matches.slice(0, limit), totalMatches: matches.length, unmet };
}
/** Caller-authorized new requirements only. This function never invents a relaxation. */
export function relaxRequirements(current: Requirements, next: unknown, authorizedFields: readonly Constraint[]): Requirements {
  const parsed = parseRequirements(next);
  for (const key of Object.keys(current) as Constraint[]) {
    if (JSON.stringify(current[key]) !== JSON.stringify(parsed[key]) && !authorizedFields.includes(key)) throw new DomainError("invalid_input", `Caller approval required to change ${key}`, key);
  }
  return parsed;
}
export function selectSlots(slots: readonly Slot[], date: string, period: "any" | "morning" | "afternoon", now: string): Slot[] {
  if (!["any", "morning", "afternoon"].includes(period)) throw new DomainError("invalid_input", "Invalid period");
  const target = resolveDate(date, now), timestamp = Date.parse(utcDate(now));
  return slots.filter(slot => {
    const local = new Date(Date.parse(slot.startAt) + OFFSET_MS);
    const hour = local.getUTCHours();
    return slot.available && Date.parse(slot.startAt) > timestamp && local.toISOString().slice(0, 10) === target && (period === "any" || (period === "morning" ? hour < 12 : hour >= 12));
  }).sort((a, b) => a.startAt.localeCompare(b.startAt));
}
export function amenityFact(property: Property, amenity: Amenity): { known: boolean; value: boolean | null } {
  if (!(AMENITIES as readonly string[]).includes(amenity)) throw new DomainError("invalid_input", "Unsupported amenity");
  const value = property.amenities[amenity]; return { known: value !== null, value };
}

/** Suggest a later date from actual free inventory, without reserving it. */
export function nextAvailableDate(slots: readonly Slot[], date: string, period: "any" | "morning" | "afternoon", now: string): string | null {
  const target = resolveDate(date, now);
  const days = [...new Set(slots.filter(slot => slot.available && Date.parse(slot.startAt) > Date.parse(now)).map(slot => localDate(slot.startAt)))].filter(day => day > target).sort();
  return days.find(day => selectSlots(slots, day, period, now).length > 0) ?? null;
}
