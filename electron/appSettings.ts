import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import {
	DEFAULT_CAPTURE_ACCELERATOR,
	DEFAULT_RESTORE_PINS_ACCELERATOR,
	normalizeAccelerator,
} from "../src/lib/accelerator";
import { isInstallationId } from "./usageStats";

export type MacCaptureMode = "system" | "overlay";
export type LanguagePreference = "auto" | "zh" | "en";
export type Language = "zh" | "en";

/** Global shortcuts as Electron accelerators; scrolling capture has none until set. */
export type ShortcutSettings = {
	capture: string;
	scrollCapture: string | null;
	/** Only registered while a pinned screenshot lets clicks through. */
	restorePins: string;
};

export type AppSettings = {
	/** Optional override for quick saves; null follows the system Downloads folder. */
	saveDirectory: string | null;
	/** macOS only: the system crosshair, or QuickShot's frozen-screen overlay. */
	macCaptureMode: MacCaptureMode;
	language: LanguagePreference;
	/** The welcome guide version last shown; 0 before the first launch. */
	onboardingVersion: number;
	/** Anonymous launch statistics (see usageStats.ts); off only when set to false in settings.json. */
	usageStats: boolean;
	/** When true, double-clicking a released selection only copies it; by default it opens the editor. */
	overlayDoubleClickCopy: boolean;
	/** When true, clicking an automatically detected window stages it for quick copy instead of opening the editor. */
	overlayDetectedWindowClickCopy: boolean;
	/** When true (default), left-clicking the tray icon starts a capture; off leaves the click to the menu. */
	trayClickCaptures: boolean;
	/** When true (default), quick copies render the saved style template; off copies the bare capture. */
	overlayStyledCopy: boolean;
	/** When true, the tray menu gains a Main Editor item that opens the editor on demand. */
	showEditorMenuEntry: boolean;
	/** Random UUID v4 created on the first report; identifies an installation, not a person. */
	installationId: string | null;
	shortcuts: ShortcutSettings;
	/** The update version already announced with a notification. */
	updateNotifiedVersion: string | null;
};

/** Raise to show the welcome guide again after a release that changes it. */
export const ONBOARDING_VERSION = 1;

export const DEFAULT_APP_SETTINGS: AppSettings = {
	saveDirectory: null,
	// The overlay recognises windows under the pointer; the system crosshair
	// stays available from the tray menu.
	macCaptureMode: "overlay",
	language: "auto",
	onboardingVersion: 0,
	usageStats: true,
	// Most captures are pasted straight away; the editor stays an explicit choice.
	overlayDoubleClickCopy: false,
	// Clicking a detected window keeps the full selection toolbar in the overlay.
	overlayDetectedWindowClickCopy: false,
	// Left-click capture matches the tray menu item; menu-bar managers can turn it off.
	trayClickCaptures: true,
	// Quick copies hand over the styled export so pastes never need the editor.
	overlayStyledCopy: true,
	// The tray menu stays capture-only until the main editor is asked for.
	showEditorMenuEntry: false,
	installationId: null,
	shortcuts: {
		capture: DEFAULT_CAPTURE_ACCELERATOR,
		scrollCapture: null,
		restorePins: DEFAULT_RESTORE_PINS_ACCELERATOR,
	},
	updateNotifiedVersion: null,
};

export function normalizeShortcuts(value: unknown): ShortcutSettings {
	const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	const capture = normalizeAccelerator(input.capture) ?? DEFAULT_CAPTURE_ACCELERATOR;
	const scrollCapture = normalizeAccelerator(input.scrollCapture);
	let restorePins = normalizeAccelerator(input.restorePins) ?? DEFAULT_RESTORE_PINS_ACCELERATOR;
	if (restorePins === capture || restorePins === scrollCapture) restorePins = DEFAULT_RESTORE_PINS_ACCELERATOR;
	return { capture, scrollCapture: scrollCapture === capture ? null : scrollCapture, restorePins };
}

/**
 * "auto" picks Chinese whenever it appears among the system's preferred
 * languages, since the app started life with a Chinese interface.
 */
export function resolveLanguage(
	preference: LanguagePreference,
	preferredLanguages: readonly string[],
): Language {
	if (preference !== "auto") return preference;
	return preferredLanguages.some((item) => item.toLowerCase().startsWith("zh"))
		? "zh"
		: "en";
}

export function normalizeAppSettings(value: unknown): AppSettings {
	const input =
		value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	return {
		saveDirectory:
			typeof input.saveDirectory === "string" && input.saveDirectory.trim().length > 0
				? input.saveDirectory
				: DEFAULT_APP_SETTINGS.saveDirectory,
		macCaptureMode:
			input.macCaptureMode === "overlay" || input.macCaptureMode === "system"
				? input.macCaptureMode
				: DEFAULT_APP_SETTINGS.macCaptureMode,
		language:
			input.language === "zh" || input.language === "en" || input.language === "auto"
				? input.language
				: DEFAULT_APP_SETTINGS.language,
		onboardingVersion:
			typeof input.onboardingVersion === "number" &&
			Number.isInteger(input.onboardingVersion) &&
			input.onboardingVersion >= 0
				? input.onboardingVersion
				: DEFAULT_APP_SETTINGS.onboardingVersion,
		usageStats: typeof input.usageStats === "boolean" ? input.usageStats : DEFAULT_APP_SETTINGS.usageStats,
		overlayDoubleClickCopy:
			typeof input.overlayDoubleClickCopy === "boolean"
				? input.overlayDoubleClickCopy
				: DEFAULT_APP_SETTINGS.overlayDoubleClickCopy,
		overlayDetectedWindowClickCopy:
			typeof input.overlayDetectedWindowClickCopy === "boolean"
				? input.overlayDetectedWindowClickCopy
				: DEFAULT_APP_SETTINGS.overlayDetectedWindowClickCopy,
		trayClickCaptures:
			typeof input.trayClickCaptures === "boolean"
				? input.trayClickCaptures
				: DEFAULT_APP_SETTINGS.trayClickCaptures,
		overlayStyledCopy:
			typeof input.overlayStyledCopy === "boolean"
				? input.overlayStyledCopy
				: DEFAULT_APP_SETTINGS.overlayStyledCopy,
		showEditorMenuEntry:
			typeof input.showEditorMenuEntry === "boolean"
				? input.showEditorMenuEntry
				: DEFAULT_APP_SETTINGS.showEditorMenuEntry,
		installationId: isInstallationId(input.installationId)
			? input.installationId.toLowerCase()
			: DEFAULT_APP_SETTINGS.installationId,
		shortcuts: normalizeShortcuts(input.shortcuts),
		updateNotifiedVersion:
			typeof input.updateNotifiedVersion === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(input.updateNotifiedVersion)
				? input.updateNotifiedVersion
				: null,
	};
}

/**
 * Copies top-level keys this build's schema doesn't define from `raw` onto
 * `settings`. A build that predates a key (say, one added by a newer line)
 * must not silently erase it on the next persist.
 */
function preserveUnknownKeys(raw: unknown, settings: AppSettings): AppSettings {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return settings;
	const known = new Set(Object.keys(DEFAULT_APP_SETTINGS));
	const extras: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!known.has(key)) extras[key] = value;
	}
	return Object.keys(extras).length > 0 ? (Object.assign(extras, settings) as AppSettings) : settings;
}

export async function readAppSettings(directory: string): Promise<AppSettings> {
	try {
		const raw = await readFile(path.join(directory, "settings.json"), "utf8");
		const parsed: unknown = JSON.parse(raw);
		return preserveUnknownKeys(parsed, normalizeAppSettings(parsed));
	} catch {
		return { ...DEFAULT_APP_SETTINGS };
	}
}

export async function writeAppSettings(directory: string, settings: AppSettings) {
	const target = path.join(directory, "settings.json");
	const temporary = `${target}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
	await rename(temporary, target);
}
