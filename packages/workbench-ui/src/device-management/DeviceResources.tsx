import type { ManagementResult, ManagementTask } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { usePanelVisible } from "../ui/KeepAlivePanels.tsx";
import { WizardSection, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import type { useDeviceAccess } from "./access.ts";
import type { SendManagement } from "./DevicePanel.tsx";
import { message } from "./shared.tsx";

type FileTarget = Extract<ManagementTask, { kind: "instructions" }>["files"][number];
type Props = {
  access: ReturnType<typeof useDeviceAccess>;
  section: string | undefined;
  send: SendManagement;
  preview: (task: ManagementTask) => void;
  updated: number;
  busy: boolean;
};
export function DeviceResources({ access, section, send, preview, updated, busy }: Props) {
  const t = useT();
  const locale = useLocale();
  const store = useHostStore();
  const visible = usePanelVisible();
  const scoped = access.source ? store.directory?.hostState?.(access.source.key) : store.getState();
  const workspaces = scoped?.workspaces.filter((w) => !w.archived && !w.unavailable) ?? [];
  const executors = scoped?.executors.filter((e) => e.kind === "external") ?? [];
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<string | null>(section === "market" ? "" : null);
  const [inventory, setInventory] = useState<ManagementResult["inventory"]>();
  const [catalog, setCatalog] = useState<ManagementResult["catalog"]>();
  const [problem, setProblem] = useState("");
  const [reload, setReload] = useState(0);
  const [source, setSource] = useState("");
  const [name, setName] = useState("");
  const [agent, setAgent] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [file, setFile] = useState("AGENTS.md");
  const [selected, setSelected] = useState<FileTarget[]>([]);
  const [kind, setKind] = useState<"skill" | "plugin">(section === "plugins" ? "plugin" : "skill");
  const domains = access.trust?.domains;
  const canRead = domains?.includes("inventory");
  const canInstall = domains?.includes("install");
  const canWrite = domains?.includes("instructions");
  const wantsInventory = canRead && section !== "market";
  const executor = agent || executors[0]?.id || "";
  const workspaceId = workspace || workspaces[0]?.id || "";
  useEffect(() => {
    if (!visible || !canRead) return;
    let active = true;
    setProblem("");
    const load = async () => {
      void updated;
      void reload;
      if (wantsInventory) {
        const result = await send({ kind: "inventory" });
        if (active) {
          setSelected([]);
          setInventory(result.inventory);
        }
      }
      if (active && search !== null) {
        const result = await send({ kind: "catalog", query: search });
        if (active) setCatalog(result.catalog);
      }
    };
    void load().catch((error) => {
      if (!active) return;
      setProblem(message(error, t));
      setInventory(undefined);
      setCatalog(undefined);
      void access.refresh?.();
    });
    return () => {
      active = false;
    };
  }, [canRead, wantsInventory, visible, send, search, updated, reload, t, access.refresh]);
  const shown = section === "plugins" || section === "connectors" || section === "market" || section === "files";
  const agentPicker = (
    <label className="device-stack">
      {t("management.agent")}
      <select className="input" value={executor} onChange={(e) => setAgent(e.target.value)}>
        {executors.map((e) => (
          <option key={e.id} value={e.id}>
            {e.name}
          </option>
        ))}
      </select>
    </label>
  );
  const conflicts = inventory?.conflicts ?? [];
  return (
    <>
      {problem ? <p role="alert">{problem}</p> : null}
      {wantsInventory ? (
        <WizardSection
          title={t("management.inventory")}
          aside={
            <button className="btn sm" type="button" onClick={() => setReload((n) => n + 1)}>
              {t("management.refresh")}
            </button>
          }
        >
          {!inventory && !problem ? <span role="status">{t("library.loading")}</span> : null}
          {inventory ? (
            <div className="device-stack">
              <div className="device-row">
                <span>
                  {t(inventory.sync.enabled ? "management.enabled" : "management.disabled")} ·{" "}
                  {inventory.sync.lastSyncedAt ? new Date(inventory.sync.lastSyncedAt).toLocaleString(locale) : "—"}
                </span>
                <span>{t("management.conflicts", { count: inventory.sync.conflicts })}</span>
              </div>
              {!section || section === "connectors" ? (
                <span>
                  {t(
                    inventory.connected === null
                      ? "management.unavailable"
                      : inventory.connected
                        ? "management.connected"
                        : "management.disconnected",
                  )}
                </span>
              ) : null}
              {!section || section === "plugins" ? (
                inventory.plugins.length ? (
                  inventory.plugins.map((p) => (
                    <div className="device-row" key={p.name}>
                      <span className="device-value">
                        {p.name} {p.version} · {t(p.disabled ? "management.disabled" : "management.enabled")}
                      </span>
                      {canInstall && !p.protected ? (
                        <button
                          className="btn sm"
                          type="button"
                          disabled={busy}
                          onClick={() => preview({ kind: "toggle", name: p.name, disabled: !p.disabled })}
                        >
                          {t(p.disabled ? "management.enable" : "management.pause")}
                        </button>
                      ) : null}
                    </div>
                  ))
                ) : section === "plugins" ? (
                  <p>{t("management.empty")}</p>
                ) : null
              ) : null}
              {!section ? (
                <>
                  {inventory.mcp.map((m) => (
                    <div className="device-row" key={m.name}>
                      <span>{m.name}</span>
                      <span>
                        MCP · {m.status === "checking" ? t("library.loading") : t(`library.mcp.status.${m.status}`)}
                      </span>
                    </div>
                  ))}
                  <Disclosure
                    variant="section"
                    summary={t("management.from", { host: access.name })}
                    trailing={<span className="wiz-badge">{inventory.items.length}</span>}
                  >
                    <div className="device-stack">
                      {inventory.items.map((item) => (
                        <div className="device-row" key={[item.name, item.executor, item.kind].join("/")}>
                          <span className="device-value">
                            {item.name} · {item.executor}
                          </span>
                          <span className="dim">{t(item.managed ? "management.managed" : "management.unmanaged")}</span>
                        </div>
                      ))}
                      {!inventory.items.length ? <p>{t("management.empty")}</p> : null}
                    </div>
                  </Disclosure>
                </>
              ) : null}
            </div>
          ) : null}
        </WizardSection>
      ) : null}
      {canRead && (!shown || section === "market") ? (
        <WizardSection title={t("library.section.market")}>
          <div className="device-stack">
            <div className="device-row">
              <input
                type="search"
                maxLength={80}
                className="input device-value"
                value={query}
                aria-label={t("management.search")}
                placeholder={t("management.search")}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button
                className="btn sm"
                type="button"
                onClick={() => {
                  setCatalog(undefined);
                  setSearch(query);
                  setReload((n) => n + 1);
                }}
              >
                {t("management.search")}
              </button>
            </div>
            {search !== null && !catalog && !problem ? <span role="status">{t("library.loading")}</span> : null}
            {catalog?.length === 0 ? <span>{t("management.empty")}</span> : null}
            {catalog?.map((entry) => (
              <div className="device-row" key={[entry.kind, entry.source, entry.name].join("/")}>
                <div className="device-value">
                  <strong>{entry.name}</strong>
                  <div className="dim">{entry.source}</div>
                </div>
                {canInstall && entry.kind !== "mcp" ? (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => {
                      if (entry.kind === "mcp") return;
                      setKind(entry.kind);
                      setSource(entry.source);
                      setName(entry.name);
                      setCatalog([]);
                      setSearch(null);
                    }}
                  >
                    {t(entry.kind === "skill" ? "management.skill" : "management.plugin")}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </WizardSection>
      ) : null}
      {canInstall && section !== "connectors" && section !== "files" ? (
        <WizardSection title={t("management.install")}>
          <div className="device-stack">
            <div className="device-row">
              {(["skill", "plugin"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={k === kind}
                  className={k === kind ? "btn sm primary" : "btn sm"}
                  onClick={() => setKind(k)}
                >
                  {t(`management.${k}`)}
                </button>
              ))}
            </div>
            <label>
              {t("management.source")}
              <input className="input" value={source} onChange={(e) => setSource(e.target.value)} />
            </label>
            <label>
              {t("management.name")}
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            {kind === "plugin" ? agentPicker : null}
            <button
              type="button"
              className="btn"
              disabled={busy || !source.trim() || !name.trim() || (kind === "plugin" && !executor)}
              onClick={() => preview(kind === "plugin" ? { kind, name, source, executor } : { kind, name, source })}
            >
              {t("management.preview")}
            </button>
          </div>
        </WizardSection>
      ) : null}
      {canWrite && (!shown || section === "files") ? (
        <WizardSection title={t("management.instructions")}>
          <div className="device-stack">
            {conflicts.length ? (
              <>
                <WizardToggleList>
                  {conflicts.map((p) => (
                    <WizardToggleRow
                      key={[p.workspaceId, p.file, p.executor].join("/")}
                      title={
                        (workspaces.find((w) => w.id === p.workspaceId)?.name ?? p.workspaceId) +
                        " · " +
                        p.file +
                        " · " +
                        p.executor
                      }
                      checked={selected.includes(p)}
                      onChange={(on) => setSelected(on ? [...selected, p] : selected.filter((item) => item !== p))}
                    />
                  ))}
                </WizardToggleList>
                {selected.length > 1 ? <p>{t("management.extended")}</p> : null}
              </>
            ) : null}
            {!selected.length ? (
              <>
                <label>
                  {t("management.workspace")}
                  <select className="input" value={workspaceId} onChange={(e) => setWorkspace(e.target.value)}>
                    {workspaces.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </label>
                {agentPicker}
                <label>
                  {t("management.file")}
                  <select className="input" value={file} onChange={(e) => setFile(e.target.value)}>
                    {["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".claude/CLAUDE.md", ".cursorrules", ".clinerules"].map(
                      (f) => (
                        <option key={f}>{f}</option>
                      ),
                    )}
                  </select>
                </label>
              </>
            ) : null}
            <button
              className="btn"
              type="button"
              disabled={busy || selected.length > 12 || (!selected.length && (!workspaceId || !executor))}
              onClick={() =>
                preview({ kind: "instructions", files: selected.length ? selected : [{ workspaceId, file, executor }] })
              }
            >
              {t("management.preview")}
            </button>
          </div>
        </WizardSection>
      ) : null}
      {!section && domains?.includes("history") ? (
        <button className="btn" type="button" disabled={busy} onClick={() => preview({ kind: "history" })}>
          {t("management.history")}
        </button>
      ) : null}
      {section && !canRead && !canInstall && !(section === "files" && canWrite) ? (
        <p>{t("management.scope", { host: access.name })}</p>
      ) : null}
    </>
  );
}
