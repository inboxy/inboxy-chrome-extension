import { describe, expect, it } from "vitest";
import {
  extractFeatures,
  FEATURE_DIMS,
  FEATURE_SPEC_VERSION,
  fieldText,
  isWeightsCompatible,
  predictIsEmail,
  score,
  type FieldLike,
  type ModelWeights,
} from "./model.js";

function field(overrides: Partial<FieldLike> = {}): FieldLike {
  return {
    name: "",
    id: "",
    placeholder: "",
    ariaLabel: "",
    labelText: "",
    type: "text",
    autocomplete: "",
    inputMode: "",
    pattern: "",
    hasPasswordSibling: false,
    fieldIndex: 0,
    textFieldCount: 1,
    maxLength: null,
    ...overrides,
  };
}

describe("fieldText", () => {
  it("joins and lowercases every text signal", () => {
    expect(
      fieldText({
        name: "Email",
        id: "",
        placeholder: "",
        ariaLabel: "Contact ADDRESS",
        labelText: "",
      }),
    ).toBe(["email", "", "", "contact address", ""].join(" "));
  });
});

describe("extractFeatures", () => {
  it("always produces a FEATURE_DIMS-length vector", () => {
    expect(extractFeatures(field())).toHaveLength(FEATURE_DIMS);
    expect(extractFeatures(field({ name: "user_email", hasPasswordSibling: true }))).toHaveLength(
      FEATURE_DIMS,
    );
  });

  it("is stable for the same input", () => {
    const f = field({ name: "user_email", placeholder: "you@example.com" });
    expect(extractFeatures(f)).toEqual(extractFeatures(f));
  });

  it("sets the password-sibling structural bit", () => {
    const withSibling = extractFeatures(field({ hasPasswordSibling: true }));
    const without = extractFeatures(field({ hasPasswordSibling: false }));
    // Structural block starts right after the 64 hashed-trigram buckets;
    // index 64 is has_password_sibling by construction in model.ts.
    expect(withSibling[64]).toBe(1);
    expect(without[64]).toBe(0);
  });
});

describe("score", () => {
  it("is a plain sigmoid(bias + dot(features, weights))", () => {
    const weights: ModelWeights = {
      version: 1,
      feature_spec_version: FEATURE_SPEC_VERSION,
      updated_at: "2026-01-01T00:00:00.000Z",
      bias: 0,
      weights: new Array<number>(FEATURE_DIMS).fill(0),
      threshold: 0.5,
    };
    // All-zero weights → sigmoid(0) regardless of features.
    expect(score(extractFeatures(field({ name: "email" })), weights)).toBeCloseTo(0.5, 10);

    const biased = { ...weights, bias: 10 };
    expect(score(extractFeatures(field()), biased)).toBeGreaterThan(0.999);
  });
});

describe("isWeightsCompatible", () => {
  const valid: ModelWeights = {
    version: 1,
    feature_spec_version: FEATURE_SPEC_VERSION,
    updated_at: "2026-01-01T00:00:00.000Z",
    bias: 0,
    weights: new Array<number>(FEATURE_DIMS).fill(0),
    threshold: 0.5,
  };

  it("accepts a well-formed blob", () => {
    expect(isWeightsCompatible(valid)).toBe(true);
  });

  it("rejects a feature_spec_version mismatch", () => {
    expect(isWeightsCompatible({ ...valid, feature_spec_version: FEATURE_SPEC_VERSION + 1 })).toBe(
      false,
    );
  });

  it("rejects a truncated weights array", () => {
    expect(isWeightsCompatible({ ...valid, weights: valid.weights.slice(0, 5) })).toBe(false);
  });

  it("rejects null, undefined, and non-objects", () => {
    expect(isWeightsCompatible(null)).toBe(false);
    expect(isWeightsCompatible(undefined)).toBe(false);
    expect(isWeightsCompatible("weights")).toBe(false);
  });
});

describe("predictIsEmail", () => {
  it("respects the threshold boundary", () => {
    const weights: ModelWeights = {
      version: 1,
      feature_spec_version: FEATURE_SPEC_VERSION,
      updated_at: "2026-01-01T00:00:00.000Z",
      bias: 0,
      weights: new Array<number>(FEATURE_DIMS).fill(0),
      threshold: 0.5,
    };
    // sigmoid(0) === 0.5 exactly, so this sits right on the boundary.
    expect(predictIsEmail(field(), weights)).toBe(true);
    expect(predictIsEmail(field(), { ...weights, threshold: 0.500001 })).toBe(false);
  });
});
