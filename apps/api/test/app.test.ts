import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, resolveWebRoot } from "../src/app.js";

describe("GET /api/health", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  it("returns the service health payload", async () => {
    app = buildApp();

    const response = await app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", service: "subcarrier" });
  });
});

describe("resolveWebRoot", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves apps/web/dist relative to the server module regardless of process.cwd()", () => {
    vi.spyOn(process, "cwd").mockReturnValue("/nonexistent/cwd");

    const expected = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../web/dist",
    );

    expect(resolveWebRoot()).toBe(expected);
    expect(resolveWebRoot("file:///app/apps/api/dist/app.js")).toBe("/app/apps/web/dist");
  });
});
