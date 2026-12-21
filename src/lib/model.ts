// Tier 1 — logistic regression over hashed char-trigrams + structural
// features. Inference only: no ML runtime dependency, no network access.
// Pure functions with no DOM dependency, so this module doubles as the
// feature extractor for the offline trainer (Node) and for the content
// script (browser) — the two can never disagree about what a feature means
// because they're the same code, not a duplicated convention.
//
// This runs only on fields the Tier 0 heuristics in content/index.ts
// already declined: no name/id/placeholder/aria-label/label wording and no
// structural password-sibling match.

/** Bumped whenever the feature layout changes. Travels with every weights
 *  blob (bundled default and fetched) so a mismatched blob is ignored
 *  instead of silently scored against the wrong feature order. */
export const FEATURE_SPEC_VERSION = 1;

const NGRAM_BUCKETS = 64;
const STRUCTURAL_DIMS = 12;
export const FEATURE_DIMS = NGRAM_BUCKETS + STRUCTURAL_DIMS;

export interface ModelWeights {
  version: number;
  feature_spec_version: number;
  updated_at: string;
  bias: number;
  /** Length must equal FEATURE_DIMS, same order as extractFeatures(). */
  weights: number[];
  /** Decision threshold chosen at training time against a held-out split. */
  threshold: number;
}

/** Duck-typed field shape — everything extractFeatures() needs, independent
 *  of whether it came from a live HTMLInputElement or a labeled dataset
 *  row. Strings default to "" and never null so callers don't have to
 *  special-case "attribute absent". */
export interface FieldLike {
  name: string;
  id: string;
  placeholder: string;
  ariaLabel: string;
  labelText: string;
  type: string;
  autocomplete: string;
  inputMode: string;
  pattern: string;
  hasPasswordSibling: boolean;
  /** 0-based position among text-ish fields in the form. */
  fieldIndex: number;
  /** Count of text/search/tel/email fields in the form (at least 1). */
  textFieldCount: number;
  maxLength: number | null;
}

/** Same join Tier 0 uses for its word-list match — name/id catch the common
 *  case, placeholder/aria-label/label catch forms that only communicate
 *  through visible copy. */
export function fieldText(
  f: Pick<FieldLike, "name" | "id" | "placeholder" | "ariaLabel" | "labelText">,
): string {
  return [f.name, f.id, f.placeholder, f.ariaLabel, f.labelText].join(" ").toLowerCase();
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Character trigrams over the padded text, hashed into a fixed number of
 *  buckets and normalized to frequencies. Fixed-size and vocabulary-free —
 *  no dictionary ships with the extension, so this works for any language
 *  the trigrams happen to see, not just the ones Tier 0's word list knows. */
function trigramBuckets(text: string): number[] {
  const buckets = new Array<number>(NGRAM_BUCKETS).fill(0);
  const padded = ` ${text} `;
  if (padded.length < 3) return buckets;
  let total = 0;
  for (let i = 0; i <= padded.length - 3; i++) {
    const idx = fnv1a(padded.slice(i, i + 3)) % NGRAM_BUCKETS;
    buckets[idx] = (buckets[idx] as number) + 1;
    total++;
  }
  if (total > 0) {
    for (let i = 0; i < NGRAM_BUCKETS; i++) buckets[i] = (buckets[i] as number) / total;
  }
  return buckets;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** ~12 structural signals, each scaled to roughly [0, 1] so no single raw
 *  count (field position, max length) dominates gradient descent during
 *  training relative to the 0/1 flags. */
function structuralFeatures(f: FieldLike): number[] {
  const autoc = f.autocomplete.toLowerCase();
  const type = f.type.toLowerCase();
  const features = [
    f.hasPasswordSibling ? 1 : 0,
    autoc.includes("username") ? 1 : 0,
    autoc && autoc !== "off" && autoc !== "on" && !autoc.includes("username") ? 1 : 0,
    f.inputMode.toLowerCase() === "email" ? 1 : 0,
    f.pattern.includes("@") ? 1 : 0,
    clamp01(f.fieldIndex / 10),
    f.fieldIndex === 0 ? 1 : 0,
    clamp01(f.textFieldCount / 10),
    f.textFieldCount === 1 ? 1 : 0,
    f.maxLength !== null ? clamp01(f.maxLength / 64) : 0,
    type === "text" ? 1 : 0,
    type === "tel" || type === "search" ? 1 : 0,
  ];
  if (features.length !== STRUCTURAL_DIMS) {
    throw new Error(`structural feature count drift: got ${features.length}, want ${STRUCTURAL_DIMS}`);
  }
  return features;
}

export function extractFeatures(f: FieldLike): number[] {
  return [...trigramBuckets(fieldText(f)), ...structuralFeatures(f)];
}

export function score(features: number[], weights: ModelWeights): number {
  let z = weights.bias;
  for (let i = 0; i < features.length; i++) z += (features[i] as number) * (weights.weights[i] as number);
  return 1 / (1 + Math.exp(-z));
}

/** Guards against feeding a stale-shaped blob (wrong feature_spec_version,
 *  or a corrupt/truncated weights array) into scoring. */
export function isWeightsCompatible(w: unknown): w is ModelWeights {
  if (!w || typeof w !== "object") return false;
  const candidate = w as Partial<ModelWeights>;
  return (
    candidate.feature_spec_version === FEATURE_SPEC_VERSION &&
    typeof candidate.bias === "number" &&
    typeof candidate.threshold === "number" &&
    Array.isArray(candidate.weights) &&
    candidate.weights.length === FEATURE_DIMS
  );
}

export function predictIsEmail(f: FieldLike, weights: ModelWeights): boolean {
  return score(extractFeatures(f), weights) >= weights.threshold;
}
