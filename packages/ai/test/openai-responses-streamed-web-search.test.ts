import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import {
	convertResponsesMessages,
	prepareResponsesPrompt,
	processResponsesStream,
} from "../src/api/openai-responses-shared.ts";
import type { AssistantMessage, AssistantMessageEvent, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function createModel(): Model<"openai-responses"> {
	return {
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	};
}

function createOutput(model: Model<"openai-responses">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function webSearchItem(id: string, actionType?: string): Record<string, unknown> {
	return {
		type: "web_search_call",
		id,
		status: "completed",
		...(actionType ? { action: { type: actionType } } : {}),
	};
}

function completedEvent(output: unknown[]): ResponseStreamEvent {
	return {
		type: "response.completed",
		sequence_number: 100,
		response: {
			id: "resp_ws",
			status: "completed",
			output,
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				input_tokens_details: { cached_tokens: 0 },
			},
		},
	} as unknown as ResponseStreamEvent;
}

function itemEvents(kind: "added" | "done", index: number, item: Record<string, unknown>): ResponseStreamEvent {
	return {
		type: `response.output_item.${kind}`,
		sequence_number: index,
		output_index: index,
		item,
	} as unknown as ResponseStreamEvent;
}

async function run(events: ResponseStreamEvent[]): Promise<AssistantMessage> {
	const model = createModel();
	const output = createOutput(model);
	const stream = new AssistantMessageEventStream();
	async function* gen(): AsyncIterable<ResponseStreamEvent> {
		yield* events;
	}
	await processResponsesStream(gen(), output, stream, model);
	return output;
}

describe("web search counting from streamed output items", () => {
	it("counts streamed web_search_call items when the terminal output is empty (Codex shape)", async () => {
		const output = await run([
			itemEvents("added", 0, webSearchItem("ws_1")),
			itemEvents("done", 0, webSearchItem("ws_1", "search")),
			itemEvents("added", 1, webSearchItem("ws_2")),
			itemEvents("done", 1, webSearchItem("ws_2", "search")),
			completedEvent([]),
		]);
		expect(output.usage.extras).toEqual({ webSearch: 2 });
		expect(output.usage.cost.extras).toEqual({ webSearch: 0.02 });
	});

	it("prefers the terminal output when it carries the items (api.openai.com shape)", async () => {
		const output = await run([
			itemEvents("added", 0, webSearchItem("ws_1")),
			itemEvents("done", 0, webSearchItem("ws_1", "search")),
			completedEvent([webSearchItem("ws_1", "search")]),
		]);
		expect(output.usage.extras).toEqual({ webSearch: 1 });
	});

	it("applies the same action filter to streamed items: open_page is not billed", async () => {
		const output = await run([
			itemEvents("added", 0, webSearchItem("ws_1")),
			itemEvents("done", 0, webSearchItem("ws_1", "open_page")),
			completedEvent([]),
		]);
		expect(output.usage.extras).toBeUndefined();
	});

	it("counts nothing when no web_search_call items streamed", async () => {
		const output = await run([completedEvent([])]);
		expect(output.usage.extras).toBeUndefined();
	});
});

describe("web_search_call capture and stateless multi-turn replay", () => {
	it("captures web_search_call as a ServerToolUse block in stream order and emits servertooluse events", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const emitted: AssistantMessageEvent[] = [];
		const drain = (async () => {
			for await (const ev of stream) emitted.push(ev);
		})();

		const action = {
			type: "search",
			query: "RFC 9380 title",
			queries: ["RFC 9380 title"],
			sources: [{ type: "url", url: "https://www.rfc-editor.org/rfc/rfc9380" }],
		};
		const doneSearchItem = {
			type: "web_search_call",
			id: "ws_abc123",
			status: "completed",
			action,
			results: [
				{ title: "RFC 9380", url: "https://www.rfc-editor.org/rfc/rfc9380", snippet: "Hashing to Elliptic Curves" },
			],
		};

		async function* gen(): AsyncIterable<ResponseStreamEvent> {
			yield itemEvents("added", 0, {
				type: "web_search_call",
				id: "ws_abc123",
				status: "in_progress",
			});
			yield itemEvents("done", 0, doneSearchItem);
			yield itemEvents("added", 1, {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "in_progress",
				content: [],
			});
			yield itemEvents("done", 1, {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "RFC 9380 is Hashing to Elliptic Curves.", annotations: [] }],
			});
			yield completedEvent([]);
		}

		await processResponsesStream(gen(), output, stream, model);
		stream.end(output);
		await drain;

		expect(output.stopReason).toBe("stop");
		expect(output.content).toHaveLength(2);
		expect(output.content[0]).toEqual({
			type: "serverToolUse",
			id: "ws_abc123",
			toolType: "web_search_call",
			args: action,
			response: doneSearchItem,
		});
		expect(output.content[1]).toMatchObject({
			type: "text",
			text: "RFC 9380 is Hashing to Elliptic Curves.",
		});

		const serverEvents = emitted.filter((e) => e.type === "servertooluse");
		expect(serverEvents).toHaveLength(2);
		expect(serverEvents[0]).toMatchObject({
			type: "servertooluse",
			contentIndex: 0,
			block: { type: "serverToolUse", id: "ws_abc123", toolType: "web_search_call" },
		});
		expect(serverEvents[1]).toMatchObject({
			type: "servertooluse",
			contentIndex: 0,
			block: {
				type: "serverToolUse",
				id: "ws_abc123",
				toolType: "web_search_call",
				args: action,
				response: doneSearchItem,
			},
		});
	});

	it("replays same-model web_search_call items without provider-only results when nativeWebSearch is enabled", () => {
		const model = createModel();
		const action = {
			type: "search",
			query: "RFC 9380 title",
			queries: ["RFC 9380 title"],
			sources: [{ type: "url", url: "https://www.rfc-editor.org/rfc/rfc9380" }],
		};
		const assistant: AssistantMessage = {
			...createOutput(model),
			stopReason: "stop",
			content: [
				{
					type: "serverToolUse",
					id: "ws_abc123",
					toolType: "web_search_call",
					args: action,
					response: {
						type: "web_search_call",
						id: "ws_abc123",
						status: "completed",
						action,
						results: [{ title: "RFC 9380", url: "https://www.rfc-editor.org/rfc/rfc9380" }],
					},
				},
				{
					type: "text",
					text: "RFC 9380 is Hashing to Elliptic Curves.",
				},
			],
		};
		const context = normalizeContext({
			messages: [
				{ role: "user" as const, content: "What is RFC 9380?", timestamp: 1 },
				assistant,
				{ role: "user" as const, content: "What did you search?", timestamp: 2 },
			],
		});

		const prepared = prepareResponsesPrompt(model, context, new Set(["openai"]), {
			nativeWebSearch: true,
		});
		expect(prepared.input).toContainEqual({
			type: "web_search_call",
			id: "ws_abc123",
			status: "completed",
			action,
		});
		const replayedSearch = prepared.input.find(
			(item) => typeof item === "object" && item !== null && "type" in item && item.type === "web_search_call",
		);
		expect(replayedSearch).toBeDefined();
		expect("results" in (replayedSearch as unknown as Record<string, unknown>)).toBe(false);

		// Disabled nativeWebSearch omits web_search_call from replay
		const withoutSearch = convertResponsesMessages(model, context, new Set(["openai"]), {});
		expect(withoutSearch.some((item) => "type" in item && item.type === "web_search_call")).toBe(false);

		// replayReasoning: false (e.g. Meta Muse) omits web_search_call from replay
		const noReasoning = convertResponsesMessages(model, context, new Set(["openai"]), {
			nativeWebSearch: true,
			replayReasoning: false,
		});
		expect(noReasoning.some((item) => "type" in item && item.type === "web_search_call")).toBe(false);

		// Different model omits web_search_call from replay
		const otherModel = { ...model, id: "gpt-5.4" };
		const crossModel = convertResponsesMessages(otherModel, context, new Set(["openai"]), {
			nativeWebSearch: true,
		});
		expect(crossModel.some((item) => "type" in item && item.type === "web_search_call")).toBe(false);
	});

	it("skips foreign provider serverToolUse blocks and unfinished web_search_call blocks during replay", () => {
		const model = createModel();
		const assistant: AssistantMessage = {
			...createOutput(model),
			stopReason: "stop",
			content: [
				{
					type: "serverToolUse",
					id: "srvtoolu_123",
					toolType: "web_search",
					args: { query: "anthropic search" },
					response: { type: "web_search_tool_result", tool_use_id: "srvtoolu_123", content: [] },
				},
				{
					type: "serverToolUse",
					id: "ws_unfinished",
					toolType: "web_search_call",
					args: { type: "search", query: "still running" },
					response: { type: "web_search_call", id: "ws_unfinished", status: "in_progress" },
				},
				{ type: "text", text: "Done." },
			],
		};
		const input = convertResponsesMessages(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }, assistant] }),
			new Set(["openai"]),
			{ nativeWebSearch: true },
		);
		expect(input.some((item) => "type" in item && item.type === "web_search_call")).toBe(false);
	});

	it("backfills web_search_call action from response.completed when omitted from output_item.done", async () => {
		const action = { type: "search", query: "backfilled query" };
		const output = await run([
			itemEvents("added", 0, { type: "web_search_call", id: "ws_bf", status: "in_progress" }),
			itemEvents("done", 0, { type: "web_search_call", id: "ws_bf", status: "completed" }),
			completedEvent([{ type: "web_search_call", id: "ws_bf", status: "completed", action }]),
		]);
		expect(output.content[0]).toEqual({
			type: "serverToolUse",
			id: "ws_bf",
			toolType: "web_search_call",
			args: action,
			response: { type: "web_search_call", id: "ws_bf", status: "completed", action },
		});
	});
});
