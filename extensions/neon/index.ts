import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionAgentRunContext, ExtensionAgentStarted } from "@oh-my-pi/pi-coding-agent";
import { jsx, signal } from "@oh-my-pi/pi-tui";

const uv = Bun.which("uv") ?? join(homedir(), ".local/bin/uv");
const bridge = join(homedir(), ".omp/agent/mcp/neon.py");
const neonTag = /^\s*@[ \t]*neon(?=\s|$)(?:[ \t]+(high)(?=\s|$))?\s*/i;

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
	| { kind: "done"; tokens: number }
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

// Keep the clock separate from the live reply. Only bridge events advance
// the last-activity time; animation and redraws never count as progress.
function progress(ctx: ExtensionContext, level: string, abort: AbortSignal) {
	const start = performance.now();
	let phase = "Connecting", phaseId = phase, since = start;
	let last = start, activity = "Request sent", timeout = 0, count = "";
	const label = signal<{ t: string }[]>([]);
	const detail = signal<{ t: string; s: string }[]>([]);
	const seconds = (ms: number) => Math.floor(ms / 1000);
	function tick() {
		const now = performance.now();
		const idle = seconds(now - last);
		const warning = idle >= 180;
		label.set([{ t: `Neon ${level} · ${phase} ${duration(seconds(now - since))} · Total ${duration(seconds(now - start))}${count}` }]);
		const countdown = timeout ? ` · Timeout in ${duration(Math.max(0, timeout - idle))}` : "";
		detail.set(warning ? [
			{ t: `No updates for ${duration(idle)}${countdown}`, s: "warning" },
			{ t: ` · Last: ${activity}`, s: "muted" },
		] : [{ t: `Last: ${activity} · ${duration(idle)} ago`, s: "muted" }]);
	}
	tick();
	ctx.ui.setWidget("neon.progress", () => jsx("col", { children: [
		jsx("spinner", { style: "braille", label }, "clock"),
		jsx("text", { spans: detail, wrap: "word" }, "activity"),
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

	function report(next: string, message: string, id = next) {
		const now = performance.now();
		const refresh = id !== phaseId || message !== activity || now - last >= 1000;
		if (id !== phaseId) since = now;
		phase = next;
		phaseId = id;
		last = now;
		activity = message;
		if (refresh) tick();
	}
	return {
		close,
		start(seconds: number) {
			timeout = seconds;
			report("Waiting", "Bridge started");
		},
		plan(steps: PlanStep[]) {
			count = showPlan(ctx, steps);
			report("Planning", "Plan updated");
		},
		report,
	};
}

// An older bridge stored its wire events verbatim. Decode only complete event streams.
function savedReply(text: string) {
	if (!text.startsWith('{"kind":') || !text.includes("\n")) return text;
	let answer = "";
	const lines = text.trimEnd().split("\n");
	try {
		for (const [i, line] of lines.entries()) {
			const event = JSON.parse(line);
			if (event?.kind === "answer" && typeof event.text === "string") answer += event.text;
			else if (event?.kind === "done" && i === lines.length - 1 && answer) return answer;
			else return text;
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return text;
}

function registerTranscript(pi: ExtensionAPI) {
	const prompt = (text: string) => jsx("card", {
		role: "omp.user", tone: "user", children: jsx("md", { text }),
	});
	pi.registerMessageRenderer("neon.user", m => prompt(String(m.content)));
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

export default function neon(pi: ExtensionAPI) {
	registerTranscript(pi);
	let active: AbortController | undefined;

	function stop() {
		active?.abort();
		active = undefined;
	}
	pi.on("session_shutdown", stop);
	pi.on("session_switch", stop);
	pi.on("session_branch", stop);

	pi.on("input", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const tag = neonTag.exec(event.text);
		if (!tag) return;

		const question = event.text.slice(tag[0].length);
		const high = Boolean(tag[1]);
		const session = ctx.sessionManager.getSessionId();
		if (active || !question || event.images?.length) {
			ctx.ui.notify(active ? "Neon is busy. Wait for its reply." : event.images?.length
				? "For Neon, include an image file path instead of an attachment."
				: "Enter a question after @neon or @neon high.", "warning");
			return { handled: true };
		}

		const request = new AbortController();
		active = request;
		// Consume the input immediately. Long agy calls must not time out into normal dispatch.
		ctx.setTimeout(async () => {
			if (request.signal.aborted) return;
			const level = high ? "High" : "Medium";
			const show = (kind: "user" | "answer" | "thought" | "tool" | "error", content: string, details?: TurnDetails) => {
				if (active !== request || ctx.sessionManager.getSessionId() !== session) return;
				pi.sendMessage({
					customType: `neon.${kind}`, content, details, attribution: kind === "user" ? "user" : "agent",
					display: true, excludeFromContext: true,
				});
			};
			const hub = agentHub(ctx, request.signal);
			const tools = new Map<string, string>();
			const clock = progress(ctx, level, request.signal);
			let block: { kind: "thought" | "answer"; id: string | null; text: string } | undefined;
			let done = false;
			const flush = (tokens = 0) => {
				if (!block || active !== request) return;
				ctx.ui.setWidget("neon", undefined);
				if (block.text.trim()) show(block.kind, block.text.trimEnd(), { level, tokens });
				block = undefined;
			};
			const receive = (update: NeonEvent) => {
				if (request.signal.aborted) return;
				if (update.kind === "start") {
					clock.start(update.timeout);
				} else if (update.kind === "plan") {
					clock.plan(update.steps);
				} else if (update.kind === "done") {
					flush(update.tokens);
					done = true;
					ctx.ui.setWidget("neon", undefined);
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
					const status = update.status?.replaceAll("_", " ") ?? "started";
					clock.report(current ? "Running tool" : "Waiting", `${title} · ${status}`, current);
					if (tools.size > 1 || (current && current !== update.id)) {
						ctx.ui.setWidget("neon", () => Array.from(tools.values(), t => toolRow(t, "running")));
					} else {
						ctx.ui.setWidget("neon", undefined);
					}
				} else if (update.kind === "thought" || update.kind === "answer") {
					if (update.kind === "thought") clock.report("Thinking", "Reasoning update");
					else clock.report("Replying", "Response update");
					if (block?.kind !== update.kind || block.id !== update.id) {
						flush();
						block = { ...update };
					} else {
						block.text += update.text;
					}
					const tail = block.text.slice(-800).split("\n").slice(-6).join("\n");
					ctx.ui.setWidget("neon", () => reply(tail, update.kind === "thought", true));
				} else {
					if (update.kind === "agentStart") clock.report("Subagent", update.role, update.id);
					if (update.kind === "agentStep") clock.report("Subagent", "Subagent step", update.id);
					if (update.kind === "agentTool") clock.report("Subagent", `${update.name} · ${update.status}`, update.id);
					if (update.kind === "agentEnd") clock.report("Waiting", `Subagent · ${update.status}`);
					return hub.update(update);
				}
			};
			try {
				show("user", event.text);
				// Custom rows alone do not create a transcript in a fresh session.
				const manager = ctx.sessionManager;
				if ("ensureOnDisk" in manager && typeof manager.ensureOnDisk === "function") {
					await manager.ensureOnDisk();
				}
				if (request.signal.aborted) return;
				const child = Bun.spawn([uv, "run", "--no-config", "--no-env-file", "--no-project", "--script", bridge, "--direct"], {
					cwd: ctx.cwd,
					stdin: new TextEncoder().encode(JSON.stringify({ session, question, high })),
					stdout: "pipe", stderr: "pipe", signal: request.signal,
				});
				const [exit, error] = await Promise.all([
					child.exited, new Response(child.stderr).text(), readEvents(child.stdout, receive),
				]);
				if (exit !== 0 || !done) throw new Error(error.trim() || `Neon stream ended early (exit ${exit}).`);
			} catch (error) {
				if (!request.signal.aborted) {
					flush();
					request.abort();
					show("error", error instanceof Error ? error.message : String(error));
				}
			} finally {
				if (!request.signal.aborted) clock.close();
				if (active === request) active = undefined;
				await hub.close();
			}
		}, 0);
		return { handled: true };
	});
}
