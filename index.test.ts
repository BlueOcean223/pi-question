import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import askUserQuestion from "./index.ts";
import type { AskResult } from "./types.ts";

/** Every theme call returns its text argument unstyled. */
const plainTheme = new Proxy(
	{},
	{ get: () => (...args: unknown[]) => args[args.length - 1] },
) as unknown as Theme;

function registerTool(): ToolDefinition {
	let registered: ToolDefinition | undefined;
	const pi = {
		registerTool(tool: ToolDefinition) {
			registered = tool;
		},
		on() {},
		events: { emit() {} },
		getActiveTools: () => [],
		setActiveTools() {},
	} as unknown as ExtensionAPI;
	askUserQuestion(pi);
	if (!registered) throw new Error("ask_user_question was not registered");
	return registered;
}

describe("ask_user_question tool", () => {
	const shot = join(import.meta.dirname, "public", "single-select.png");

	test("non-vision model still receives image blocks, omits stale prose, flags details, and warns in renderResult", async () => {
		const tool = registerTool();
		const params = {
			questions: [
				{
					header: "Layout",
					question: "Which layout?",
					options: [{ label: "A" }, { label: "B" }],
				},
			],
		};

		const ctx = {
			mode: "tui",
			cwd: import.meta.dirname,
			model: { id: "deepseek-reasoner", input: ["text"] },
			isProjectTrusted: () => true,
			ui: {
				notify() {},
				setWorkingVisible() {},
				custom: async () =>
					({
						questions: [
							{
								header: "Layout",
								question: "Which layout?",
								options: [{ label: "A" }, { label: "B" }],
								multiSelect: false,
							},
						],
						answers: [
							{
								header: "Layout",
								question: "Which layout?",
								labels: ["A"],
								customLabels: [],
								attachments: [shot],
							},
						],
						outcome: "answered",
					}) satisfies AskResult,
			},
		} as unknown as ExtensionToolContext;

		const toolResult = await tool.execute("call-1", params, undefined, undefined, ctx);
		const textBlock = toolResult.content.find((b) => b.type === "text");
		const imageBlocks = toolResult.content.filter((b) => b.type === "image");

		expect(imageBlocks).toHaveLength(1);
		expect(textBlock?.type === "text" && textBlock.text).not.toContain("cannot read images");
		expect((toolResult.details as AskResult).imageUnsupportedByModel).toBe("deepseek-reasoner");

		// Both collapsed and expanded views show the non-vision model warning.
		for (const expanded of [false, true]) {
			const rendered = tool.renderResult!(
				toolResult,
				{ expanded, isPartial: false },
				plainTheme,
				{ lastComponent: undefined } as never,
			);
			expect(rendered.render(120).join("\n")).toContain(
				"[deepseek-reasoner does not support images; it saw a placeholder instead]",
			);
		}
	});

	test("vision model sets no imageUnsupportedByModel flag or warning", async () => {
		const tool = registerTool();
		const params = {
			questions: [
				{
					header: "Layout",
					question: "Which layout?",
					options: [{ label: "A" }, { label: "B" }],
				},
			],
		};

		const ctx = {
			mode: "tui",
			cwd: import.meta.dirname,
			model: { id: "claude-sonnet", input: ["text", "image"] },
			isProjectTrusted: () => true,
			ui: {
				notify() {},
				setWorkingVisible() {},
				custom: async () =>
					({
						questions: [
							{
								header: "Layout",
								question: "Which layout?",
								options: [{ label: "A" }, { label: "B" }],
								multiSelect: false,
							},
						],
						answers: [
							{
								header: "Layout",
								question: "Which layout?",
								labels: ["A"],
								customLabels: [],
								attachments: [shot],
							},
						],
						outcome: "answered",
					}) satisfies AskResult,
			},
		} as unknown as ExtensionToolContext;

		const toolResult = await tool.execute("call-2", params, undefined, undefined, ctx);
		expect(toolResult.content.filter((b) => b.type === "image")).toHaveLength(1);
		expect((toolResult.details as AskResult).imageUnsupportedByModel).toBeUndefined();

		const rendered = tool.renderResult!(
			toolResult,
			{ expanded: false, isPartial: false },
			plainTheme,
			{ lastComponent: undefined } as never,
		);
		expect(rendered.render(120).join("\n")).not.toContain("does not support images");
	});

	test("renderCall guards partial or malformed streaming args and reuses lastComponent", () => {
		const tool = registerTool();
		const ctx = { lastComponent: undefined } as { lastComponent: unknown };

		// Malformed / streaming partial args never throw
		const first = tool.renderCall!(undefined as never, plainTheme, ctx as never);
		expect(first.render(80).join("\n")).toContain("0 questions");

		ctx.lastComponent = first;
		const second = tool.renderCall!(
			{ questions: [null, { header: 42 }, { header: "Auth" }] } as never,
			plainTheme,
			ctx as never,
		);
		expect(second).toBe(first);
		expect(second.render(80).join("\n").trimEnd()).toBe("ask 3 questions (Q1, Q2, Auth)");
	});

	test("renderResult reuses lastComponent across renders", () => {
		const tool = registerTool();
		const existing = new Text("stale", 0, 0);
		const result = {
			content: [{ type: "text" as const, text: "done" }],
			details: {
				questions: [{ header: "Pick", question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: false }],
				answers: [{ header: "Pick", question: "Which?", labels: ["A"], customLabels: [] }],
				outcome: "answered" as const,
			},
		};
		const returned = tool.renderResult!(
			result,
			{ expanded: false, isPartial: false },
			plainTheme,
			{ lastComponent: existing } as never,
		);
		expect(returned).toBe(existing);
		expect(returned.render(80).join("\n").trimEnd()).toBe("✓ Pick: A");
	});
});
