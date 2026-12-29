import { existsSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ExtensionAgentRunContext, ExtensionAgentStarted } from "@oh-my-pi/pi-coding-agent";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { ACP_LIMIT, collectHistory, forkRequest, handoff, imageBytes, messageText, nativeBudget, neonTag, savedReply, type History, type Image } from "./history";

const uv = Bun.which("uv") ?? join(homedir(), ".local/bin/uv");
const mcpDir = join(homedir(), ".omp/agent/mcp");
const bridge = [uv, "run", "--no-config", "--no-env-file", "--no-project", "--script", join(mcpDir, "neon.py")];
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const escapeKey = /^(?:\x1b|\x1b\[27(?:;1(?:[:;]1)?)?u|\x1b\[27;1;27~)$/;

type NeonAttachment =
	| (Image & { path?: string; kind?: "image" | "video" | "history" })
	| { type: "file"; path: string; name?: string };

function resolveLocalRoot(ctx: ExtensionContext, session: string): string {
	const manager = ctx.sessionManager as { getArtifactsDir?: () => string | null | undefined };
	const artifactsDir = typeof manager.getArtifactsDir === "function" ? manager.getArtifactsDir() : undefined;
	return artifactsDir ? resolve(artifactsDir, "local") : join(tmpdir(), "omp-local", session);
}

function resolveLocalUrl(url: string, localRoot: string): string | undefined {
	if (!url.startsWith("local://")) return undefined;
	try {
		const decoded = decodeURIComponent(url.slice("local://".length).replaceAll("\\", "/"));
		if (!decoded || decoded.startsWith("/")) return undefined;
		const full = resolve(localRoot, decoded);
		const rel = relative(localRoot, full);
		if (!rel || rel.startsWith("..") || rel.includes("/../")) return undefined;
		return full;
	} catch {
		return undefined;
	}
}

function extractImageSource(image: object): { path: string; kind: "image" | "video" } | undefined {
	for (const sym of Object.getOwnPropertySymbols(image)) {
		if (sym.description !== "image.attachmentSource") continue;
		const value = (image as Record<symbol, unknown>)[sym] as { path?: unknown; kind?: unknown } | undefined;
		if (value && typeof value.path === "string" && (value.kind === "image" || value.kind === "video")) {
			return { path: value.path, kind: value.kind };
		}
	}
	return undefined;
}

function existingFilePath(candidate: string): string | undefined {
	try {
		const stats = statSync(candidate);
		if (stats.isFile() && stats.size <= MAX_ATTACHMENT_BYTES) return candidate;
	} catch {
		// Ignore missing or unreadable files.
	}
	return undefined;
}

function collectAttachments(
	question: string,
	images: readonly { type: string; data: string; mimeType: string }[] | undefined,
	ctx: ExtensionContext,
	session: string,
): NeonAttachment[] {
	const attachments: NeonAttachment[] = [];
	const seenPaths = new Set<string>();
	const localRoot = resolveLocalRoot(ctx, session);

	for (const image of images ?? []) {
		const source = extractImageSource(image);
		const sourcePath = source?.path.startsWith("local://")
			? resolveLocalUrl(source.path, localRoot)
			: source?.path;
		if (sourcePath) seenPaths.add(sourcePath);
		attachments.push({
			type: "image",
			data: image.data,
			mimeType: image.mimeType,
			...(sourcePath ? { path: sourcePath } : {}),
			...(source?.kind ? { kind: source.kind } : {}),
		});
	}

	const addFile = (candidate: string | undefined) => {
		if (!candidate) return;
		const resolved = existingFilePath(candidate);
		if (!resolved || seenPaths.has(resolved)) return;
		seenPaths.add(resolved);
		attachments.push({ type: "file", path: resolved, name: basename(resolved) });
	};

	for (const match of question.matchAll(/local:\/\/[^\s"'<>`]+/g)) {
		const raw = match[0];
		const cleaned = raw.replace(/[.,;:!?)\]]+$/, "");
		for (const candidate of cleaned !== raw ? [raw, cleaned] : [raw]) {
			const resolved = resolveLocalUrl(candidate, localRoot);
			if (resolved && existingFilePath(resolved)) {
				addFile(resolved);
				break;
			}
		}
	}

	for (const match of question.matchAll(/file:\/\/[^\s"'<>`]+/g)) {
		const raw = match[0];
		const cleaned = raw.replace(/[.,;:!?)\]]+$/, "");
		for (const candidate of cleaned !== raw ? [raw, cleaned] : [raw]) {
			try {
				const filePath = fileURLToPath(candidate);
				if (existingFilePath(filePath)) {
					addFile(filePath);
					break;
				}
			} catch {
				// Ignore malformed file:// URLs.
			}
		}
	}

	return attachments;
}

type AgentEvent =
	| { kind: "agentStart"; id: string; role: string; task: string; agent: string }
	| { kind: "agentStep"; id: string; model: string | null; text: string; input: number; output: number;
		cache: number; tools: { id: string; name: string; path: string }[] }
	| { kind: "agentTool"; id: string; toolId: string; name: string; status: string }
	| { kind: "agentEnd"; id: string; status: string }
	| { kind: "agentWarning"; text: string };

type PlanStep = { title: string; status: string };

type NeonEvent =
	| { kind: "start"; timeout: number }
	| { kind: "plan"; steps: PlanStep[] }
	| { kind: "thought"; id: string | null; text: string }
	| { kind: "answer"; id: string | null; text: string }
	| { kind: "tool"; id: string; title: string | null; status: string | null }
	| { kind: "result"; text: string }
	| { kind: "done"; tokens: number; checkpoint: string; usage?: Record<string, unknown> }
	| { kind: "resumeFailed" }
	| AgentEvent;

async function readEvents(stdout: ReadableStream<Uint8Array>, receive: (event: NeonEvent) => void | Promise<void>) {
	let pending = "";
	for await (const chunk of stdout.pipeThrough(new TextDecoderStream())) {
		const lines = (pending + chunk).split("\n");
		pending = lines.pop()!;
		for (const line of lines) await receive(JSON.parse(line));
	}
	if (pending) throw new Error("Incomplete Neon event.");
}

// Observe remote agents rather than launching local tasks. Park each observer with
// close(): returning a job result would wake the selected omp model.
function agentHub(ctx: ExtensionContext, signal: AbortSignal) {
	const agents = new Map<string, { handle: ExtensionAgentStarted; turn: ExtensionAgentRunContext }>();
	const warn = (message: string) => ctx.ui.notify(message, "warning");

	async function receive(event: AgentEvent) {
		if (event.kind === "agentWarning") return warn(event.text);
		if (event.kind === "agentStart") {
			if (!ctx.startAgent) return warn("The Agent Hub is unavailable in this session.");
			let observer: ExtensionAgentRunContext | undefined;
			const handle = await ctx.startAgent({
				name: `Neon-${event.role.trim().replace(/\s+/g, "-")}`,
				agent: `neon/${event.agent}`, description: event.role, task: event.task,
			}, turn => {
				observer = turn;
				turn.setActivity(event.role);
				const ended = Promise.withResolvers<string>();
				turn.signal.addEventListener("abort", () => ended.resolve("Observation ended."), { once: true });
				return ended.promise;
			});
			if (!observer || signal.aborted) return handle.close();
			agents.set(event.id, { handle, turn: observer });
			return;
		}
		const agent = agents.get(event.id);
		if (!agent || agent.turn.signal.aborted) return;
		const { turn } = agent;
		const timestamp = Date.now();
		if (event.kind === "agentStep") {
			const { input, output, cache: cacheRead } = event;
			const calls = event.tools.map(tool => ({
				type: "toolCall" as const, id: tool.id, name: tool.name,
				arguments: tool.path ? { path: tool.path } : {},
			}));
			turn.append({
				role: "assistant", api: "agy-acp", provider: "agy", model: event.model ?? "Neon",
				content: [...(event.text ? [{ type: "text" as const, text: event.text }] : []), ...calls],
				timestamp, stopReason: calls.length ? "toolUse" : "stop",
				usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			});
			if (calls.length) turn.setActivity(event.tools.map(t => `${t.name} ${t.path}`.trim()).join(", "));
		} else if (event.kind === "agentTool") {
			const failed = event.status !== "DONE";
			const summary = `${event.name}: ${event.status.toLowerCase()}`;
			turn.append({ role: "toolResult", toolCallId: event.toolId, toolName: event.name,
				content: [{ type: "text", text: summary }], timestamp, isError: failed });
			turn.setActivity(summary);
		} else {
			turn.setActivity(event.status === "DONE" ? "Finished" : event.status);
			await agent.handle.close();
			agents.delete(event.id);
		}
	}

	return {
		async update(event: AgentEvent) {
			try {
				await receive(event);
			} catch (error) {
				if (!signal.aborted) warn(`Neon Agent Hub: ${error instanceof Error ? error.message : error}`);
			}
		},
		async close() {
			await Promise.all(Array.from(agents.values(), agent => agent.handle.close()));
			agents.clear();
		},
	};
}

type TurnDetails = { level: string; tokens?: number; failed?: boolean };

function reply(text: string, thought: boolean, stream = false, title?: string) {
	const body = jsx("md", { text, stream }, "body");
	const children = thought ? jsx("section", {
		role: stream ? "omp.thinking.live" : "omp.thinking",
		collapsible: true,
		collapsed: false,
		children: [jsx("text", { spans: [{ t: "Thinking", s: "muted" }] }, "head"), body],
	}) : body;
	return jsx("col", { role: "omp.assistant", title, children });
}

function toolRow(title: string, status: "running" | "done" | "error") {
	return jsx("tool", { name: "neon", frame: "inline", status, title });
}

function duration(seconds: number) {
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function showPlan(ctx: ExtensionContext, steps: PlanStep[]) {
	const states: Record<string, string> = {
		completed: "done", done: "done", in_progress: "active", skipped: "dropped", failed: "blocked",
	};
	const items = steps.map(({ title, status }, i) => ({
		id: String(i), text: title, status: states[status] ?? "pending",
	}));
	if (items.every(item => item.status === "done" || item.status === "dropped")) {
		ctx.ui.setWidget("neon.plan", undefined);
		return "";
	}
	ctx.ui.setWidget("neon.plan", () => jsx("checklist", {
		mode: items.length > 7 ? "hud" : "full", phases: [{ id: "neon", title: "Neon steps", items }],
	}));
	return ` · ${items.filter(item => item.status === "done").length}/${items.length} steps`;
}

type QueuedTurn = {
	session: string;
	question: string;
	high: boolean;
	attachments: NeonAttachment[];
	userText: string;
};

// Keep the clock separate from the live reply. Only bridge events advance
// the last-activity time; animation and redraws never count as progress.
function progress(ctx: ExtensionContext, level: string, abort: AbortSignal, initialQueued = 0) {
	const start = performance.now();
	let phase = "Connecting", phaseId = phase, since = start;
	let last = start, timeout = 0, count = "", queued = initialQueued;
	const label = signal<{ t: string; s?: string }[]>([]);
	const seconds = (ms: number) => Math.floor(ms / 1000);
	function tick() {
		const now = performance.now();
		const idle = seconds(now - last);
		const pending = queued > 0 ? ` · ${queued} queued` : "";
		const spans: { t: string; s?: string }[] = [
			{ t: `Neon ${level} · ${phase} ${duration(seconds(now - since))} · Total ${duration(seconds(now - start))}${count}${pending}` },
		];
		if (idle >= 180) {
			const countdown = timeout ? ` · Timeout in ${duration(Math.max(0, timeout - idle))}` : "";
			spans.push({ t: ` · No updates for ${duration(idle)}${countdown}`, s: "warning" });
		}
		label.set(spans);
	}
	tick();
	// Keep a 1-row bottom gap so the status line never overlaps OMP's floating context % indicator.
	ctx.ui.setWidget("neon.progress", () => jsx("col", { children: [
		jsx("spinner", { style: "braille", label }, "clock"),
		jsx("text", { spans: [{ t: " " }] }, "gap"),
	] }));
	const timer = ctx.setInterval(tick, 1000);
	function close() {
		abort.removeEventListener("abort", close);
		ctx.clearTimer(timer);
		ctx.ui.setWidget("neon.progress", undefined);
		ctx.ui.setWidget("neon.plan", undefined);
		ctx.ui.setWidget("neon", undefined);
	}
	abort.addEventListener("abort", close, { once: true });

	function report(next: string, id = next) {
		const now = performance.now();
		const refresh = id !== phaseId || now - last >= 1000;
		if (id !== phaseId) since = now;
		phase = next;
		phaseId = id;
		last = now;
		if (refresh) tick();
	}
	return {
		close,
		start(seconds: number) {
			timeout = seconds;
			report("Waiting");
		},
		plan(steps: PlanStep[]) {
			count = showPlan(ctx, steps);
			report("Planning");
		},
		setQueued(next: number) {
			queued = next;
			tick();
		},
		report,
	};
}

function registerTranscript(pi: ExtensionAPI) {
	const prompt = (text: string) => jsx("card", {
		role: "omp.user", tone: "user", children: jsx("md", { text }),
	});
	pi.registerMessageRenderer("neon.user", m => prompt(messageText(m.content)));
	pi.registerMessageRenderer<TurnDetails>("neon.answer", m => {
		const stats = m.details?.tokens ? ` · ${m.details.tokens.toLocaleString()} reasoning tokens` : "";
		return reply(String(m.content), false, false, `Neon ${m.details?.level}${stats}`);
	});
	pi.registerMessageRenderer("neon.thought", m => reply(String(m.content), true));
	pi.registerMessageRenderer<TurnDetails>("neon.tool", m =>
		toolRow(String(m.content), m.details?.failed ? "error" : "done"));
	const errorRow = (text: string) => jsx("text", { spans: [{ t: text, s: "error" }], wrap: "word" });
	pi.registerMessageRenderer("neon.error", m => errorRow(String(m.content)));

	// Earlier versions used the visible heading (including a variable token count) as the type.
	pi.registerMessageRenderer("You", m => {
		if (typeof m.content === "string" && neonTag.test(m.content)) return prompt(m.content);
	});
	pi.registerMessageRenderer("Neon error", m => errorRow(String(m.content)));
	pi.registerMessageRenderer("Neon · Thinking", m => reply(String(m.content), true));
	pi.registerMessageRenderer("Neon · Tool completed", m => toolRow(String(m.content), "done"));
	pi.registerMessageRenderer("Neon · Tool failed", m => toolRow(String(m.content), "error"));
	const oldTypes = new Set<string>();
	function restore(_event: unknown, ctx: ExtensionContext) {
		if (ctx.agent.kind !== "main") return;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom_message" || oldTypes.has(entry.customType)) continue;
			if (!/^Neon (Medium|High|· Thinking)( · .+ reasoning tokens)?$/.test(entry.customType)) continue;
			oldTypes.add(entry.customType);
			pi.registerMessageRenderer(entry.customType, m =>
				reply(savedReply(String(m.content)), m.customType.startsWith("Neon · Thinking"), false, m.customType));
		}
	}
	pi.on("session_start", restore);
	pi.on("session_switch", restore);
}

// Tern opens the child in another OMP process. Snapshot it at session startup,
// not at the first prompt, since the original pane can continue independently.
async function forkNeon(_event: unknown, ctx: ExtensionContext) {
	if (ctx.agent.kind !== "main") return;
	const manager = ctx.sessionManager;
	const header = manager.getHeader();
	if (header?.forkTrigger !== "fork" || existsSync(join(mcpDir, "neon-sessions", header.id))) return;
	const request = forkRequest(header, manager.getBranch());
	if (!request) return;
	const child = Bun.spawn([...bridge, "--fork"], {
		cwd: ctx.cwd, stdin: new TextEncoder().encode(JSON.stringify(request)), stdout: "ignore", stderr: "pipe",
	});
	const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exit !== 0) {
		ctx.ui.notify(`Neon could not fork: ${error.trim()}. The next direct prompt will restore the branch history.`, "warning");
	}
}

export default function neon(pi: ExtensionAPI) {
	registerTranscript(pi);
	let active: AbortController | undefined;
	let activeClock: ReturnType<typeof progress> | undefined;
	const queue: (QueuedTurn | { session: string; native: string; images: Image[] })[] = [];

	function dispatchNext(ctx: ExtensionContext) {
		if (active || !ctx.isIdle()) return;
		const next = queue.shift();
		if (!next || ctx.sessionManager.getSessionId() !== next.session) return;
		if ("native" in next) {
			void pi.sendUserMessage([{ type: "text", text: next.native }, ...next.images]).catch(error => {
				ctx.ui.notify(`OMP prompt failed: ${error.message}`, "error");
				dispatchNext(ctx);
			});
		} else {
			startTurn(next, ctx);
		}
	}

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.agent.kind === "main" && queue.length) ctx.setTimeout(() => dispatchNext(ctx), 0);
	});

	function stop() {
		queue.length = 0;
		active?.abort();
		active = undefined;
		activeClock = undefined;
	}
	pi.on("session_shutdown", stop);
	pi.on("session_switch", stop);
	pi.on("session_branch", stop);
	pi.on("session_tree", stop);
	pi.on("session_start", forkNeon);
	pi.on("session_switch", forkNeon);
	pi.on("session_branch", forkNeon);

	// OMP persists this hidden companion with the accepted prompt. Rejected preparations
	// have no side effects on the branch cursor, and provider retries reuse the same images.
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason !== "prompt") return;
		const history = collectHistory(ctx.sessionManager.getBranch(), "omp");
		if (!history.text) return;
		const root = join(resolveLocalRoot(ctx, ctx.sessionManager.getSessionId()), "neon-history");
		const { note, images } = await handoff(history, root, nativeBudget(ctx, event.images ?? []));
		return { message: {
			customType: "neon.context", display: false, attribution: "agent",
			content: [{ type: "text", text: note }, ...images],
		} };
	});

	function startTurn(turn: QueuedTurn, ctx: ExtensionContext) {
		const { session, question, high, attachments, userText } = turn;
		const request = new AbortController();
		active = request;
		// Consume the input immediately. Long agy calls must not time out into normal dispatch.
		ctx.setTimeout(async () => {
			if (request.signal.aborted) return;
			const level = high ? "High" : "Medium";
			const show = (kind: "user" | "answer" | "thought" | "tool" | "error" | "result", text: string, details?: TurnDetails) => {
				if (active !== request || ctx.sessionManager.getSessionId() !== session) return;
				const images = kind === "user" ? attachments.flatMap(a => a.type === "image"
					? [{ type: a.type, data: a.data, mimeType: a.mimeType }] : []) : [];
				pi.sendMessage({
					customType: `neon.${kind}`, details, attribution: kind === "user" ? "user" : "agent",
					content: images.length ? [{ type: "text", text }, ...images] : text,
					display: kind !== "result", excludeFromContext: true,
				});
			};
			const hub = agentHub(ctx, request.signal);
			const tools = new Map<string, string>();
			const clock = progress(ctx, level, request.signal, queue.length);
			activeClock = clock;
			let block: { kind: "thought" | "answer"; id: string | null; text: string } | undefined;
			let checkpoint: string | undefined;
			let resumeFailed = false;
			const flush = (tokens = 0) => {
				if (!block || active !== request) return;
				ctx.ui.setWidget("neon", undefined);
				if (block.text.trim()) show(block.kind, block.text.trimEnd(), { level, tokens });
				block = undefined;
			};
			const removeEscListener = ctx.hasUI
				? ctx.ui.onTerminalInput(data => {
					if (active !== request || !escapeKey.test(data)) return undefined;
					queue.length = 0;
					flush();
					show("error", "Neon cancelled.");
					request.abort();
					return { consume: true };
				})
				: undefined;
			if (removeEscListener) {
				request.signal.addEventListener("abort", removeEscListener, { once: true });
			}
			const receive = (update: NeonEvent) => {
				if (request.signal.aborted) return;
				if (update.kind === "start") {
					clock.start(update.timeout);
				} else if (update.kind === "resumeFailed") {
					resumeFailed = true;
				} else if (update.kind === "plan") {
					clock.plan(update.steps);
				} else if (update.kind === "done") {
					flush(update.tokens);
					checkpoint = update.checkpoint;
					ctx.ui.setWidget("neon", undefined);
				} else if (update.kind === "result") {
					show("result", update.text);
				} else if (update.kind === "tool") {
					flush();
					const title = update.title || tools.get(update.id) || "Tool";
					if (update.status === "completed" || update.status === "failed") {
						tools.delete(update.id);
						show("tool", title, { level, failed: update.status === "failed" });
					} else {
						tools.set(update.id, title);
					}
					const current = tools.keys().next().value;
					clock.report(current ? "Running tool" : "Waiting", current);
					if (tools.size > 1 || (current && current !== update.id)) {
						ctx.ui.setWidget("neon", () => Array.from(tools.values(), t => toolRow(t, "running")));
					} else {
						ctx.ui.setWidget("neon", undefined);
					}
				} else if (update.kind === "thought" || update.kind === "answer") {
					clock.report(update.kind === "thought" ? "Thinking" : "Replying");
					if (block?.kind !== update.kind || block.id !== update.id) {
						flush();
						block = { ...update };
					} else {
						block.text += update.text;
					}
					const tail = block.text.slice(-800).split("\n").slice(-6).join("\n");
					ctx.ui.setWidget("neon", () => reply(tail, update.kind === "thought", true));
				} else {
					if (update.kind === "agentStart" || update.kind === "agentStep" || update.kind === "agentTool") {
						clock.report("Subagent", update.id);
					} else if (update.kind === "agentEnd") {
						clock.report("Waiting");
					}
					return hub.update(update);
				}
			};
			const runBridge = async (history: History) => {
				resumeFailed = false;
				const bytes = attachments.reduce((n, a) => n + (a.type === "image" ? imageBytes(a) : statSync(a.path).size), 0);
				if (bytes > ACP_LIMIT) throw new Error("Attachments exceed the 30 MiB ACP prompt limit.");
				const { note, images } = await handoff(history, join(resolveLocalRoot(ctx, session), "neon-history"), {
					model: { api: "google-generative-ai", id: high ? "gemini-4-neon-high" : "gemini-4-neon-medium" },
					count: 80 - attachments.length, bytes: ACP_LIMIT - bytes, tokens: 128_000,
				});
				if (request.signal.aborted) return;
				const child = Bun.spawn([...bridge, "--direct"], {
					cwd: ctx.cwd,
					stdin: new TextEncoder().encode(JSON.stringify({
						session,
						question,
						high,
						attachments: [...images.map(image => ({ ...image, kind: "history" })), ...attachments],
						historyNote: note, checkpoint: history.checkpoint,
					})),
					stdout: "pipe", stderr: "pipe", signal: request.signal,
				});
				const [exit, error] = await Promise.all([
					child.exited, new Response(child.stderr).text(), readEvents(child.stdout, receive),
				]);
				if (resumeFailed) return "resumeFailed" as const;
				if (exit !== 0 || !checkpoint) throw new Error(error.trim() || `Neon stream ended early (exit ${exit}).`);
				return "ok" as const;
			};
			try {
				const manager = ctx.sessionManager;
				await manager.ensureOnDisk();
				if (request.signal.aborted) return;
				const branch = manager.getBranch();
				show("user", userText);
				const outcome = await runBridge(collectHistory(branch, "neon"));
				if (outcome === "resumeFailed" && !request.signal.aborted) {
					await runBridge(collectHistory(branch, "neon", true));
				}
				if (checkpoint && active === request && !request.signal.aborted) pi.appendEntry("neon.sync", checkpoint);
			} catch (error) {
				if (!request.signal.aborted) {
					flush();
					request.abort();
					show("error", error instanceof Error ? error.message : String(error));
				}
			} finally {
				removeEscListener?.();
				if (!request.signal.aborted) clock.close();
				await hub.close();
				if (active === request) {
					active = undefined;
					activeClock = undefined;
					dispatchNext(ctx);
				}
			}
		}, 0);
	}

	pi.on("input", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const tag = neonTag.exec(event.text);
		if (!tag) {
			if (!active || event.text.startsWith("/")) return;
			queue.push({ session: ctx.sessionManager.getSessionId(), native: event.text, images: event.images ?? [] });
			activeClock?.setQueued(queue.length);
			return { handled: true };
		}

		const question = event.text.slice(tag[0].length);
		const images = event.images?.length ? [...event.images] : undefined;
		const high = Boolean(tag[1]);
		const session = ctx.sessionManager.getSessionId();
		if (!question.trim() && !images?.length) {
			ctx.ui.notify("Enter a question or attach a file after @neon or @neon high.", "warning");
			return { handled: true };
		}
		const attachments = collectAttachments(question, images, ctx, session);
		const userText = images?.length && !/\[(Image|Video) #\d+/.test(event.text)
			? `${event.text.trimEnd()} [${images.length} attachment${images.length === 1 ? "" : "s"}]`.trim()
			: event.text;
		const turn: QueuedTurn = { session, question, high, attachments, userText };

		if (active || !ctx.isIdle()) {
			queue.push(turn);
			activeClock?.setQueued(queue.length);
			ctx.ui.notify(`Queued for Neon (${queue.length} pending).`, "info");
			return { handled: true };
		}

		startTurn(turn, ctx);
		return { handled: true };
	});
}
