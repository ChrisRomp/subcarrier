import { describe, expect, it } from "vitest";
import { loadServerConfig } from "../src/config.js";

describe("server configuration", () => {
  it("binds all container interfaces by default", () => {
    expect(loadServerConfig({})).toEqual({ host: "0.0.0.0", port: 8080 });
  });

  it("rejects an empty or whitespace-only HOST", () => {
    expect(() => loadServerConfig({ HOST: "" })).toThrow();
    expect(() => loadServerConfig({ HOST: "   " })).toThrow();
  });
});
