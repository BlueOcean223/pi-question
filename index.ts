/**
 * pi-question — AskUserQuestion tool for pi
 *
 * Registers `ask_user_question`: an interactive multiple-choice dialog the model
 * opens when it is blocked on a decision that is genuinely the user's, plus a
 * reconciler that hides the tool wherever that dialog cannot render.
 *
 * - Single question: option list; single-select submits on pick
 * - Multiple questions: tab bar (header chips) + Submit review page
 * - Number keys 1-9 select directly (full-width digits normalized)
 * - "Type about this" is an inline field: focus it and just start typing.
 *   Multi-line, paste-aware, Ctrl+G opens the configured external editor
 * - Ctrl+V attaches a clipboard image, and any image path in an answer comes
 *   back to the model as an image block beside the text
 * - Skip: leave a question unanswered and continue (partial submit allowed)
 * - multiSelect: Space/Enter toggle, explicit Next/Submit button confirms
 * - "Chat about this": ends the dialog asking the model to clarify instead;
 *   a rule sets it apart from the option and action rows above it
 * - Option previews: side-by-side layout, markdown-rendered; no free-text row
 *   there — `n` notes are the escape hatch while comparing options
 * - Ctrl+] collapses the dialog to one line so the transcript is readable
 * - Answers keyed by full question text; notes/preview echoed as annotations
 * - Waits for an answer by default; PI_QUESTION_AFK_TIMEOUT opts into an idle
 *   auto-submit of whatever is selected so far
 * - Reports pi as blocked while it waits: to the terminal through pi's program
 *   status, and to herdr
 * - Keys resolve through Pi's keybinding manager, so remaps are honored
 * - Stable layout: every tab padded to the tallest question's height, and the
 *   whole body bounded by the terminal so it never scrolls off the top
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { AFK_ENV, formatDuration, parseAfkTimeout } from "./afk.ts";
import { createDialog } from "./dialog.ts";
import { CANCEL_TEXT, formatAttachments, formatChatAboutThis, formatSubmitted, NOTES_ONLY } from "./format.ts";
import { attachmentLabel, collectImages } from "./images.ts";
import { PROMPT_GUIDELINES, PROMPT_SNIPPET, TOOL_DESCRIPTION } from "./prompt.ts";
import { registerReconciler, TOOL_NAME } from "./reconcile.ts";
import { AskParams, type AskResult, type Question } from "./types.ts";
import { validateQuestions } from "./validate.ts";

/**
 * herdr, a terminal workspace for agents, marks a pane as waiting on its user
 * from this event; with no listener the emit does nothing. Its Pi integration
 * does not read Pi's own prompt events, so a dialog that does not announce
 * itself shows as "working" for as long as nobody answers it.
 */
const BLOCKED_EVENT = "herdr:blocked";

/**
 * What pi tells the terminal it is waiting for (program status, OSC 7501).
 *
 * pi keeps prompts and model output out of these reports. The headers and the
 * question text are model output, so the message only counts the questions.
 */
function blockedMessage(count: number): string {
	return count === 1 ? "Waiting for an answer to 1 question" : `Waiting for answers to ${count} questions`;
}

/** A bad value is reported once per process, not on every question. */
let afkConfigWarned = false;

function errorResult(message: string, questions: Question[] = []) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { questions, answers: [], outcome: "cancelled" } as AskResult,
	};
}

/**
 * Text, image blocks, and details for a dialog that ran.
 *
 * The images are read here rather than in the dialog so the person is never
 * kept waiting on a disk read and a rescale, and so the bytes stay out of
 * `details`, which is written to the session file verbatim.
 *
 * Valid image blocks are always attached even when the active model lacks image
 * input: Pi replaces image blocks with a placeholder per request and preserves
 * the real blocks in history if the user switches to a vision model later.
 */
async function buildToolResult(body: string, result: AskResult, model: ExtensionContext["model"]) {
	const sources = result.answers
		.filter((a) => a.attachments && a.attachments.length > 0)
		.map((a) => ({ question: a.question, paths: a.attachments ?? [] }));
	if (sources.length === 0) {
		return { content: [{ type: "text" as const, text: body }], details: result };
	}

	let collected: Awaited<ReturnType<typeof collectImages>>;
	try {
		collected = await collectImages(sources, {
			resizeOptions: model?.inputLimits?.images?.resize,
			maxImages: model?.inputLimits?.images?.maxPerMessage,
		});
	} catch (error) {
		// The answers are the thing that cost the user an interruption. Whatever
		// went wrong with the files, the words still go back.
		const reason = error instanceof Error ? error.message : String(error);
		return {
			content: [{ type: "text" as const, text: `${body}\n\nThe images the user attached could not be read (${reason}).` }],
			details: result,
		};
	}
	const tail = formatAttachments(collected.attached, collected.notes, result.questions.length > 1);
	const text = tail ? `${body}\n\n${tail}` : body;
	const details: AskResult =
		collected.blocks.length > 0 && model && !model.input.includes("image")
			? { ...result, imageUnsupportedByModel: model.id || "Current model" }
			: result;
	return { content: [{ type: "text" as const, text }, ...collected.blocks], details };
}

function reuseText(lastComponent: unknown): Text {
	const existing = lastComponent as Text | undefined;
	return typeof existing?.setText === "function" ? existing : new Text("", 0, 0);
}

export default function askUserQuestion(pi: ExtensionAPI) {
	pi.registerTool({
		name: TOOL_NAME,
		label: "Ask User Question",
		description: TOOL_DESCRIPTION,
		promptSnippet: PROMPT_SNIPPET,
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: AskParams,
		// Declared to the model, never callable from codemode scripts: a script
		// would get the answer as bare text, without the attached images, and
		// `codemode.mode: "only"` would otherwise hide the tool from the model.
		exposure: "model-only",
		// Asking changes nothing, so permission extensions that gate on these
		// hints do not ask the user to approve being asked.
		annotations: { readOnlyHint: true, openWorldHint: false },
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			// The reconciler normally strips the tool before the model ever sees it;
			// this stays as a one-turn backstop.
			if (ctx.mode !== "tui") {
				return errorResult("Error: UI not available (running in non-interactive mode)");
			}
			if (!params.questions || params.questions.length === 0) {
				return errorResult("Error: No questions provided");
			}
			const invalid = validateQuestions(params.questions);
			if (invalid) return errorResult(invalid);

			const questions: Question[] = params.questions.map((q, i) => ({
				header: (q.header || `Q${i + 1}`).slice(0, 12),
				question: q.question,
				options: q.options ?? [],
				multiSelect: q.multiSelect === true,
			}));

			const afk = parseAfkTimeout(process.env[AFK_ENV]);
			if (afk.error && !afkConfigWarned) {
				afkConfigWarned = true;
				ctx.ui.notify(afk.error, "warning");
			}

			// Hide the animated working spinner while the dialog is up. If the
			// dialog fills the screen the spinner row lands above the viewport,
			// and every 80ms animation frame then forces a full redraw that
			// clears the terminal scrollback — making wheel scrolling impossible.
			ctx.ui.setWorkingVisible(false);
			let result: AskResult;
			try {
				if (signal?.aborted) {
					result = { questions, answers: [], outcome: "cancelled" };
				} else {
					pi.events.emit(BLOCKED_EVENT, {
						active: true,
						label: `Question: ${questions.map((q) => q.header).join(", ")}`,
					});
					try {
						result = await ctx.ui.custom<AskResult>(
							createDialog({
								questions,
								signal,
								cwd: ctx.cwd,
								externalEditorCommand: () =>
									SettingsManager.create(ctx.cwd, undefined, {
										projectTrusted: ctx.isProjectTrusted(),
									}).getExternalEditorCommand() || undefined,
								notify: (message, type) => ctx.ui.notify(message, type),
								afkTimeoutMs: afk.timeoutMs,
							}),
							// `ui.custom()` also hosts loaders, so pi does not treat a custom
							// component as waiting on the user unless told. A pi without the
							// option ignores it.
							{ blocked: { kind: "question", message: blockedMessage(questions.length) } },
						);
					} finally {
						pi.events.emit(BLOCKED_EVENT, { active: false });
					}
				}
			} finally {
				ctx.ui.setWorkingVisible(true);
			}

			if (result.outcome === "cancelled") {
				return {
					content: [{ type: "text", text: CANCEL_TEXT }],
					details: result,
				};
			}

			if (result.outcome === "chat") {
				return await buildToolResult(formatChatAboutThis(result.questions, result.answers), result, ctx.model);
			}

			return await buildToolResult(formatSubmitted(result), result, ctx.model);
		},

		renderCall(args, theme, context) {
			const qs = Array.isArray(args?.questions) ? args.questions : [];
			let out = theme.fg("toolTitle", theme.bold("ask "));
			out += theme.fg("muted", `${qs.length} question${qs.length !== 1 ? "s" : ""}`);
			const headers = qs
				.map((q, i) => (typeof q?.header === "string" && q.header ? q.header : `Q${i + 1}`))
				.join(", ");
			if (headers) out += theme.fg("dim", ` (${headers})`);
			const text = reuseText(context?.lastComponent);
			text.setText(out);
			return text;
		},

		renderResult(result, _options, theme, context) {
			const text = reuseText(context?.lastComponent);
			const finish = (out: string) => {
				text.setText(out);
				return text;
			};
			const details = result.details as AskResult | undefined;
			if (!details) {
				const first = result.content[0];
				return finish(first?.type === "text" ? first.text : "");
			}
			if (details.outcome === "cancelled") {
				if (details.questions.length === 0) {
					// Validation error, not a user cancel — surface the error text
					const first = result.content[0];
					return finish(theme.fg("warning", first?.type === "text" ? first.text : "Invalid input"));
				}
				return finish(theme.fg("warning", "Declined to answer"));
			}
			const lines: string[] = [];
			if (details.outcome === "afk") {
				const duration = details.afkTimeoutMs ? `${formatDuration(details.afkTimeoutMs)} ` : "";
				lines.push(theme.fg("warning", `Auto-continued after ${duration}idle`));
			}
			for (const a of details.answers) {
				if (a.notesOnly) {
					lines.push(
						`${theme.fg("muted", "✎ ")}${theme.fg("accent", a.header)}: ${theme.fg("dim", NOTES_ONLY)}` +
							(a.notes ? theme.fg("dim", ` (note: ${a.notes})`) : ""),
					);
				} else if (a.labels.length > 0) {
					const parts = a.labels.map((l) => (a.customLabels.includes(l) ? `${theme.fg("muted", "(wrote) ")}${l}` : l));
					let line = `${theme.fg("success", "✓ ")}${theme.fg("accent", a.header)}: ${parts.join(", ")}`;
					if (a.notes) line += theme.fg("dim", ` (note: ${a.notes})`);
					lines.push(line);
				} else {
					lines.push(`${theme.fg("dim", "– ")}${theme.fg("accent", a.header)}: ${theme.fg("dim", "(skipped)")}`);
				}
				// Names only: the thumbnails themselves are drawn by Pi, from the
				// image blocks in the result content.
				for (const path of a.attachments ?? []) {
					lines.push(theme.fg("dim", `  📎 ${attachmentLabel(path)}`));
				}
			}
			if (details.outcome === "chat") {
				lines.push(theme.fg("accent", "→ User wants to chat about this instead"));
			}
			if (details.imageUnsupportedByModel) {
				lines.push(
					theme.fg("warning", `[${details.imageUnsupportedByModel} does not support images; it saw a placeholder instead]`),
				);
			}
			if (lines.length === 0) {
				return finish(theme.fg("dim", "No options selected"));
			}
			return finish(lines.join("\n"));
		},
	});

	registerReconciler(pi);
}
