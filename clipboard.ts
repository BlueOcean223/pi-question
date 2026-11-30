/**
 * Reading the system clipboard for the paste-image key.
 *
 * A terminal cannot paste binary data, so an image has to be fetched out of
 * band: the native helper Pi ships handles macOS and Windows, on Linux the
 * command-line tools are tried first because the native X11 path does not see
 * a Wayland selection, and on WSL PowerShell covers Windows screenshots that
 * never reach the Linux clipboard.
 *
 * `undefined` from a backend means "this backend is unavailable or failed" and
 * the next one is tried; `null` means "this backend works and the clipboard
 * holds no image", which must not fall through to a stale selection owned by a
 * different display server.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getNativeClipboard, type NativeClipboard } from "@earendil-works/pi-tui";

const LIST_TIMEOUT_MS = 1000;
const READ_TIMEOUT_MS = 3000;
const POWERSHELL_TIMEOUT_MS = 5000;
const TEXT_TIMEOUT_MS = 5000;
const MAX_CLIPBOARD_BYTES = 50 * 1024 * 1024;

/** Image mime types worth asking a Linux clipboard tool for, best first. */
const WANTED_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export type ClipboardCommandRunner = (
	command: string,
	args: string[],
	timeoutMs?: number,
) => Promise<Buffer | undefined>;

export interface ClipboardOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	run?: ClipboardCommandRunner;
	nativeClipboard?: () => NativeClipboard | null | undefined;
	readProcVersion?: () => string;
	readFile?: (path: string) => Buffer;
	unlink?: (path: string) => void;
}

function defaultReadProcVersion(): string {
	return readFileSync("/proc/version", "utf-8");
}

function startsWithAscii(bytes: Uint8Array, offset: number, text: string): boolean {
	if (bytes.length < offset + text.length) return false;
	for (let i = 0; i < text.length; i++) {
		if (bytes[offset + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

/**
 * File extension for clipboard bytes, from their magic number. Only used to
 * name the temporary file — what the image actually is gets sniffed again when
 * the attachment is read back, so an unrecognized blob defaulting to `.png` is
 * harmless.
 */
export function extensionFromMagic(bytes: Uint8Array): string {
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
	if (startsWithAscii(bytes, 0, "GIF8")) return "gif";
	if (startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "WEBP")) return "webp";
	if (startsWithAscii(bytes, 0, "BM")) return "bmp";
	return "png";
}

/** Undefined means the command is missing, timed out, or exited non-zero. */
export function runClipboardCommand(
	command: string,
	args: string[],
	timeoutMs = READ_TIMEOUT_MS,
): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			// Run from / (current drive root on Windows): clipboard tools ignore the
			// cwd, and WSL cannot launch Windows executables (powershell.exe) when the
			// cwd's \\wsl.localhost\... path exceeds MAX_PATH (pi #11592).
			child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], cwd: "/", windowsHide: true });
		} catch {
			resolve(undefined);
			return;
		}
		const chunks: Buffer[] = [];
		let length = 0;
		let settled = false;
		const finish = (result: Buffer | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const abort = () => {
			child.kill("SIGKILL");
			child.stdout?.destroy();
			finish(undefined);
		};
		const timer = setTimeout(abort, timeoutMs);
		child.on("error", () => finish(undefined));
		child.on("close", (code) => finish(code === 0 ? Buffer.concat(chunks, length) : undefined));
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			length += chunk.length;
			if (length > MAX_CLIPBOARD_BYTES) abort();
			else chunks.push(chunk);
		});
	});
}

function isWayland(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

function isWsl(env: NodeJS.ProcessEnv, readProcVersion: () => string): boolean {
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
	try {
		return /microsoft|wsl/i.test(readProcVersion());
	} catch {
		return false;
	}
}

function baseMimeType(mimeType: string): string {
	return mimeType.split(";")[0]?.trim().toLowerCase() ?? mimeType.toLowerCase();
}

function listedMimeType(list: Buffer): string | undefined {
	const offered = list
		.toString("utf-8")
		.split(/\r?\n/)
		.map((t) => t.trim())
		.filter(Boolean)
		.map((raw) => ({ raw, base: baseMimeType(raw) }));
	for (const wanted of WANTED_MIME_TYPES) {
		const match = offered.find((t) => t.base === wanted);
		if (match) return match.raw;
	}
	return offered.find((t) => t.base.startsWith("image/"))?.raw;
}

async function readImageViaWlPaste(run: ClipboardCommandRunner): Promise<Uint8Array | null | undefined> {
	const list = await run("wl-paste", ["--list-types"], LIST_TIMEOUT_MS);
	if (list === undefined) return undefined;
	const mimeType = listedMimeType(list);
	if (!mimeType) return null;
	const data = await run("wl-paste", ["--type", mimeType, "--no-newline"], READ_TIMEOUT_MS);
	if (data === undefined) return undefined;
	return data.length > 0 ? new Uint8Array(data) : null;
}

async function readImageViaXclip(run: ClipboardCommandRunner): Promise<Uint8Array | null | undefined> {
	const targets = await run("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], LIST_TIMEOUT_MS);
	if (targets === undefined) return undefined;
	const mimeType = listedMimeType(targets);
	if (!mimeType) return null;
	const data = await run("xclip", ["-selection", "clipboard", "-t", mimeType, "-o"], READ_TIMEOUT_MS);
	if (data === undefined) return undefined;
	return data.length > 0 ? new Uint8Array(data) : null;
}

/**
 * On WSL, the Linux clipboard (Wayland/X11) often misses Windows screenshots
 * (Win+Shift+S). PowerShell reads the Windows clipboard directly and saves it
 * to a temporary PNG that WSL reads back.
 */
async function readImageViaPowerShell(
	run: ClipboardCommandRunner,
	readFile: (path: string) => Buffer,
	unlink: (path: string) => void,
): Promise<Uint8Array | null> {
	const tmpFile = join(tmpdir(), `pi-question-wsl-clip-${randomUUID()}.png`);
	try {
		const winPathResult = await run("wslpath", ["-w", tmpFile], LIST_TIMEOUT_MS);
		if (winPathResult === undefined) return null;
		const winPath = winPathResult.toString("utf-8").trim();
		if (!winPath) return null;
		const psQuotedWinPath = winPath.replaceAll("'", "''");
		const psScript = [
			"Add-Type -AssemblyName System.Windows.Forms",
			"Add-Type -AssemblyName System.Drawing",
			`$path = '${psQuotedWinPath}'`,
			"$img = [System.Windows.Forms.Clipboard]::GetImage()",
			"if ($img) { $img.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output 'ok' } else { Write-Output 'empty' }",
		].join("; ");
		const result = await run("powershell.exe", ["-NoProfile", "-Command", psScript], POWERSHELL_TIMEOUT_MS);
		if (result === undefined) return null;
		if (result.toString("utf-8").trim() !== "ok") return null;
		const bytes = readFile(tmpFile);
		return bytes.length > 0 ? new Uint8Array(bytes) : null;
	} catch {
		return null;
	} finally {
		try {
			unlink(tmpFile);
		} catch {
			// Ignore cleanup errors.
		}
	}
}

async function readImageViaNative(
	native: () => NativeClipboard | null | undefined,
): Promise<Uint8Array | null | undefined> {
	try {
		const bytes = await native()?.getImage();
		if (bytes === undefined) return undefined;
		return bytes && bytes.length > 0 ? bytes : null;
	} catch {
		return undefined;
	}
}

/** Clipboard image bytes, or null when the clipboard holds no readable image. */
export async function readClipboardImage(options: ClipboardOptions = {}): Promise<Uint8Array | null> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const run = options.run ?? runClipboardCommand;
	const native = options.nativeClipboard ?? getNativeClipboard;
	const readProcVersion = options.readProcVersion ?? defaultReadProcVersion;
	const readFile = options.readFile ?? ((p) => readFileSync(p));
	const unlink = options.unlink ?? unlinkSync;

	if (env.TERMUX_VERSION) return null;
	if (platform !== "linux") return (await readImageViaNative(native)) ?? null;

	const wsl = isWsl(env, readProcVersion);
	let image: Uint8Array | null | undefined;
	if (isWayland(env) || wsl) image = await readImageViaWlPaste(run);
	if (image === undefined) image = await readImageViaXclip(run);
	// On WSLg, wl-paste often sees only text (null) even when the Windows
	// clipboard holds a screenshot. Try PowerShell whenever Linux returned no
	// image, while preserving Linux's empty/unavailable result if Windows has
	// no image either.
	if (!image && wsl) image = (await readImageViaPowerShell(run, readFile, unlink)) ?? image;
	if (image === undefined) image = await readImageViaNative(native);
	return image ?? null;
}

/** Clipboard text, for the fallback when the clipboard holds no image. */
export async function readClipboardText(options: ClipboardOptions = {}): Promise<string | null> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const run = options.run ?? runClipboardCommand;
	const native = options.nativeClipboard ?? getNativeClipboard;
	const readProcVersion = options.readProcVersion ?? defaultReadProcVersion;

	const commands: [string, string[]][] = [];
	// Termux reports platform "android", not "linux" (pi #10391).
	if (env.TERMUX_VERSION) commands.push(["termux-clipboard-get", []]);
	if (platform === "linux") {
		if (isWayland(env) || isWsl(env, readProcVersion)) {
			commands.push(["wl-paste", ["--no-newline", "--type", "text"]]);
		}
		if (env.DISPLAY) {
			commands.push(["xclip", ["-selection", "clipboard", "-out"]], ["xsel", ["--clipboard", "--output"]]);
		}
	}
	for (const [command, args] of commands) {
		const bytes = await run(command, args, TEXT_TIMEOUT_MS);
		if (bytes !== undefined) return bytes.toString("utf-8") || null;
	}
	try {
		return (await native()?.getText()) || null;
	} catch {
		return null;
	}
}
