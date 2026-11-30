import { describe, expect, test } from "bun:test";
import { CURSOR_MARKER, renderFakeCursor } from "@earendil-works/pi-tui";
import { type EditorLifecycle, editExternally, renderInlineBuffer } from "./text-input.ts";

describe("renderInlineBuffer", () => {
	test("wraps the cursor cell with renderFakeCursor and emits CURSOR_MARKER when focused", () => {
		const lines = renderInlineBuffer({
			buffer: "abc",
			cursorOffset: 1,
			focused: true,
			hardwareCursor: true,
			prefix: "> ",
			continuationPrefix: "  ",
			contentWidth: 20,
		});
		expect(lines).toEqual([`> a${CURSOR_MARKER}${renderFakeCursor("b")}c`]);
	});

	test("omits CURSOR_MARKER while keeping the fake cursor when hardwareCursor is false", () => {
		const lines = renderInlineBuffer({
			buffer: "abc",
			cursorOffset: 1,
			focused: true,
			hardwareCursor: false,
			prefix: "> ",
			continuationPrefix: "  ",
			contentWidth: 20,
		});
		expect(lines).toEqual([`> a${renderFakeCursor("b")}c`]);
		expect(lines[0]).not.toContain(CURSOR_MARKER);
	});

	test("draws plain text with no cursor markers when unfocused", () => {
		const lines = renderInlineBuffer({
			buffer: "abc",
			cursorOffset: 1,
			focused: false,
			prefix: "> ",
			continuationPrefix: "  ",
			contentWidth: 20,
		});
		expect(lines).toEqual(["> abc"]);
	});
});

describe("editExternally", () => {
	test("strips a leading UTF-8 BOM and trailing newline saved by the editor", async () => {
		const events: string[] = [];
		const lifecycle: EditorLifecycle = {
			stop: () => events.push("stop"),
			start: () => events.push("start"),
			requestRender: (force) => events.push(`render:${String(force)}`),
		};
		// Run a tiny node script as the "external editor" that writes a UTF-8 BOM + CRLF.
		const script = "require('fs').writeFileSync(process.argv[1],'\\uFEFFedited\\r\\n','utf8')";
		const result = await editExternally(lifecycle, `${process.execPath} -e ${script}`, "initial");
		expect(result).toBe("edited");
		expect(events).toEqual(["stop", "start", "render:true"]);
	});
});
