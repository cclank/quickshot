// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RegionSelector } from "./RegionSelector";

type SelectedPayload = Parameters<Window["electronAPI"]["screenshotRegionSelected"]>[0];

// A real 1×1 PNG lets the component's normal image/session lifecycle finish.
const PNG_BYTES = new Uint8Array([
	137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
	0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
	0, 0, 0, 13, 73, 68, 65, 84, 120, 218, 99, 252, 255, 255, 63, 0, 8, 252, 2, 254, 165, 153, 81, 216,
	0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

async function flushSession() {
	await act(async () => {
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(300);
	});
}

function pointer(type: string, x: number, y: number, options: { button?: number; buttons?: number } = {}) {
	return new PointerEvent(type, {
		bubbles: true,
		cancelable: true,
		pointerId: 1,
		clientX: x,
		clientY: y,
		button: options.button ?? 0,
		buttons: options.buttons ?? (type === "pointerup" ? 0 : 1),
	});
}

async function click(target: Element, x: number, y: number) {
	await act(async () => {
		target.dispatchEvent(pointer("pointerdown", x, y));
		target.dispatchEvent(pointer("pointerup", x, y));
		target.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y, detail: 1 }));
	});
}

async function doubleClick(target: Element, x: number, y: number) {
	await click(target, x, y);
	await act(async () => {
		target.dispatchEvent(pointer("pointerdown", x, y));
		target.dispatchEvent(pointer("pointerup", x, y));
		target.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y, detail: 2 }));
		target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: x, clientY: y, detail: 2 }));
	});
}

describe("RegionSelector double-click copy", () => {
	let container: HTMLDivElement;
	let root: Root;
	let selected: ReturnType<typeof vi.fn<(payload: SelectedPayload) => Promise<{ success: boolean }>>>;
	let previousElectronAPI: Window["electronAPI"];
	let doubleClickCopy = true;

	beforeEach(() => {
		vi.useFakeTimers();
		doubleClickCopy = true;
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
		vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
		vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
		vi.stubGlobal("Blob", class TestBlob {
			_buffer: Uint8Array;
			constructor(parts: ArrayBufferView[]) { this._buffer = new Uint8Array(parts[0].buffer); }
		});
		vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:quickshot-test");
		vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: vi.fn().mockResolvedValue(undefined) });
		Object.defineProperty(HTMLImageElement.prototype, "src", {
			configurable: true,
			set(this: HTMLImageElement, value: string) {
				if (!value) return;
				Object.defineProperty(this, "naturalWidth", { configurable: true, value: 800 });
				Object.defineProperty(this, "naturalHeight", { configurable: true, value: 600 });
				Object.defineProperty(this, "complete", { configurable: true, value: true });
				queueMicrotask(() => this.dispatchEvent(new Event("load")));
			},
		});
		Object.defineProperty(HTMLDivElement.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
		Object.defineProperty(HTMLDivElement.prototype, "hasPointerCapture", { configurable: true, value: vi.fn().mockReturnValue(false) });
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		previousElectronAPI = window.electronAPI;
		selected = vi.fn().mockResolvedValue({ success: true });
		window.electronAPI = {
			getRegionCaptureSession: async () => ({
				success: true,
				session: {
					sessionId: 1,
					imageBytes: PNG_BYTES,
					doubleClickCopy,
					styledCopy: false,
				},
			}),
			onCaptureSession: () => () => {},
			getCaptureWindows: async () => ({
				success: true,
				windows: [{ id: 101, x: 10, y: 10, width: 100, height: 100, app: "Calendar", title: "" }],
			}),
			regionSelectorReady: async () => ({ success: true }),
			cancelCaptureSession: async () => ({ success: true }),
			screenshotRegionSelected: selected,
		} as unknown as Window["electronAPI"];
	});

	afterEach(async () => {
		if (root) await act(async () => root.unmount());
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		if (previousElectronAPI) window.electronAPI = previousElectronAPI;
		container?.remove();
	});

	it("copies a detected window on double-click instead of opening the editor", async () => {
		await act(async () => root.render(<RegionSelector />));
		await flushSession();
		const overlay = container.firstElementChild!;
		await doubleClick(overlay, 50, 50);
		expect(selected).toHaveBeenCalledOnce();
		expect(selected).toHaveBeenCalledWith(expect.objectContaining({ action: "copy", windowId: 101 }));
	});

	it("opens a detected window after the double-click wait on a single click", async () => {
		await act(async () => root.render(<RegionSelector />));
		await flushSession();
		await click(container.firstElementChild!, 50, 50);
		expect(selected).not.toHaveBeenCalled();
		await act(async () => vi.advanceTimersByTimeAsync(500));
		expect(selected).toHaveBeenCalledWith(expect.objectContaining({ action: "edit", windowId: 101 }));
	});

	it("keeps a window click immediate when double-click copy is off", async () => {
		doubleClickCopy = false;
		await act(async () => root.render(<RegionSelector />));
		await flushSession();
		await click(container.firstElementChild!, 50, 50);
		expect(selected).toHaveBeenCalledWith(expect.objectContaining({ action: "edit", windowId: 101 }));
	});

	it("cancels the pending editor when a click becomes a drag", async () => {
		await act(async () => root.render(<RegionSelector />));
		await flushSession();
		const overlay = container.firstElementChild!;
		await act(async () => {
			overlay.dispatchEvent(pointer("pointerdown", 50, 50));
			overlay.dispatchEvent(pointer("pointerup", 50, 50));
		});
		await act(async () => {
			overlay.dispatchEvent(pointer("pointerdown", 50, 50));
			overlay.dispatchEvent(pointer("pointermove", 120, 120));
			overlay.dispatchEvent(pointer("pointerup", 120, 120));
		});
		await act(async () => vi.advanceTimersByTimeAsync(600));
		expect(selected).not.toHaveBeenCalled();
	});
});
