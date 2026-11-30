/**
 * The dialog driven the way Pi drives it: raw key strings in, rendered lines
 * and the final AskResult out. No terminal is involved — the TUI and theme are
 * stubs, and idle timing runs on fake timers.
 */

import { afterEach, describe, expect, jest, test } from "bun:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isFocusable, type TUI } from "@earendil-works/pi-tui";
import { createDialog, type DialogComponent, type DialogDeps } from "./dialog.ts";
import type { KeybindingMatcher } from "./keys.ts";
import type { AskResult, Question } from "./types.ts";

const KEY = {
	enter: "\r",
	esc: "\x1b",
	tab: "\t",
	left: "\x1b[D",
	right: "\x1b[C",
	collapse: "\x1d", // Ctrl+]
};

/** Every theme call returns its text argument unstyled. */
const plainTheme = new Proxy(
	{},
	{ get: () => (...args: unknown[]) => args[args.length - 1] },
) as unknown as Theme;

function makeTui(rows = 40, columns = 100) {
	const terminal = { rows, columns };
	return {
		terminal,
		tui: { requestRender() {}, terminal } as unknown as TUI,
	};
}

function question(text: string, header: string, labels = ["A", "B"]): Question {
	return { header, question: text, options: labels.map((label) => ({ label })), multiSelect: false };
}

const ONE = [question("Which one?", "Pick")];
const TWO = [question("Which one?", "Pick"), question("And then?", "Then")];

let open: DialogComponent | undefined;

function openDialog(
	questions: Question[],
	extra: Partial<DialogDeps> & { kb?: KeybindingMatcher; rows?: number; columns?: number } = {},
) {
	const { kb, rows, columns, ...deps } = extra;
	const { terminal, tui } = makeTui(rows, columns);
	let result: AskResult | undefined;
	const component = createDialog({
		questions,
		cwd: "/tmp",
		externalEditorCommand: () => undefined,
		notify() {},
		...deps,
	})(tui, plainTheme, kb, (r) => {
		result = r;
	});
	open = component;
	return {
		component,
		terminal,
		press(...keys: string[]) {
			for (const key of keys) component.handleInput(key);
		},
		type(text: string) {
			for (const ch of text) component.handleInput(ch);
		},
		screen: (width = 100) => component.render(width).join("\n"),
		get result() {
			return result;
		},
	};
}

afterEach(() => {
	open?.dispose();
	open = undefined;
	jest.useRealTimers();
});

describe("single question", () => {
	test("a digit picks the option and submits", () => {
		const d = openDialog(ONE);
		d.press("2");
		expect(d.result?.outcome).toBe("answered");
		expect(d.result?.answers[0]).toMatchObject({ labels: ["B"], customLabels: [] });
	});

	test("typing on the free-text row answers in the user's words", () => {
		const d = openDialog(ONE);
		d.press("3"); // options take 1-2, the free-text row is 3
		d.type("check the schema first");
		expect(d.result).toBeUndefined();
		d.press(KEY.enter);
		expect(d.result?.outcome).toBe("answered");
		expect(d.result?.answers[0]).toMatchObject({
			labels: ["check the schema first"],
			customLabels: ["check the schema first"],
		});
	});

	test("Chat about this ends the dialog as chat, not as an answer", () => {
		const d = openDialog(ONE);
		d.press("5"); // free text 3, Skip 4, Chat 5
		expect(d.result?.outcome).toBe("chat");
	});

	test("Esc cancels", () => {
		const d = openDialog(ONE);
		d.press(KEY.esc);
		expect(d.result).toEqual({ questions: ONE, answers: [], outcome: "cancelled" });
	});
});

describe("several questions", () => {
	test("on the free-text row the arrows move the cursor; only Tab switches questions", () => {
		const d = openDialog(TWO);
		d.press("3"); // the free-text row
		d.type("ac");
		d.press(KEY.left);
		d.type("b");
		d.press(KEY.right, KEY.right); // switched tabs twice before
		d.press(KEY.tab, "1", KEY.enter);
		expect(d.result?.answers.map((a) => a.labels)).toEqual([["abc"], ["A"]]);
	});

	test("a pick moves on instead of submitting, and Submit sends a partial set", () => {
		const d = openDialog(TWO);
		d.press("1");
		expect(d.result).toBeUndefined();
		d.press(KEY.tab, KEY.enter); // past the unanswered question to the Submit tab
		expect(d.result?.outcome).toBe("answered");
		expect(d.result?.answers.map((a) => a.labels)).toEqual([["A"], []]);
	});
});

describe("idle auto-submit", () => {
	test("waits indefinitely when no timeout is configured", () => {
		jest.useFakeTimers();
		const d = openDialog(TWO);
		jest.advanceTimersByTime(24 * 60 * 60 * 1000);
		expect(d.result).toBeUndefined();
		expect(d.screen()).not.toContain("auto-submit");
	});

	test("submits what is selected after the configured idle and records the duration", () => {
		jest.useFakeTimers();
		const d = openDialog(TWO, { afkTimeoutMs: 90_000 });
		d.press("1");
		jest.advanceTimersByTime(89_000);
		expect(d.result).toBeUndefined();
		jest.advanceTimersByTime(1_000);
		expect(d.result?.outcome).toBe("afk");
		expect(d.result?.afkTimeoutMs).toBe(90_000);
		expect(d.result?.answers.map((a) => a.labels)).toEqual([["A"], []]);
	});

	test("a keypress restarts the idle clock", () => {
		jest.useFakeTimers();
		const d = openDialog(TWO, { afkTimeoutMs: 60_000 });
		jest.advanceTimersByTime(50_000);
		d.press("1");
		jest.advanceTimersByTime(50_000);
		expect(d.result).toBeUndefined();
	});

	test("the last stretch counts down in the hint row", () => {
		jest.useFakeTimers();
		const d = openDialog(TWO, { afkTimeoutMs: 60_000 });
		expect(d.screen()).not.toContain("auto-submit");
		jest.advanceTimersByTime(45_000);
		expect(d.screen()).toContain("auto-submit 15s");
	});

	test("a timeout shorter than the countdown counts down from the start", () => {
		jest.useFakeTimers();
		const d = openDialog(TWO, { afkTimeoutMs: 5_000 });
		expect(d.screen()).toContain("auto-submit 5s");
	});

	test("a collapsed dialog does not run out behind the user", () => {
		jest.useFakeTimers();
		const d = openDialog(TWO, { afkTimeoutMs: 60_000 });
		d.press(KEY.collapse);
		jest.advanceTimersByTime(10 * 60_000);
		expect(d.result).toBeUndefined();
		d.press(KEY.collapse);
		jest.advanceTimersByTime(60_000);
		expect(d.result?.outcome).toBe("afk");
	});
});

describe("render cache and invalidation", () => {
	test("recomputes layout when rendered at a new width or changed terminal height", () => {
		const tall = [
			question("Which option should we pick?", "Pick", ["Option A", "Option B", "Option C", "Option D"]),
		];
		const d = openDialog(tall, { rows: 40 });

		const wide = d.component.render(100);
		const narrow = d.component.render(60);
		expect(wide[0]).toBe("─".repeat(100));
		expect(narrow[0]).toBe("─".repeat(60));

		// Shrinking terminal rows must re-clip the body rather than return cached tall lines.
		const beforeShrink = d.component.render(100);
		d.terminal.rows = 16;
		const afterShrink = d.component.render(100);
		expect(afterShrink.length).toBeLessThan(beforeShrink.length);
		expect(afterShrink.join("\n")).toContain("more");
	});

	test("invalidate() clears mdCache and refreshes the markdown theme", () => {
		try {
			initTheme("dark");
			const d = openDialog([question("Use `foo` or `bar`?", "Pick")]);
			const darkLine = d.component.render(100).find((line) => line.includes("foo"));
			expect(darkLine).toBeDefined();

			// Switching themes without invalidate() keeps cached markdown colors.
			initTheme("light");
			d.press("\x1b[B"); // moves cursor (clears cachedLines) but leaves mdCache warm
			const stillDarkLine = d.component.render(100).find((line) => line.includes("foo"));
			expect(stillDarkLine).toBe(darkLine);

			// invalidate() drops mdCache and refreshes mdTheme so light colors appear immediately.
			d.component.invalidate();
			const lightLine = d.component.render(100).find((line) => line.includes("foo"));
			expect(lightLine).toBeDefined();
			expect(lightLine).not.toBe(darkLine);
		} finally {
			initTheme();
		}
	});
});

describe("dynamic keybinding hints", () => {
	test("renders remapped keys in question, editing, submit, and collapsed views", () => {
		const specs: Record<string, string[]> = {
			"tui.select.up": ["k"],
			"tui.select.down": ["j"],
			"tui.select.confirm": ["enter"],
			"tui.input.submit": ["ctrl+enter"],
			"tui.input.newLine": ["enter"],
			"tui.select.cancel": ["ctrl+q"],
			"app.editor.external": ["ctrl+e"],
			"app.clipboard.pasteImage": ["alt+v", "ctrl+v"],
		};
		const kb: KeybindingMatcher = {
			matches: () => false,
			getKeys: (id) => specs[id] ?? [],
		};
		const d = openDialog(TWO, { kb });

		const normal = d.screen();
		expect(normal).toContain("K/J move");
		expect(normal).toContain("Ctrl+Q cancel");

		// Open inline editor (row 3 is free-text)
		d.press("3");
		const editing = d.screen();
		expect(editing).toContain("Ctrl+Enter save");
		expect(editing).toContain("Enter line");
		expect(editing).toContain("Alt+V image");
		expect(editing).toContain("Ctrl+E editor");
		expect(editing).toContain("Ctrl+Q back");
		expect(editing).toContain("K/J move away");

		// Collapse banner uses the remapped cancel key too
		d.press(KEY.collapse);
		expect(d.screen()).toContain("Ctrl+Q to cancel");

		// Reopen, leave editing via Tab to Q2 and Tab again to Submit tab
		d.press(KEY.collapse, KEY.tab, KEY.tab);
		const submit = d.screen();
		expect(submit).toContain("Enter submit");
		expect(submit).toContain("Ctrl+Q cancel");
	});
});

describe("fullscreen viewport input and Focusable", () => {
	test("capturesViewportInput tracks collapsed state", () => {
		const d = openDialog(ONE);
		expect(d.component.capturesViewportInput).toBe(true);
		d.press(KEY.collapse);
		expect(d.component.capturesViewportInput).toBe(false);
		d.press(KEY.collapse);
		expect(d.component.capturesViewportInput).toBe(true);
	});

	test("implements Focusable and gates CURSOR_MARKER on focused", () => {
		const d = openDialog(ONE);
		expect(isFocusable(d.component)).toBe(true);
		d.press("3"); // enter free-text editing

		// Focused by default: emits CURSOR_MARKER.
		expect(d.screen()).toContain(CURSOR_MARKER);

		// Losing focus invalidates render cache and suppresses CURSOR_MARKER.
		d.component.focused = false;
		expect(d.screen()).not.toContain(CURSOR_MARKER);

		// Regaining focus restores CURSOR_MARKER.
		d.component.focused = true;
		expect(d.screen()).toContain(CURSOR_MARKER);
	});
});
