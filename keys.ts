/**
 * Key matching for the dialog, resolved through Pi's keybinding manager rather
 * than hardcoded to the default keys.
 *
 * Hardcoding `enter` and `escape` breaks anyone who has remapped them. The
 * sharpest case: a chat-style configuration folds `enter` into
 * `tui.input.newLine` and moves submit to `ctrl+enter`. Matching only
 * `tui.select.confirm` would leave such a user with no working confirm key
 * anywhere in the dialog, so `confirm` accepts either name.
 *
 * Whichever the configuration, `newline` must be tested before `confirm` while
 * editing, so a key bound to both inserts a line instead of submitting.
 */

import { Key, matchesKey } from "@earendil-works/pi-tui";

/** The subset of Pi's KeybindingsManager the dialog needs. */
export interface KeybindingMatcher {
	matches(data: string, id: string): boolean;
	getKeys?(id: string): readonly string[];
}

export interface KeymapOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
}

/** Windows and WSL share the Alt+V paste-image fallback (pi #11765). */
export function useWindowsKeybindings(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return platform === "win32" || (platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP));
}

function defaultPasteKeys(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): readonly string[] {
	return useWindowsKeybindings(platform, env) ? ["alt+v", "ctrl+v"] : ["ctrl+v"];
}

/** Collapse/expand the dialog to read the transcript behind it. */
export const COLLAPSE_KEY = "ctrl+]";

export interface Keymap {
	up(data: string): boolean;
	down(data: string): boolean;
	firstRow(data: string): boolean;
	lastRow(data: string): boolean;
	nextTab(data: string): boolean;
	prevTab(data: string): boolean;
	/**
	 * Tab / Shift+Tab only. While a field is being edited the arrows move the
	 * cursor, as they do in Claude Code's question dialog, so only Tab switches.
	 */
	nextTabFromField(data: string): boolean;
	prevTabFromField(data: string): boolean;
	/** Only meaningful outside the inline editor; test `newline` first inside it. */
	confirm(data: string): boolean;
	newline(data: string): boolean;
	cancel(data: string): boolean;
	externalEditor(data: string): boolean;
	/** Attach a clipboard image, falling back to pasting clipboard text. */
	pasteImage(data: string): boolean;
	space(data: string): boolean;
	collapse(data: string): boolean;
}

export function createKeymap(kb: KeybindingMatcher | undefined, options?: KeymapOptions): Keymap {
	// Pi always supplies the manager. The duck-typed check, rather than a
	// truthiness test, is what keeps a host that passes a partial object from
	// throwing on every single keystroke instead of falling back to defaults.
	const resolver = typeof kb?.matches === "function" ? kb : undefined;
	const bound = (id: string, fallback: string | readonly string[]) => {
		const defaults = typeof fallback === "string" ? [fallback] : fallback;
		return (data: string) =>
			resolver
				? resolver.matches(data, id)
				: defaults.some((spec) => matchesKey(data, spec as Parameters<typeof matchesKey>[1]));
	};

	const selectUp = bound("tui.select.up", "up");
	const selectDown = bound("tui.select.down", "down");
	const pageUp = bound("tui.select.pageUp", "pageup");
	const pageDown = bound("tui.select.pageDown", "pagedown");
	const selectConfirm = bound("tui.select.confirm", "enter");
	const inputSubmit = bound("tui.input.submit", "enter");

	return {
		up: selectUp,
		down: selectDown,
		firstRow: (d) => matchesKey(d, Key.home) || pageUp(d),
		lastRow: (d) => matchesKey(d, Key.end) || pageDown(d),
		// Tab and the horizontal arrows switch questions. Neither has a keybinding
		// id in the select context — `tui.input.tab` is autocompletion, not this.
		nextTab: (d) => matchesKey(d, Key.tab) || matchesKey(d, Key.right),
		prevTab: (d) => matchesKey(d, Key.shift("tab")) || matchesKey(d, Key.left),
		nextTabFromField: (d) => matchesKey(d, Key.tab),
		prevTabFromField: (d) => matchesKey(d, Key.shift("tab")),
		confirm: (d) => selectConfirm(d) || inputSubmit(d),
		newline: bound("tui.input.newLine", "shift+enter"),
		cancel: bound("tui.select.cancel", "escape"),
		externalEditor: bound("app.editor.external", "ctrl+g"),
		pasteImage: bound("app.clipboard.pasteImage", defaultPasteKeys(options?.platform, options?.env)),
		space: (d) => matchesKey(d, Key.space),
		collapse: (d) => matchesKey(d, COLLAPSE_KEY),
	};
}

const KEY_LABELS: Record<string, string> = {
	esc: "Esc",
	escape: "Esc",
	enter: "Enter",
	return: "Enter",
	tab: "Tab",
	space: "Space",
	backspace: "Backspace",
	delete: "Del",
	insert: "Ins",
	home: "Home",
	end: "End",
	pageup: "PgUp",
	pagedown: "PgDn",
	up: "↑",
	down: "↓",
	left: "←",
	right: "→",
};

/** Pretty-print a key spec for the hint row: `ctrl+]` -> `Ctrl+]`, `escape` -> `Esc`. */
export function formatKeySpec(spec: string): string {
	const parts = spec.endsWith("++") ? [...spec.slice(0, -2).split("+"), "+"] : spec.split("+");
	return parts
		.map((part) => {
			const named = KEY_LABELS[part.toLowerCase()];
			if (named) return named;
			return part.length <= 1 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
		})
		.join("+");
}

export interface KeyLabels {
	move: string;
	confirm: string;
	saveEdit: string;
	newline: string;
	cancel: string;
	externalEditor: string;
	pasteImage: string;
}

/** Resolve display labels for the dialog's hint bar from Pi's active keybindings. */
export function keyLabels(kb: KeybindingMatcher | undefined, options?: KeymapOptions): KeyLabels {
	const getKeys = typeof kb?.getKeys === "function" ? (id: string) => kb.getKeys!(id) : undefined;
	const keysOf = (id: string, fallback: readonly string[]): readonly string[] => {
		const bound = getKeys?.(id);
		return bound && bound.length > 0 ? bound : fallback;
	};
	const first = (id: string, fallback: readonly string[]) => formatKeySpec(keysOf(id, fallback)[0]!);

	const pasteDefaults = defaultPasteKeys(options?.platform, options?.env);
	const selectConfirmKeys = getKeys ? getKeys("tui.select.confirm") : [];
	const inputSubmitKeys = getKeys ? getKeys("tui.input.submit") : [];
	const newLineKeys = keysOf("tui.input.newLine", ["shift+enter"]);

	const confirmSpec = selectConfirmKeys[0] ?? inputSubmitKeys[0] ?? "enter";
	// While editing, `newline` is checked before `confirm`, so prefer a submit/confirm
	// key not shadowed by `newline` (e.g. Enter=newline, Ctrl+Enter=submit).
	const newLineSet = new Set(newLineKeys.map((k) => k.toLowerCase()));
	const editCandidates = [...inputSubmitKeys, ...selectConfirmKeys];
	const saveEditSpec =
		editCandidates.find((k) => !newLineSet.has(k.toLowerCase())) ?? editCandidates[0] ?? "enter";

	const up = first("tui.select.up", ["up"]);
	const down = first("tui.select.down", ["down"]);
	return {
		move: up === "↑" && down === "↓" ? "↑↓" : `${up}/${down}`,
		confirm: formatKeySpec(confirmSpec),
		saveEdit: formatKeySpec(saveEditSpec),
		newline: formatKeySpec(newLineKeys[0]!),
		cancel: first("tui.select.cancel", ["escape"]),
		externalEditor: first("app.editor.external", ["ctrl+g"]),
		pasteImage: first("app.clipboard.pasteImage", pasteDefaults),
	};
}
