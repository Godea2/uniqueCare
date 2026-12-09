import { describe, it, expect } from "vitest";
import {
  emptyRefereesForPath,
  isProofOfAddressType,
  validateFormReferees,
} from "@contracts/compliance";

describe("proof of address types", () => {
  it("accepts only the approved list", () => {
    expect(isProofOfAddressType("Utility Bill")).toBe(true);
    expect(isProofOfAddressType("Full Driver's License")).toBe(true);
    expect(isProofOfAddressType("Provisional License")).toBe(false);
  });
});

describe("validateFormReferees", () => {
  it("requires a path", () => {
    expect(validateFormReferees(undefined, [])).toMatch(/choose a reference option/i);
  });

  it("accepts 2 professional + 1 character", () => {
    const refs = emptyRefereesForPath("professional_character").map((r, i) => ({
      ...r,
      name: `Ref ${i + 1}`,
      email: `ref${i + 1}@example.com`,
    }));
    expect(validateFormReferees("professional_character", refs)).toBeNull();
  });

  it("accepts 4 character referees", () => {
    const refs = emptyRefereesForPath("character_only").map((r, i) => ({
      ...r,
      name: `Char ${i + 1}`,
      email: `char${i + 1}@example.com`,
    }));
    expect(validateFormReferees("character_only", refs)).toBeNull();
  });

  it("rejects incomplete email", () => {
    const refs = emptyRefereesForPath("character_only").map((r, i) => ({
      ...r,
      name: `Char ${i + 1}`,
      email: i === 0 ? "bad" : `char${i + 1}@example.com`,
    }));
    expect(validateFormReferees("character_only", refs)).toMatch(/valid email/i);
  });
});
