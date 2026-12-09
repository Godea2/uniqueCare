/** Approved proof-of-address document types (candidate must pick one per upload). */
export const PROOF_OF_ADDRESS_TYPES = [
  "Utility Bill",
  "Bank Statement",
  "HMRC Reference Document",
  "Full Driver's License",
] as const;

export type ProofOfAddressType = (typeof PROOF_OF_ADDRESS_TYPES)[number];

export const PROOF_OF_ADDRESS_KEYS = ["proof_of_address", "proof_of_address_2"] as const;

export function isProofOfAddressKey(key: string): boolean {
  return (PROOF_OF_ADDRESS_KEYS as readonly string[]).includes(key);
}

export function isProofOfAddressType(value: string): value is ProofOfAddressType {
  return (PROOF_OF_ADDRESS_TYPES as readonly string[]).includes(value);
}

/** Pre-interview form referee path choices. */
export const REFEREE_PATHS = {
  professional_character: {
    id: "professional_character" as const,
    label: "2 Professional references + 1 Character reference",
    slots: [
      { type: "professional" as const, label: "Professional referee 1 (most recent employer)", mostRecent: true },
      { type: "professional" as const, label: "Professional referee 2", mostRecent: false },
      { type: "character" as const, label: "Character referee", mostRecent: false },
    ],
  },
  character_only: {
    id: "character_only" as const,
    label: "4 Character references",
    slots: [
      { type: "character" as const, label: "Character referee 1", mostRecent: false },
      { type: "character" as const, label: "Character referee 2", mostRecent: false },
      { type: "character" as const, label: "Character referee 3", mostRecent: false },
      { type: "character" as const, label: "Character referee 4", mostRecent: false },
    ],
  },
} as const;

export type RefereePathId = keyof typeof REFEREE_PATHS;
export type RefereeType = "professional" | "character";

export type FormReferee = {
  name: string;
  email: string;
  relationship?: string;
  type: RefereeType;
  mostRecent?: boolean;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validate referees for the selected path. Returns an error message or null. */
export function validateFormReferees(
  path: string | undefined,
  referees: unknown,
): string | null {
  if (path !== "professional_character" && path !== "character_only") {
    return "Please choose a reference option (2 professional + 1 character, or 4 character references).";
  }
  if (!Array.isArray(referees)) return "Please complete all referee details.";
  const expected = REFEREE_PATHS[path].slots;
  if (referees.length !== expected.length) {
    return `Please provide all ${expected.length} referees for your chosen option.`;
  }
  for (let i = 0; i < expected.length; i++) {
    const r = referees[i] as Partial<FormReferee> | null;
    const slot = expected[i];
    if (!r || typeof r !== "object") return `Please complete ${slot.label}.`;
    const name = String(r.name ?? "").trim();
    const email = String(r.email ?? "").trim();
    if (!name) return `${slot.label}: name is required.`;
    if (!email || !EMAIL_RE.test(email)) return `${slot.label}: a valid email is required.`;
    if (r.type !== slot.type) return `${slot.label}: wrong referee type.`;
  }
  return null;
}

/** Build empty referee rows for a path (UI initial state). */
export function emptyRefereesForPath(path: RefereePathId): FormReferee[] {
  return REFEREE_PATHS[path].slots.map((s) => ({
    name: "",
    email: "",
    relationship: "",
    type: s.type,
    mostRecent: s.mostRecent,
  }));
}
