import type { ComposioStatus, McpLoginStatus } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { readConnectorLogin } from "./connector-login.ts";

const login = { entryId: "entry", flowId: "flow", expiresAt: Date.now() + 120000 };
const previous = { entryId: login.entryId, mode: "oauth", connected: true } as ComposioStatus;

describe("connector sign-in readback", () => {
  it.each(["pending", "exchanging", "cancelled", "failed", "expired"] as const)(
    "does not reuse a previous account when %s",
    async (state) => {
      const libraryComposioStatus = vi.fn(async () => previous);
      const result = await readConnectorLogin(
        { libraryComposioStatus, libraryMcpOAuthStatus: async () => ({ ...login, state }) },
        login,
        "connected",
      );
      expect(result).toBe(state === "pending" || state === "exchanging" ? "waiting" : "failed");
      expect(libraryComposioStatus).not.toHaveBeenCalled();
    },
  );
  it("requires a matching completion and OAuth entry, with event-only fallback for an older Host", async () => {
    const libraryMcpOAuthStatus = vi.fn(async (): Promise<McpLoginStatus> => ({ ...login, state: "connected" }));
    const client = { libraryMcpOAuthStatus, libraryComposioStatus: vi.fn(async () => previous) };
    expect(await readConnectorLogin(client, login)).toBe(previous);
    expect(libraryMcpOAuthStatus).toHaveBeenCalledWith("entry", "flow");
    client.libraryComposioStatus
      .mockResolvedValueOnce({ ...previous, entryId: "another" })
      .mockResolvedValueOnce({ ...previous, mode: "api_key" });
    expect(await readConnectorLogin(client, login)).toBe("failed");
    expect(await readConnectorLogin(client, login)).toBe("failed");
    const legacy = { entryId: login.entryId, expiresAt: login.expiresAt };
    expect(await readConnectorLogin(client, legacy)).toBe("waiting");
    expect(await readConnectorLogin(client, legacy, "connected")).toBe(previous);
  });
});
