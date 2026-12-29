import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { collectHistory, forkRequest, handoff, imageBytes, type Image } from "./history";

const user = (content: unknown) => ({ type: "message", message: { role: "user", content } } as SessionEntry);
const custom = (customType: string, content: unknown) => ({ type: "custom_message", customType, content, excludeFromContext: true } as SessionEntry);
const marker = (data: string) => ({ type: "custom", customType: "neon.sync", data } as SessionEntry);
const native = { type: "message", message: { role: "assistant", model: "astra", content: [
	{ type: "thinking", thinking: "private" }, { type: "text", text: "use 443" },
] } } as SessionEntry;
const conversation = [user("port?"), native, custom("neon.user", "@neon review"), custom("neon.thought", "private"),
	custom("neon.tool", "checking"), custom("neon.result", "port available"), custom("neon.answer", "443 is fine"), marker("first")];

test("switches send unseen messages only; a lost ACP session rebuilds the active branch", () => {
	const omp = collectHistory(conversation, "omp");
	expect(omp.text).toBe("User to Neon: @neon review\n\nNeon tool result: port available\n\nNeon: 443 is fine");
	expect(collectHistory(conversation, "neon")).toEqual({ text: "", images: [], checkpoint: "first" });
	const branch = [...conversation, user("confirm"), { ...custom("neon.context", "never replay"), excludeFromContext: false, id: "sent" }, native];
	expect(collectHistory(branch, "omp").text).toBe("");
	expect(collectHistory(branch, "neon").text).toBe("User: confirm\n\nOMP (astra): use 443");
	const fresh = collectHistory(branch, "neon", true);
	expect(fresh.text).toContain(omp.text);
	expect(fresh.text).toStartWith("User: port?");
	expect(fresh.text).not.toMatch(/private|checking|never replay/);
	expect(fresh.checkpoint).toBeUndefined();
	const fork = [...branch.slice(0, 2), user("choose 8080")];
	expect(collectHistory(fork, "neon").text).toBe("User: port?\n\nOMP (astra): use 443\n\nUser: choose 8080");
	const compact = { type: "compaction", firstKeptEntryId: "kept" } as SessionEntry;
	expect(collectHistory([...branch, { ...user("next"), id: "kept" }, compact], "omp").text).toBe(omp.text);
});

test("forks inherit the last Neon checkpoint and send only subsequent OMP turns", () => {
	const id = crypto.randomUUID();
	const parent = crypto.randomUUID();
	const branch = [...conversation, user("change the port to 443"), native];
	for (const parentSession of [parent, `/sessions/2026-12-29_${parent}.jsonl`]) {
		const fork = forkRequest({ id, parentSession, forkTrigger: "fork" }, branch);
		expect(fork).toEqual({ session: id, parent, checkpoint: "first" });
		expect(collectHistory(branch, "neon").text).toBe("User: change the port to 443\n\nOMP (astra): use 443");
	}
});

test("rewinds and incomplete Neon turns cannot inherit a later conversation", () => {
	const header = { id: crypto.randomUUID(), parentSession: crypto.randomUUID(), forkTrigger: "fork" } as const;
	expect(forkRequest(header, conversation.slice(0, 2))).toBeUndefined();
	expect(forkRequest(header, [...conversation, custom("neon.user", "@neon next")])).toBeUndefined();
	expect(forkRequest({ ...header, forkTrigger: "rewind" }, conversation)).toBeUndefined();
	expect(forkRequest({ ...header, parentSession: header.id }, conversation)).toBeUndefined();
});

test("preserves long history, code, tool text and original images, but not injected frames", async () => {
	const model = { api: "google-generative-ai", id: "gemini-4-neon-medium" } as const;
	const budget = { model, bytes: 30 * 1024 * 1024, tokens: 128000, count: 80 };
	const root = await mkdtemp(join(tmpdir(), "neon-test-"));
	try {
		const image: Image = (await handoff({ text: "original 37", images: [] }, root, budget)).images[0];
		expect(Buffer.from(image.data, "base64").subarray(1, 4).toString()).toBe("PNG");
		const history = collectHistory([user("first"), ...Array.from({ length: 12 }, () => user("line of code\n".repeat(400))),
			{ type: "message", message: { role: "toolResult", toolName: "read", content: "visible result" } } as SessionEntry,
			user([image]), custom("neon.context", [image]), custom("neon.user", [image]), native], "neon");
		expect(history.text).toStartWith("User: first");
		expect(history.text.match(/line of code/g)?.length).toBe(4800);
		expect(history.text).toContain("visible result");
		expect(history.images).toHaveLength(2);
		const full = await handoff(history, root, budget);
		expect(full.images.length).toBeGreaterThan(3);
		expect(full.images.at(-1)).toEqual(image);
		expect(full.note).not.toContain("history.txt");
		const reverse = await handoff(collectHistory([custom("neon.user", [image]), ...conversation], "omp"), root,
			{ ...budget, model: { api: "openai-responses", id: "gpt-5.6" } });
		expect(reverse.images).toHaveLength(2);
		expect(reverse.images[1]).toEqual(image);
		for (const limits of [{ count: 1 }, { bytes: 1 }, { tokens: 0 }]) {
			const transfer = await handoff(history, root, { ...budget, ...limits });
			expect(transfer.images.length).toBe(limits.count ?? 0);
			expect(transfer.images.reduce((sum, frame) => sum + imageBytes(frame), 0)).toBeLessThanOrEqual(limits.bytes ?? budget.bytes);
			const path = transfer.note.match(/handoff at (.*history\.txt)\./)![1];
			const original = await readFile(path, "utf8");
			expect(original).toContain(history.text);
			expect(await readFile(join(path, "..", "image-1.png"), "base64")).toBe(image.data);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
