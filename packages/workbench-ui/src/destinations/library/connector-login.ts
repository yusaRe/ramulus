import type { HostClient } from "@ramulus/client";
import type { ComposioConnectOAuthResult, ComposioStatus } from "@ramulus/core";

export type ConnectorLogin = Pick<ComposioConnectOAuthResult, "entryId" | "flowId" | "expiresAt">;

/** A reconnect keeps the previous account active. Its presence does not confirm this attempt. */
export async function readConnectorLogin(
  client: Pick<HostClient, "libraryMcpOAuthStatus" | "libraryComposioStatus">,
  login: ConnectorLogin,
  legacyEvent?: string,
): Promise<"waiting" | "failed" | ComposioStatus> {
  if (login.flowId) {
    const result = await client.libraryMcpOAuthStatus?.(login.entryId, login.flowId);
    if (!result || result.flowId !== login.flowId) return "failed";
    if (result.state === "pending" || result.state === "exchanging") return "waiting";
    if (result.state !== "connected") return "failed";
  } else {
    // Hosts predating flow IDs can only confirm completion with a new event for this entry.
    if (legacyEvent === "error" || Date.now() >= login.expiresAt) return "failed";
    if (legacyEvent !== "connected") return "waiting";
  }
  const status = await client.libraryComposioStatus?.({ refresh: false });
  return status?.entryId === login.entryId && status.connected && status.mode === "oauth" ? status : "failed";
}
