// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { clearFileSessions, getFileViewState } from "../model/file-sessions.ts";
import PdfPreview from "./PdfPreview.tsx";

const { connected, documentId } = vi.hoisted(() => ({ connected: vi.fn(), documentId: { value: "original" } }));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  PDFDataRangeTransport: class {},
  getDocument: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      fingerprints: [documentId.value, null],
      numPages: 240,
      getOutline: async () => [],
      getPage: async (pageNumber: number) => ({
        pageNumber,
        getViewport: ({ scale, rotation }: { scale: number; rotation: number }) => {
          const height = pageNumber === 2 ? 640 : 792;
          return {
            width: (rotation % 180 ? height : 612) * scale,
            height: (rotation % 180 ? 612 : height) * scale,
            userUnit: 1,
          };
        },
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        streamTextContent: () => ({}),
      }),
    }),
  }),
  TextLayer: class {
    container: HTMLElement;
    constructor({ container }: { container: HTMLElement }) {
      this.container = container;
    }
    async render() {
      connected(this.container.isConnected);
      this.container.style.setProperty("--min-font-size", "1");
      this.container.append(document.createElement("span"));
    }
    cancel() {}
  },
}));

beforeEach(() => {
  connected.mockClear();
  documentId.value = "original";
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(652);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
});

afterEach(() => {
  cleanup();
  clearFileSessions();
  vi.restoreAllMocks();
});

async function openReader(workspaceFile?: { ws: string; path: string }, expectedPage = 1) {
  const { container, unmount } = render(
    <I18nProvider i18n={createI18n("en")}>
      <PdfPreview streamUrl="/book.pdf" workspaceFile={workspaceFile} />
    </I18nProvider>,
  );
  await waitFor(() => expect(container.querySelector(`[data-page="${expectedPage}"] .textLayer span`)).toBeTruthy());
  const scroller = container.querySelector<HTMLElement>(".preview-pdf")!;
  const extent = container.querySelector<HTMLElement>(".preview-pdf-virt")!;
  Object.defineProperty(scroller, "scrollHeight", { get: () => Number.parseFloat(extent.style.height) + 40 });
  return { container, scroller, extent, unmount };
}

it("corrects mixed page heights and attaches the completed selectable layer in one step", async () => {
  const { container, extent } = await openReader();
  expect(connected).toHaveBeenCalled();
  expect(connected).not.toHaveBeenCalledWith(true);
  expect(container.querySelector<HTMLElement>(".textLayer")?.style.getPropertyValue("--min-font-size")).toBe("1");
  expect(extent.style.height).toBe(`${239 * (792 + 20) + 640 + 20}px`);
});

it("keeps the same point on a distant page through zoom and back, including the shorter page above it", async () => {
  const { container, scroller } = await openReader();
  const zoom = container.querySelector("select.preview-select")!;
  const topAt = (scale: number) => (40 * 792 + 640 + 396) * scale + 41 * 20 + 20 - 800 * 0.42;
  scroller.scrollTop = topAt(1);
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="42"]')).toBeTruthy());
  const canvas = scroller.querySelector('[data-page="42"] canvas');
  fireEvent.change(zoom, { target: { value: "150" } });
  expect(scroller.scrollTop).toBeCloseTo(topAt(1.5));
  expect(scroller.querySelector('[data-page="42"] canvas')).toBe(canvas);
  fireEvent.scroll(scroller);
  fireEvent.change(zoom, { target: { value: "100" } });
  expect(scroller.scrollTop).toBeCloseTo(topAt(1));
});

it("prepares neighboring canvases without building offscreen text or replacing existing selections", async () => {
  const { scroller } = await openReader();
  const first = scroller.querySelector('[data-page="1"] .textLayer');
  expect(scroller.querySelector('[data-page="2"] canvas')).toBeTruthy();
  expect(scroller.querySelector('[data-page="2"] .textLayer')).toBeNull();
  scroller.scrollTop = 812;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="2"] .textLayer')).toBeTruthy());
  expect(scroller.querySelector('[data-page="1"] .textLayer')).toBe(first);
});

it("restores an evicted file at its page and zoom without applying the bookmark to a replacement", async () => {
  const source = { ws: "ws", path: "book.pdf" };
  const first = await openReader(source);
  first.scroller.scrollTop = 40 * 812 + 660 + 80;
  fireEvent.scroll(first.scroller);
  fireEvent.change(first.container.querySelector("select.preview-select")!, { target: { value: "150" } });
  first.unmount();
  expect(getFileViewState(source.ws, source.path)?.pdf).toMatchObject({ page: 42, fraction: 0.5, zoom: 1.5 });
  const second = await openReader(source, 42);
  expect(second.scroller.querySelector<HTMLElement>('[data-page="42"]')?.style.width).toBe("918px");
  second.unmount();
  documentId.value = "different";
  const replaced = await openReader(source, 1);
  expect(replaced.scroller.scrollTop).toBe(0);
  expect(replaced.scroller.querySelector('[data-page="42"]')).toBeNull();
});
