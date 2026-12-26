import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { type AttachMenuAction, ComposerAttachMenu, composerControlVisible } from "./ComposerAttachMenu.tsx";

const i18nEn = createI18n("en");

afterEach(cleanup);

function renderMenu(props: {
  attachments: AttachMenuAction[];
  insert: AttachMenuAction[];
  tools?: AttachMenuAction[];
  close?: () => void;
}) {
  const close = props.close ?? vi.fn();
  const res = render(
    <I18nProvider i18n={i18nEn}>
      <ComposerAttachMenu {...props} close={close} />
    </I18nProvider>,
  );
  return { ...res, close };
}

describe("ComposerAttachMenu", () => {
  it("keeps attachments, capture and insertion in one keyboard order", () => {
    const onImage = vi.fn();
    const onFile = vi.fn();
    const onScreen = vi.fn();
    const onWindow = vi.fn();
    const onAt = vi.fn();
    const onHash = vi.fn();
    const onSlash = vi.fn();
    const close = vi.fn();

    renderMenu({
      attachments: [
        { id: "image", label: "Add image…", detail: "Preview after sending", icon: "camera", run: onImage },
        { id: "file", label: "File", icon: "clip", run: onFile },
        { id: "capture-screen", label: "Capture screen", icon: "monitor", run: onScreen },
        { id: "capture-window", label: "Capture active window", icon: "frame", run: onWindow },
      ],
      insert: [
        { id: "mention", label: "Mention file or Agent", icon: "at", kbd: "@", run: onAt },
        { id: "changes", label: "Reference Git changes", icon: "commit", kbd: "#", run: onHash },
        { id: "slash", label: "Run command or Skill", icon: "term", kbd: "/", run: onSlash },
      ],
      close,
    });

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(7);
    for (const item of items) {
      expect(item.querySelector(':scope > .mi-icon-slot[aria-hidden="true"] > svg.i')).not.toBeNull();
    }
    expect(items[0]?.querySelector("small")).toBeNull();
    expect(items[0]?.getAttribute("aria-description")).toBe("Preview after sending");
    const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
    press("ArrowUp");
    expect(document.activeElement).toBe(items.at(-1));
    press("ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    press("Enter");
    expect(close).toHaveBeenCalledTimes(1);
    expect(onScreen).toHaveBeenCalledTimes(1);
  });

  it("offers a toolbar fallback only when the control is hidden or clipped", () => {
    const { container } = render(
      <div className="cbar">
        <div className="l">
          <button type="button" id="add">
            +
          </button>
          <button type="button" data-composer-mention="">
            @
          </button>
        </div>
      </div>,
    );
    const add = container.querySelector<HTMLElement>("#add")!;
    const mention = container.querySelector<HTMLElement>("[data-composer-mention]")!;
    const visible = () => composerControlVisible(add, "[data-composer-mention]");
    vi.spyOn(add.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 120, 44));
    const rect = vi.spyOn(mention, "getBoundingClientRect").mockReturnValue(new DOMRect(44, 0, 44, 44));
    expect(visible()).toBe(true);
    rect.mockReturnValue(new DOMRect(96, 0, 44, 44));
    expect(visible()).toBe(false);
    rect.mockReturnValue(new DOMRect());
    expect(visible()).toBe(false);
    mention.remove();
    expect(visible()).toBe(false);
  });

  it("keeps the tools out of the attachment list and restores keyboard focus on return", () => {
    const run = vi.fn();
    const { close } = renderMenu({
      attachments: [{ id: "file", label: "File", icon: "clip", run: vi.fn() }],
      insert: [{ id: "mention", label: "Mention", icon: "at", shortcutOnly: true, kbd: "@", run: vi.fn() }],
      tools: [
        { id: "slash", label: "Commands", icon: "term", kbd: "/", run: vi.fn() },
        { id: "live", label: "Start Live", icon: "sparkles", run },
      ],
    });
    const labels = () => screen.getAllByRole("menuitem").map((item) => item.textContent);
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    expect(labels()).toEqual(["File", "Tools & commands"]);
    press("End");
    press("ArrowRight");
    expect(screen.queryByText("File")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Commands");
    press("ArrowLeft");
    expect(document.activeElement?.textContent).toBe("Tools & commands");
    press("Enter");
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Start Live" }));
    expect(run).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["@", "#", "/"])("keeps %s working from the first level, including hidden shortcuts", (key) => {
    const onShortcut = vi.fn();
    const close = vi.fn();
    renderMenu({
      attachments: [
        { id: "image", label: "Image", icon: "image", run: vi.fn() },
        { id: "file", label: "File", icon: "clip", run: vi.fn() },
      ],
      insert: [
        {
          id: "mention",
          label: "Mention file or Agent",
          icon: "at",
          kbd: "@",
          shortcutOnly: true,
          run: () => onShortcut("@"),
        },
        { id: "changes", label: "Reference Git changes", icon: "commit", kbd: "#", run: () => onShortcut("#") },
      ],
      tools: [
        { id: "slash", label: "Run command or Skill", icon: "term", kbd: "/", run: () => onShortcut("/") },
        { id: "live", label: "Start Live", icon: "sparkles", run: vi.fn() },
      ],
      close,
    });

    fireEvent.keyDown(document.activeElement ?? document.body, { key });
    expect(close).toHaveBeenCalledTimes(1);
    expect(onShortcut).toHaveBeenCalledExactlyOnceWith(key);
  });

  it("skips unavailable touch actions and shows a single reason for repeated restrictions", () => {
    const onImage = vi.fn();
    const onFile = vi.fn();
    const close = vi.fn();
    renderMenu({
      attachments: [
        {
          id: "photos",
          label: "Photo library",
          icon: "image",
          disabled: "This executor does not support image input",
          run: onImage,
        },
        {
          id: "camera",
          label: "Take photo",
          icon: "camera",
          disabled: "This executor does not support image input",
          run: onImage,
        },
        { id: "file", label: "Choose file", icon: "clip", run: onFile },
      ],
      insert: [{ id: "mention", label: "Mention file or Agent", icon: "at", run: vi.fn() }],
      close,
    });

    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    const note = screen.getByRole("note");
    expect(note.textContent).toBe("This executor does not support image input");

    // Disabled actions are skipped by keyboard navigation.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Choose file" }));
    expect(screen.queryByRole("menuitem", { name: "Photo library" })).toBeNull();
    expect(onImage).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    // Enabled actions still work.
    fireEvent.click(screen.getByRole("menuitem", { name: "Choose file" }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(onFile).toHaveBeenCalledTimes(1);
  });
});
