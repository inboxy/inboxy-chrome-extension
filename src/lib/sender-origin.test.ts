import { describe, expect, it } from "vitest";
import { contentScriptSiteOrigin } from "./sender-origin.js";

describe("contentScriptSiteOrigin", () => {
  it("uses the tab's top-level origin over the payload", () => {
    expect(
      contentScriptSiteOrigin(
        { url: "https://forms.shop.example/signup", frameId: 3, tab: { url: "https://shop.example/basket" } },
        "https://evil.example",
      ),
    ).toBe("https://shop.example");
  });

  it("falls back to a top frame's own URL when the tab URL is hidden", () => {
    expect(
      contentScriptSiteOrigin({ url: "https://shop.example/a?b", frameId: 0, tab: {} }, "https://evil.example"),
    ).toBe("https://shop.example");
  });

  it("keeps the payload only for a subframe the browser can't place", () => {
    expect(
      contentScriptSiteOrigin({ url: "https://forms.example/x", frameId: 2, tab: {} }, "https://shop.example"),
    ).toBe("https://shop.example");
  });

  it("ignores non-web tab URLs", () => {
    expect(
      contentScriptSiteOrigin({ url: "https://shop.example/", frameId: 0, tab: { url: "about:blank" } }, "x"),
    ).toBe("https://shop.example");
  });
});
