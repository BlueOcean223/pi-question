import { describe, expect, test } from "bun:test";
import {
	createKeymap,
	formatKeySpec,
	type KeybindingMatcher,
	keyLabels,
	useWindowsKeybindings,
} from "./keys.ts";

/** Stands in for Pi's keybinding manager: an id -> key-data table. */
function manager(bindings: Record<string, string[]>, specs?: Record<string, string[]>): KeybindingMatcher {
	return {
		matches: (data, id) => (bindings[id] ?? []).includes(data),
		...(specs ? { getKeys: (id: string) => specs[id] ?? [] } : {}),
	};
}

const ENTER = "\r";
const CTRL_ENTER = "\x1b[13;5u";
const CTRL_V = "\x16";
const ALT_V = "\x1bv";

describe("createKeymap", () => {
	test("confirm follows the select binding", () => {
		const keys = createKeymap(manager({ "tui.select.confirm": [ENTER] }));
		expect(keys.confirm(ENTER)).toBe(true);
	});

	test("confirm also follows the input submit binding", () => {
		// A chat-style configuration folds enter into newLine and moves submit
		// elsewhere. Matching only tui.select.confirm would leave no confirm key.
		const keys = createKeymap(
			manager({ "tui.input.newLine": [ENTER], "tui.input.submit": [CTRL_ENTER], "tui.select.confirm": [] }),
		);
		expect(keys.confirm(CTRL_ENTER)).toBe(true);
		expect(keys.newline(ENTER)).toBe(true);
	});

	test("a key bound to both is reported by both — the caller tests newline first", () => {
		const keys = createKeymap(manager({ "tui.select.confirm": [ENTER], "tui.input.newLine": [ENTER] }));
		expect(keys.newline(ENTER)).toBe(true);
		expect(keys.confirm(ENTER)).toBe(true);
	});

	test("a remapped cancel is honored and the default is not", () => {
		const keys = createKeymap(manager({ "tui.select.cancel": ["\x11"] }));
		expect(keys.cancel("\x11")).toBe(true);
		expect(keys.cancel("\x1b")).toBe(false);
	});

	test("up and down follow the select bindings", () => {
		const keys = createKeymap(manager({ "tui.select.up": ["k"], "tui.select.down": ["j"] }));
		expect(keys.up("k")).toBe(true);
		expect(keys.down("j")).toBe(true);
		expect(keys.up("j")).toBe(false);
	});

	test("falls back to the default keys when no manager is supplied", () => {
		const keys = createKeymap(undefined);
		expect(keys.confirm(ENTER)).toBe(true);
		expect(keys.cancel("\x1b")).toBe(true);
	});

	test("no-manager pasteImage accepts Alt+V on Windows and WSL, and Ctrl+V everywhere", () => {
		const winKeys = createKeymap(undefined, { platform: "win32", env: {} });
		expect(winKeys.pasteImage(ALT_V)).toBe(true);
		expect(winKeys.pasteImage(CTRL_V)).toBe(true);

		const wslKeys = createKeymap(undefined, { platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } });
		expect(wslKeys.pasteImage(ALT_V)).toBe(true);
		expect(wslKeys.pasteImage(CTRL_V)).toBe(true);

		const macKeys = createKeymap(undefined, { platform: "darwin", env: {} });
		expect(macKeys.pasteImage(CTRL_V)).toBe(true);
		expect(macKeys.pasteImage(ALT_V)).toBe(false);
	});

	test("tab navigation is matched directly — it has no keybinding id", () => {
		const keys = createKeymap(manager({}));
		expect(keys.nextTab("\t")).toBe(true);
		expect(keys.prevTab("\x1b[Z")).toBe(true);
	});

	test("the paste key follows Pi's own image-paste binding", () => {
		const keys = createKeymap(manager({ "app.clipboard.pasteImage": ["\x16"] }));
		expect(keys.pasteImage("\x16")).toBe(true);
		expect(keys.pasteImage("\x07")).toBe(false);
	});

	test("collapse is the fixed shortcut, regardless of the manager", () => {
		const keys = createKeymap(manager({}));
		expect(keys.collapse("\x1d")).toBe(true);
		expect(keys.collapse("\t")).toBe(false);
	});
});

describe("useWindowsKeybindings", () => {
	test("true on win32 and on Linux under WSL", () => {
		expect(useWindowsKeybindings("win32", {})).toBe(true);
		expect(useWindowsKeybindings("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
		expect(useWindowsKeybindings("linux", { WSL_INTEROP: "/run/WSL/1_interop" })).toBe(true);
		expect(useWindowsKeybindings("linux", {})).toBe(false);
		expect(useWindowsKeybindings("darwin", { WSL_DISTRO_NAME: "ignored" })).toBe(false);
	});
});

describe("formatKeySpec", () => {
	test("capitalizes each part and normalizes special key names for the hint row", () => {
		expect(formatKeySpec("ctrl+]")).toBe("Ctrl+]");
		expect(formatKeySpec("alt+o")).toBe("Alt+O");
		expect(formatKeySpec("ctrl+v")).toBe("Ctrl+V");
		expect(formatKeySpec("alt+v")).toBe("Alt+V");
		expect(formatKeySpec("escape")).toBe("Esc");
		expect(formatKeySpec("esc")).toBe("Esc");
		expect(formatKeySpec("return")).toBe("Enter");
		expect(formatKeySpec("enter")).toBe("Enter");
		expect(formatKeySpec("shift+return")).toBe("Shift+Enter");
		expect(formatKeySpec("shift+enter")).toBe("Shift+Enter");
		expect(formatKeySpec("up")).toBe("↑");
		expect(formatKeySpec("down")).toBe("↓");
		expect(formatKeySpec("ctrl++")).toBe("Ctrl++");
	});
});

describe("keyLabels", () => {
	test("falls back to standard defaults and Alt+V on Windows/WSL when no manager is supplied", () => {
		expect(keyLabels(undefined, { platform: "darwin", env: {} })).toEqual({
			move: "↑↓",
			confirm: "Enter",
			saveEdit: "Enter",
			newline: "Shift+Enter",
			cancel: "Esc",
			externalEditor: "Ctrl+G",
			pasteImage: "Ctrl+V",
		});
		expect(keyLabels(undefined, { platform: "win32", env: {} }).pasteImage).toBe("Alt+V");
		expect(keyLabels(undefined, { platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } }).pasteImage).toBe("Alt+V");
	});

	test("reflects remapped keys from getKeys", () => {
		const kb = manager(
			{},
			{
				"tui.select.up": ["k"],
				"tui.select.down": ["j"],
				"tui.select.confirm": ["enter"],
				"tui.input.submit": ["ctrl+enter"],
				"tui.input.newLine": ["enter"],
				"tui.select.cancel": ["ctrl+q"],
				"app.editor.external": ["ctrl+e"],
				"app.clipboard.pasteImage": ["alt+v", "ctrl+v"],
			},
		);
		expect(keyLabels(kb)).toEqual({
			move: "K/J",
			confirm: "Enter",
			saveEdit: "Ctrl+Enter",
			newline: "Enter",
			cancel: "Ctrl+Q",
			externalEditor: "Ctrl+E",
			pasteImage: "Alt+V",
		});
	});
});

describe("switching questions from inside a field", () => {
	test("only Tab and Shift+Tab: the arrows belong to the cursor", () => {
		const keys = createKeymap(undefined);
		expect(keys.nextTabFromField("\t")).toBe(true);
		expect(keys.prevTabFromField("\x1b[Z")).toBe(true);
		expect(keys.nextTabFromField("\x1b[C")).toBe(false);
		expect(keys.prevTabFromField("\x1b[D")).toBe(false);
		// Outside a field the arrows still switch.
		expect(keys.nextTab("\x1b[C")).toBe(true);
	});
});
