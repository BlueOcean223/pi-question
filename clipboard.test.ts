import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import type { NativeClipboard } from "@earendil-works/pi-tui";
import {
	type ClipboardCommandRunner,
	readClipboardImage,
	readClipboardText,
	runClipboardCommand,
} from "./clipboard.ts";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function nativeMock(impl: Partial<NativeClipboard>): () => NativeClipboard {
	return () => ({
		getImage: async () => null,
		getText: async () => null,
		setText: async () => {},
		...impl,
	});
}

describe("runClipboardCommand", () => {
	test("spawns commands with cwd set to root so deep WSL paths never exceed MAX_PATH", async () => {
		const out = await runClipboardCommand(process.execPath, ["-e", "process.stdout.write(process.cwd())"]);
		expect(out).toBeDefined();
		expect(realpathSync(out!.toString("utf-8"))).toBe(realpathSync("/"));
	});
});

describe("readClipboardImage", () => {
	test("WSL falls back to PowerShell when WSLg wl-paste sees only text", async () => {
		const calls: string[] = [];
		let savedTmpFile = "";
		let unlinked: string | undefined;

		const run: ClipboardCommandRunner = async (cmd, args) => {
			calls.push(`${cmd} ${args.join(" ")}`);
			if (cmd === "wl-paste" && args.includes("--list-types")) {
				return Buffer.from("text/plain\nUTF8_STRING\n");
			}
			if (cmd === "wslpath") {
				savedTmpFile = args[1] ?? "";
				return Buffer.from("C:\\Temp\\clip.png\n");
			}
			if (cmd === "powershell.exe") {
				return Buffer.from("ok\r\n");
			}
			return undefined;
		};

		const bytes = await readClipboardImage({
			platform: "linux",
			env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0" },
			run,
			nativeClipboard: nativeMock({ getImage: async () => new Uint8Array([1, 2, 3]) }),
			readProcVersion: () => "",
			readFile: (p) => {
				expect(p).toBe(savedTmpFile);
				return PNG_BYTES;
			},
			unlink: (p) => {
				unlinked = p;
			},
		});

		expect(bytes).toEqual(new Uint8Array(PNG_BYTES));
		expect(calls.map((c) => c.split(" ")[0])).toEqual(["wl-paste", "wslpath", "powershell.exe"]);
		expect(unlinked).toBe(savedTmpFile);
	});

	test("WSL without WSLg falls back to PowerShell when wl-paste and xclip are unavailable", async () => {
		const calls: string[] = [];
		const run: ClipboardCommandRunner = async (cmd, args) => {
			calls.push(cmd);
			if (cmd === "wslpath") return Buffer.from("C:\\Temp\\clip.png\n");
			if (cmd === "powershell.exe") return Buffer.from("ok\n");
			return undefined;
		};

		const bytes = await readClipboardImage({
			platform: "linux",
			env: { WSL_INTEROP: "/run/WSL/1_interop" },
			run,
			nativeClipboard: nativeMock({}),
			readProcVersion: () => "",
			readFile: () => PNG_BYTES,
			unlink: () => {},
		});

		expect(bytes).toEqual(new Uint8Array(PNG_BYTES));
		// wl-paste fails -> xclip TARGETS fails (single call!) -> wslpath -> powershell.exe
		expect(calls).toEqual(["wl-paste", "xclip", "wslpath", "powershell.exe"]);
	});

	test("WSL preserves wl-paste null when PowerShell finds no Windows image (does not fall through to native)", async () => {
		let nativeCalled = false;
		const run: ClipboardCommandRunner = async (cmd) => {
			if (cmd === "wl-paste") return Buffer.from("text/plain\n");
			if (cmd === "wslpath") return Buffer.from("C:\\Temp\\clip.png\n");
			if (cmd === "powershell.exe") return Buffer.from("empty\r\n");
			return undefined;
		};

		const bytes = await readClipboardImage({
			platform: "linux",
			env: { WSL_DISTRO_NAME: "Ubuntu" },
			run,
			nativeClipboard: nativeMock({
				getImage: async () => {
					nativeCalled = true;
					return new Uint8Array(PNG_BYTES);
				},
			}),
			readProcVersion: () => "",
			readFile: () => PNG_BYTES,
			unlink: () => {},
		});

		expect(bytes).toBeNull();
		expect(nativeCalled).toBe(false);
	});

	test("missing xclip returns undefined immediately after TARGETS fails instead of spawning 4 more times", async () => {
		const xclipCalls: string[][] = [];
		const run: ClipboardCommandRunner = async (cmd, args) => {
			if (cmd === "xclip") xclipCalls.push(args);
			return undefined;
		};

		const bytes = await readClipboardImage({
			platform: "linux",
			env: { DISPLAY: ":0" },
			run,
			nativeClipboard: nativeMock({ getImage: async () => new Uint8Array(PNG_BYTES) }),
			readProcVersion: () => "Linux version 6.8.0",
		});

		expect(xclipCalls).toHaveLength(1);
		expect(xclipCalls[0]).toEqual(["-selection", "clipboard", "-t", "TARGETS", "-o"]);
		expect(bytes).toEqual(new Uint8Array(PNG_BYTES));
	});

	test("Wayland with no image does not fall through to xclip or native", async () => {
		const calls: string[] = [];
		let nativeCalled = false;
		const run: ClipboardCommandRunner = async (cmd) => {
			calls.push(cmd);
			if (cmd === "wl-paste") return Buffer.from("text/plain;charset=utf-8\n");
			return undefined;
		};

		const bytes = await readClipboardImage({
			platform: "linux",
			env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
			run,
			nativeClipboard: nativeMock({
				getImage: async () => {
					nativeCalled = true;
					return new Uint8Array(PNG_BYTES);
				},
			}),
			readProcVersion: () => "Linux version 6.8.0",
		});

		expect(bytes).toBeNull();
		expect(calls).toEqual(["wl-paste"]);
		expect(nativeCalled).toBe(false);
	});
});

describe("readClipboardText", () => {
	test("Wayland tries wl-paste before native so native returning null never skips wl-paste", async () => {
		const calls: [string, string[]][] = [];
		let nativeCalled = false;
		const run: ClipboardCommandRunner = async (cmd, args) => {
			calls.push([cmd, args]);
			if (cmd === "wl-paste") return Buffer.from("from wayland");
			return undefined;
		};

		const text = await readClipboardText({
			platform: "linux",
			env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
			run,
			nativeClipboard: nativeMock({
				getText: async () => {
					nativeCalled = true;
					return null;
				},
			}),
			readProcVersion: () => "Linux version 6.8.0",
		});

		expect(text).toBe("from wayland");
		expect(calls).toEqual([["wl-paste", ["--no-newline", "--type", "text"]]]);
		expect(nativeCalled).toBe(false);
	});

	test("X11 falls back from xclip to xsel and then to native", async () => {
		const calls: [string, string[]][] = [];
		const run: ClipboardCommandRunner = async (cmd, args) => {
			calls.push([cmd, args]);
			if (cmd === "xsel") return Buffer.from("from xsel");
			return undefined;
		};

		const text = await readClipboardText({
			platform: "linux",
			env: { DISPLAY: ":0" },
			run,
			nativeClipboard: nativeMock({ getText: async () => "from native" }),
			readProcVersion: () => "Linux version 6.8.0",
		});

		expect(text).toBe("from xsel");
		expect(calls).toEqual([
			["xclip", ["-selection", "clipboard", "-out"]],
			["xsel", ["--clipboard", "--output"]],
		]);
	});

	test("X11 falls back to native when both xclip and xsel are unavailable", async () => {
		const text = await readClipboardText({
			platform: "linux",
			env: { DISPLAY: ":0" },
			run: async () => undefined,
			nativeClipboard: nativeMock({ getText: async () => "from native" }),
			readProcVersion: () => "Linux version 6.8.0",
		});
		expect(text).toBe("from native");
	});

	test("non-Linux platforms read directly from native clipboard", async () => {
		let ranCommand = false;
		const text = await readClipboardText({
			platform: "darwin",
			env: {},
			run: async () => {
				ranCommand = true;
				return undefined;
			},
			nativeClipboard: nativeMock({ getText: async () => "from mac" }),
		});
		expect(text).toBe("from mac");
		expect(ranCommand).toBe(false);
	});
});
