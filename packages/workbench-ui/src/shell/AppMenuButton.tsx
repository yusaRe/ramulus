import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { AppMenuItemDescriptor } from "../platform.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { useShell } from "./context.ts";

function AppMenuColumn({
  items,
  activePath,
  onHover,
  onRun,
}: {
  items: AppMenuItemDescriptor[];
  activePath: number | null;
  onHover: (index: number | null) => void;
  onRun: (path: number[]) => void;
}) {
  return (
    <div className="app-menu-col">
      {items.map((item, idx) => {
        if (item.type === "separator") {
          return <hr key={`sep-${item.path.join(".")}`} className="app-menu-sep" />;
        }
        const hasSub = Boolean(item.submenu && item.submenu.length > 0);
        const isActive = activePath === idx;
        return (
          <button
            key={`${item.path.join(".")}-${item.label}`}
            type="button"
            role="menuitem"
            className="mi app-menu-item"
            aria-disabled={!item.enabled}
            data-active={isActive ? "true" : undefined}
            aria-haspopup={hasSub ? "menu" : undefined}
            aria-expanded={hasSub ? isActive : undefined}
            disabled={!item.enabled}
            onMouseEnter={() => onHover(hasSub && item.enabled ? idx : null)}
            onClick={() => {
              if (!item.enabled) return;
              if (hasSub) {
                onHover(idx);
              } else {
                onRun(item.path);
              }
            }}
          >
            <span className="app-menu-item-label">{item.label}</span>
            {hasSub ? (
              <Icon name="chev" cls="xs app-menu-chev" />
            ) : item.accelerator ? (
              <span className="app-menu-kbd">{item.accelerator}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function AppMenuPopover({
  close,
  getAppMenu,
  runAppMenuItem,
  fallback,
}: {
  close: () => void;
  getAppMenu: () => Promise<AppMenuItemDescriptor[]>;
  runAppMenuItem: (path: number[]) => Promise<void>;
  fallback: () => void;
}) {
  const [items, setItems] = useState<AppMenuItemDescriptor[]>([]);
  const [activeCols, setActiveCols] = useState<number[]>([]);

  useEffect(() => {
    let alive = true;
    void getAppMenu()
      .catch(() => [])
      .then((next) => {
        if (!alive) return;
        if (next.length) setItems(next);
        else {
          close();
          fallback();
        }
      });
    return () => {
      alive = false;
    };
  }, [getAppMenu, fallback, close]);

  const handleRun = (path: number[]) => {
    close();
    void runAppMenuItem(path).catch(fallback);
  };
  if (!items.length)
    return (
      <div className="app-menu-col">
        <SurfacePending variant="lines" />
      </div>
    );

  // Build visible cascading columns from activeCols index chain.
  const columns: Array<{
    key: string;
    items: AppMenuItemDescriptor[];
    activeIdx: number | null;
  }> = [];
  let cur = items;
  let curKey = "root";
  for (let depth = 0; depth <= activeCols.length; depth++) {
    const selected = activeCols[depth] ?? null;
    columns.push({ key: curKey, items: cur, activeIdx: selected });
    const nextItem = selected !== null ? cur[selected] : undefined;
    if (nextItem?.submenu && nextItem.submenu.length > 0) {
      curKey = nextItem.path.join(".");
      cur = nextItem.submenu;
    } else {
      break;
    }
  }

  return (
    <div className="app-menu-pop" role="menu" onMouseLeave={() => setActiveCols([])}>
      {columns.map((col, depth) => (
        <AppMenuColumn
          key={col.key}
          items={col.items}
          activePath={col.activeIdx}
          onHover={(idx) => {
            setActiveCols((prev) => {
              const base = prev.slice(0, depth);
              return idx === null ? base : [...base, idx];
            });
          }}
          onRun={handleRun}
        />
      ))}
    </div>
  );
}

export function AppMenuButton({ inert, native }: { inert?: boolean; native?: boolean }) {
  const api = useShell();
  const t = useT();
  const menu = api.platform.window?.appMenu;
  if (!menu) return null;
  return (
    <button
      type="button"
      className="ibtn app-menu-btn"
      data-act="app-menu"
      aria-label={t("shell.appMenu")}
      aria-haspopup="menu"
      data-tip={t("shell.appMenu")}
      inert={inert || undefined}
      onClick={(e) => {
        const fallback = () => {
          void menu.showNative().catch(() => api.overlays.toast(t("state.failed"), { kind: "err" }));
        };
        if (native) {
          fallback();
          return;
        }
        api.overlays.popover(
          e.currentTarget,
          (close) => (
            <AppMenuPopover
              close={close}
              getAppMenu={menu.getItems}
              runAppMenuItem={menu.runItem}
              fallback={fallback}
            />
          ),
          { role: "menu", side: "bottom", align: "start", toggle: true, cls: "app-menu-pop-shell" },
        );
      }}
    >
      <Icon name="menu" cls="sm" />
    </button>
  );
}
