import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/index";
import { PAGE } from "../src/page";
import { parseSession } from "../src/sessions";

describe("board SSE (/api/events)", () => {
	it("streams initial sessions payload as text/event-stream", async () => {
		const app = createApp(() => []);
		const ac = new AbortController();
		const res = await app.request("/api/events", { signal: ac.signal });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(res.headers.get("cache-control")).toBe("no-cache");

		const reader = res.body!.getReader();
		const { value } = await reader.read();
		const text = new TextDecoder().decode(value);
		expect(text).toStartWith("data: ");
		const json = JSON.parse(text.slice(6).trim());
		expect(Array.isArray(json.sessions)).toBe(true);
		expect(Array.isArray(json.clashes)).toBe(true);
		expect(Array.isArray(json.order)).toBe(true);
		expect(typeof json.build).toBe("string");

		ac.abort();
		await reader.cancel().catch(() => {});
	});

	it("page connects to EventSource with 5s polling fallback", () => {
		expect(PAGE).toContain('new EventSource("api/events")');
		expect(PAGE).toContain("setInterval(load,5000)");
		expect(PAGE).not.toContain("setInterval(load,3000)");
	});
});

describe("configured transcript folders", () => {
	const variables = ["CLAUDE_PROJECTS_DIR", "CODEX_SESSIONS_DIR", "GROK_SESSIONS_DIR"] as const;

	it.each(variables)("pushes an update from %s on an existing connection", async (variable) => {
		const root = mkdtempSync(join(tmpdir(), "rma-sse-fixture-"));
		const previous = new Map(variables.map((key) => [key, process.env[key]]));
		for (const key of variables) {
			const dir = join(root, key);
			mkdirSync(dir);
			process.env[key] = dir;
		}
		const transcript = join(root, variable, "fixture.jsonl");
		const turn = (text: string) => JSON.stringify({ type: "user", message: { content: text } });
		writeFileSync(transcript, turn("Old synthetic title"));
		const app = createApp(() => {
			const session = parseSession("sse-fixture", [readFileSync(transcript, "utf8")], Date.now());
			return session ? [session] : [];
		});
		const abort = new AbortController();
		const response = await app.request("/api/events", { signal: abort.signal });
		const reader = response.body!.getReader();
		const text = new TextDecoder();
		let deadline: ReturnType<typeof setTimeout> | undefined;
		try {
			expect(text.decode((await reader.read()).value)).toContain("Old synthetic title");
			writeFileSync(transcript, turn("New synthetic title"));
			const next = await Promise.race([
				reader.read(),
				new Promise<never>((_, reject) => {
					deadline = setTimeout(() => reject(new Error("No event from the configured transcript folder")), 3_000);
				}),
			]);
			expect(text.decode(next.value)).toContain("New synthetic title");
		} finally {
			clearTimeout(deadline);
			abort.abort();
			await reader.cancel().catch(() => {});
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
});
