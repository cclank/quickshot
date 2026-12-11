import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_APP_SETTINGS, normalizeAppSettings, readAppSettings, writeAppSettings } from "./appSettings";

describe("normalizeAppSettings", () => {
	it("follows the system Downloads folder by default", () => {
		expect(DEFAULT_APP_SETTINGS.saveDirectory).toBe(null);
		expect(normalizeAppSettings({}).saveDirectory).toBe(null);
	});

	it("keeps a non-empty custom save directory", () => {
		const saveDirectory = path.resolve("quickshot");
		expect(normalizeAppSettings({ saveDirectory }).saveDirectory).toBe(saveDirectory);
	});

	it("rejects empty and non-string save directories", () => {
		for (const saveDirectory of ["", "   ", "quickshot", path.resolve("invalid\0folder"), 42, {}, null]) {
			expect(normalizeAppSettings({ saveDirectory }).saveDirectory).toBe(null);
		}
	});

	it("keeps the overlay double-click copy off by default", () => {
		expect(DEFAULT_APP_SETTINGS.overlayDoubleClickCopy).toBe(false);
		expect(normalizeAppSettings({}).overlayDoubleClickCopy).toBe(false);
	});

	it("keeps an explicit choice and rejects anything else", () => {
		expect(normalizeAppSettings({ overlayDoubleClickCopy: true }).overlayDoubleClickCopy).toBe(true);
		expect(normalizeAppSettings({ overlayDoubleClickCopy: false }).overlayDoubleClickCopy).toBe(false);
		expect(normalizeAppSettings({ overlayDoubleClickCopy: "yes" }).overlayDoubleClickCopy).toBe(false);
	});

	it("keeps detected-window click copy off by default and validates it", () => {
		expect(DEFAULT_APP_SETTINGS.overlayDetectedWindowClickCopy).toBe(false);
		expect(normalizeAppSettings({}).overlayDetectedWindowClickCopy).toBe(false);
		expect(normalizeAppSettings({ overlayDetectedWindowClickCopy: true }).overlayDetectedWindowClickCopy).toBe(true);
		for (const value of ["true", 1, null, {}]) {
			expect(normalizeAppSettings({ overlayDetectedWindowClickCopy: value }).overlayDetectedWindowClickCopy).toBe(false);
		}
	});

	it("starts a capture on tray left-click by default", () => {
		expect(DEFAULT_APP_SETTINGS.trayClickCaptures).toBe(true);
		expect(normalizeAppSettings({}).trayClickCaptures).toBe(true);
	});

	it("keeps an explicit tray-click choice and rejects anything else", () => {
		expect(normalizeAppSettings({ trayClickCaptures: true }).trayClickCaptures).toBe(true);
		expect(normalizeAppSettings({ trayClickCaptures: false }).trayClickCaptures).toBe(false);
		expect(normalizeAppSettings({ trayClickCaptures: "no" }).trayClickCaptures).toBe(true);
	});

	it("applies the style template to quick copies by default", () => {
		expect(DEFAULT_APP_SETTINGS.overlayStyledCopy).toBe(true);
		expect(normalizeAppSettings({}).overlayStyledCopy).toBe(true);
	});

	it("keeps an explicit styled-copy choice and rejects anything else", () => {
		expect(normalizeAppSettings({ overlayStyledCopy: true }).overlayStyledCopy).toBe(true);
		expect(normalizeAppSettings({ overlayStyledCopy: false }).overlayStyledCopy).toBe(false);
		expect(normalizeAppSettings({ overlayStyledCopy: "yes" }).overlayStyledCopy).toBe(true);
	});

	it("keeps the main editor tray entry off by default", () => {
		expect(DEFAULT_APP_SETTINGS.showEditorMenuEntry).toBe(false);
		expect(normalizeAppSettings({}).showEditorMenuEntry).toBe(false);
	});

	it("keeps an explicit main-editor choice and rejects anything else", () => {
		expect(normalizeAppSettings({ showEditorMenuEntry: true }).showEditorMenuEntry).toBe(true);
		expect(normalizeAppSettings({ showEditorMenuEntry: false }).showEditorMenuEntry).toBe(false);
		expect(normalizeAppSettings({ showEditorMenuEntry: "yes" }).showEditorMenuEntry).toBe(false);
	});

	it("falls back to the defaults for a broken settings file", () => {
		expect(normalizeAppSettings(null)).toEqual(DEFAULT_APP_SETTINGS);
		expect(normalizeAppSettings("junk")).toEqual(DEFAULT_APP_SETTINGS);
	});
});

describe("settings file round trip", () => {
	it("keeps keys this schema doesn't know across a persist", async () => {
		const directory = await mkdtemp(path.join(tmpdir(), "quickshot-settings-"));
		try {
			await writeFile(
				path.join(directory, "settings.json"),
				JSON.stringify({ macCaptureMode: "system", futureToggle: true, newerFeature: { deep: 1 } }),
			);
			const settings = await readAppSettings(directory);
			expect(settings.macCaptureMode).toBe("system");
			expect((settings as Record<string, unknown>).futureToggle).toBe(true);
			await writeAppSettings(directory, settings);
			const written = JSON.parse(await readFile(path.join(directory, "settings.json"), "utf8"));
			expect(written.futureToggle).toBe(true);
			expect(written.newerFeature).toEqual({ deep: 1 });
			expect(written.macCaptureMode).toBe("system");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("adds nothing and loses nothing when the file only has known keys", async () => {
		const directory = await mkdtemp(path.join(tmpdir(), "quickshot-settings-"));
		try {
			await writeAppSettings(directory, { ...DEFAULT_APP_SETTINGS, overlayStyledCopy: false });
			const settings = await readAppSettings(directory);
			expect(settings).toEqual({ ...DEFAULT_APP_SETTINGS, overlayStyledCopy: false });
			expect(normalizeAppSettings(settings)).toEqual({ ...DEFAULT_APP_SETTINGS, overlayStyledCopy: false });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
