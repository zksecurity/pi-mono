import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import {
	convertMessages as convertOpenAIMessages,
	stream as streamOpenAICompletions,
} from "../src/api/openai-completions.ts";
import { normalizeContext } from "../src/compat.ts";
import type { AssistantMessage, Context, Message, Model, Tool } from "../src/types.ts";

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

const READ_TOOL: Tool = {
	name: "read",
	description: "Read a file",
	parameters: Type.Object({ path: Type.String() }),
};

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const ANTHROPIC_MODEL: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 64000,
};

const BEDROCK_CLAUDE_MODEL: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
	name: "Claude Sonnet 4.5 (US)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 64000,
};

function makeOpenAICompatModel(requiresAssistantAfterToolResult = false): Model<"openai-completions"> {
	return {
		id: "anthropic/claude-sonnet-4.5",
		name: "Claude Sonnet 4.5",
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		compat: {
			cacheControlFormat: "anthropic",
			requiresAssistantAfterToolResult,
		},
	};
}

function makeAssistantMessage(
	content: AssistantMessage["content"],
	model: Model<any> = ANTHROPIC_MODEL,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: EMPTY_USAGE,
		stopReason: "toolUse",
		timestamp: 2,
	};
}

async function captureAnthropicPayload(
	context: Context,
	options: {
		apiKey?: string;
		model?: Model<"anthropic-messages">;
		nativeTools?: { webSearch?: Record<string, never> };
	} = {},
): Promise<any> {
	let captured: any;
	const s = streamAnthropic(options.model ?? ANTHROPIC_MODEL, normalizeContext(context), {
		apiKey: options.apiKey ?? "sk-ant-api03-test",
		cacheRetention: "short",
		nativeTools: options.nativeTools,
		onPayload: (payload) => {
			captured = payload;
			throw new PayloadCaptured();
		},
	});
	await s.result();
	expect(captured).toBeDefined();
	return captured;
}

async function captureOpenAIPayload(model: Model<"openai-completions">, context: Context): Promise<any> {
	let captured: any;
	const s = streamOpenAICompletions(model, normalizeContext(context), {
		apiKey: "test-key",
		cacheRetention: "short",
		onPayload: (payload) => {
			captured = payload;
			throw new PayloadCaptured();
		},
	});
	await s.result();
	expect(captured).toBeDefined();
	return captured;
}

async function captureBedrockPayload(context: Context): Promise<any> {
	let captured: any;
	const s = streamBedrock(BEDROCK_CLAUDE_MODEL, normalizeContext(context), {
		cacheRetention: "short",
		region: "us-east-1",
		signal: AbortSignal.abort(),
		onPayload: (payload) => {
			captured = payload;
		},
	});
	await s.result();
	expect(captured).toBeDefined();
	return captured;
}

function countAnthropicCacheControls(payload: any): number {
	let count = 0;
	const walk = (value: unknown): void => {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const item of value) walk(item);
			return;
		}
		if ("cache_control" in value && (value as Record<string, unknown>).cache_control) {
			count++;
		}
		for (const child of Object.values(value)) {
			walk(child);
		}
	};
	walk(payload);
	return count;
}

describe("UserMessage.cacheControl: false", () => {
	describe("anthropic-messages", () => {
		it("places cache_control on preceding tool_result instead of trailing cacheControl: false user message", async () => {
			const messages: Message[] = [
				{ role: "user", content: "Inspect main.ts", timestamp: 1 },
				makeAssistantMessage([{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "main.ts" } }]),
				{
					role: "toolResult",
					toolCallId: "toolu_1",
					toolName: "read",
					content: [{ type: "text", text: "export const ok = true;" }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "user",
					content: "Current runtime state: 1 open task",
					timestamp: 4,
					cacheControl: false,
				},
			];

			const payload = await captureAnthropicPayload({
				systemPrompt: "You are a helpful assistant.",
				tools: [READ_TOOL],
				messages,
			});

			expect(payload.messages).toHaveLength(4);
			expect(payload.messages[2].role).toBe("user");
			expect(payload.messages[2].content[0].type).toBe("tool_result");
			expect(payload.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
			expect(payload.messages[3]).toEqual({
				role: "user",
				content: "Current runtime state: 1 open task",
			});
		});

		it("places cache_control on preceding user message (e.g. compaction summary) and skips multiple non-cacheable tail messages", async () => {
			const messages: Message[] = [
				{ role: "user", content: "Compaction summary of earlier work.", timestamp: 1 },
				{ role: "user", content: "Current runtime state #1", timestamp: 2, cacheControl: false },
				{ role: "user", content: "Should I compact?", timestamp: 3, cacheControl: false },
			];

			const payload = await captureAnthropicPayload({
				systemPrompt: "System",
				messages,
			});

			expect(payload.messages).toHaveLength(3);
			expect(payload.messages[0].content).toEqual([
				{
					type: "text",
					text: "Compaction summary of earlier work.",
					cache_control: { type: "ephemeral" },
				},
			]);
			expect(payload.messages[1].content).toBe("Current runtime state #1");
			expect(payload.messages[2].content).toBe("Should I compact?");
		});

		it("never places cache_control on trailing flushed pendingSystemMessages after a cacheControl: false message", async () => {
			const midSystemModel: Model<"anthropic-messages"> = {
				...ANTHROPIC_MODEL,
				compat: {
					...ANTHROPIC_MODEL.compat,
					supportsMidConvoSystemMessages: true,
				},
			};
			const messages: Message[] = [
				{ role: "user", content: "Start audit", timestamp: 1 },
				{ role: "system", content: "Mid-convo update", timestamp: 2 },
				{ role: "user", content: "Ephemeral state", timestamp: 3, cacheControl: false },
			];

			const payload = await captureAnthropicPayload(
				{
					systemPrompt: "Initial system",
					messages,
				},
				{ model: midSystemModel },
			);

			// Wire order is [user("Start audit"), user("Ephemeral state"), system("Mid-convo update")]
			expect(payload.messages).toHaveLength(3);
			expect(payload.messages[0].content).toEqual([
				{ type: "text", text: "Start audit", cache_control: { type: "ephemeral" } },
			]);
			expect(payload.messages[1].content).toBe("Ephemeral state");
			expect(payload.messages[2].role).toBe("system");
			expect(payload.messages[2].content[0].cache_control).toBeUndefined();
		});

		it("falls back to assistant text/tool_use block (skipping thinking) when assistant precedes cacheControl: false", async () => {
			const messages: Message[] = [
				{ role: "user", content: "Explain this", timestamp: 1 },
				makeAssistantMessage([
					{ type: "thinking", thinking: "Thinking...", thinkingSignature: "sig_1" },
					{ type: "text", text: "Here is the explanation." },
				]),
				{ role: "user", content: "Ephemeral probe", timestamp: 3, cacheControl: false },
			];

			const payload = await captureAnthropicPayload({
				systemPrompt: "System",
				messages,
			});

			expect(payload.messages[1].role).toBe("assistant");
			expect(payload.messages[1].content[0].type).toBe("thinking");
			expect(payload.messages[1].content[0].cache_control).toBeUndefined();
			expect(payload.messages[1].content[1]).toEqual({
				type: "text",
				text: "Here is the explanation.",
				cache_control: { type: "ephemeral" },
			});
			expect(payload.messages[2].content).toBe("Ephemeral probe");
		});

		it("does not mutate frozen serverToolUse responses and falls through to earlier user message when assistant has no cacheable blocks", async () => {
			const frozenResponse = Object.freeze({
				type: "web_search_tool_result",
				tool_use_id: "srvtoolu_1",
				content: [],
			});
			const messages: Message[] = [
				{ role: "user", content: "Search docs", timestamp: 1 },
				makeAssistantMessage([
					{ type: "thinking", thinking: "Searching...", thinkingSignature: "sig_1" },
					{
						type: "serverToolUse",
						id: "srvtoolu_1",
						toolType: "web_search",
						args: { query: "test" },
						response: frozenResponse,
					},
				]),
				{ role: "user", content: "Ephemeral state", timestamp: 3, cacheControl: false },
			];

			const payload = await captureAnthropicPayload(
				{
					systemPrompt: "System",
					messages,
				},
				{ nativeTools: { webSearch: {} } },
			);

			expect(payload.messages[0].content).toEqual([
				{ type: "text", text: "Search docs", cache_control: { type: "ephemeral" } },
			]);
			expect(frozenResponse).not.toHaveProperty("cache_control");
			expect(payload.messages[2].content).toBe("Ephemeral state");
		});

		it("keeps total cache_control blocks within Anthropic's 4-block limit on OAuth tokens", async () => {
			const messages: Message[] = [
				{ role: "user", content: "Initial task", timestamp: 1 },
				makeAssistantMessage([{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.ts" } }]),
				{
					role: "toolResult",
					toolCallId: "toolu_1",
					toolName: "read",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 3,
				},
				{ role: "user", content: "Ephemeral state", timestamp: 4, cacheControl: false },
			];

			const payload = await captureAnthropicPayload(
				{
					systemPrompt: "System prompt",
					tools: [READ_TOOL],
					messages,
				},
				{ apiKey: "sk-ant-oat01-fake-oauth-token" },
			);

			expect(countAnthropicCacheControls(payload)).toBe(4);
			expect(payload.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
			expect(payload.messages[3].content).toBe("Ephemeral state");
		});

		it("omits conversation cache_control when all messages opt out, while keeping system cache_control", async () => {
			const payload = await captureAnthropicPayload({
				systemPrompt: "System prompt",
				messages: [{ role: "user", content: "Only ephemeral", timestamp: 1, cacheControl: false }],
			});

			expect(payload.system[0].cache_control).toEqual({ type: "ephemeral" });
			expect(payload.messages[0]).toEqual({ role: "user", content: "Only ephemeral" });
		});

		it("preserves existing behavior for normal requests without cacheControl: false", async () => {
			const payload = await captureAnthropicPayload({
				systemPrompt: "System prompt",
				messages: [
					{ role: "user", content: "Hello", timestamp: 1 },
					makeAssistantMessage([{ type: "text", text: "Hi" }]),
				],
			});

			expect(payload.messages[0].content).toBe("Hello");
			expect(payload.messages[1].content[0].cache_control).toBeUndefined();
		});
	});

	describe("openai-completions (cacheControlFormat: anthropic)", () => {
		it("places cache_control on preceding tool message and skips synthetic assistant bridge when requiresAssistantAfterToolResult is true", async () => {
			const model = makeOpenAICompatModel(true);
			const messages: Message[] = [
				{ role: "user", content: "Inspect main.ts", timestamp: 1 },
				makeAssistantMessage(
					[{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "main.ts" } }],
					model,
				),
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "read",
					content: [{ type: "text", text: "export const ok = true;" }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "user",
					content: "Current runtime state",
					timestamp: 4,
					cacheControl: false,
				},
			];

			const payload = await captureOpenAIPayload(model, {
				systemPrompt: "System prompt",
				tools: [READ_TOOL],
				messages,
			});

			// [system, user, assistant(toolCall), tool, synthetic assistant bridge, user(ephemeral)]
			expect(payload.messages).toHaveLength(6);
			expect(payload.messages[3].role).toBe("tool");
			expect(payload.messages[3].content).toEqual([
				{ type: "text", text: "export const ok = true;", cache_control: { type: "ephemeral" } },
			]);
			expect(payload.messages[4]).toEqual({
				role: "assistant",
				content: "I have processed the tool results.",
			});
			expect(payload.messages[5]).toEqual({
				role: "user",
				content: "Current runtime state",
			});

			// Exported convertMessages signature remains unchanged.
			const converted = convertOpenAIMessages(model, normalizeContext({ systemPrompt: "System prompt", messages }), {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsReasoningEffort: false,
				supportsUsageInStreaming: true,
				maxTokensField: "max_completion_tokens",
				requiresToolResultName: false,
				requiresAssistantAfterToolResult: true,
				requiresThinkingAsText: false,
				thinkingFormat: "openai",
				supportsStrictMode: false,
				requiresNonNullAssistantContent: false,
				supportsMidConvoSystemMessages: false,
				supportsMidConvoToolAdditions: false,
				supportsOpenAIGrammarTools: false,
				cacheControlFormat: "anthropic",
				supportsLongCacheRetention: false,
			} as any);
			expect(Array.isArray(converted)).toBe(true);
		});
	});

	describe("bedrock-converse-stream", () => {
		it("places cachePoint on preceding USER toolResult instead of trailing cacheControl: false user message", async () => {
			const messages: Message[] = [
				{ role: "user", content: "Inspect main.ts", timestamp: 1 },
				makeAssistantMessage(
					[{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "main.ts" } }],
					BEDROCK_CLAUDE_MODEL,
				),
				{
					role: "toolResult",
					toolCallId: "toolu_1",
					toolName: "read",
					content: [{ type: "text", text: "export const ok = true;" }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "user",
					content: "Current runtime state",
					timestamp: 4,
					cacheControl: false,
				},
			];

			const payload = await captureBedrockPayload({
				systemPrompt: "System prompt",
				tools: [READ_TOOL],
				messages,
			});

			expect(payload.messages).toHaveLength(4);
			expect(payload.messages[2].role).toBe("user");
			expect(payload.messages[2].content.at(-1)).toEqual({
				cachePoint: { type: "default" },
			});
			expect(payload.messages[3].role).toBe("user");
			expect(payload.messages[3].content.some((block: any) => "cachePoint" in block)).toBe(false);
		});

		it("falls back to earlier USER message when assistant precedes cacheControl: false", async () => {
			const messages: Message[] = [
				{ role: "user", content: "Explain this", timestamp: 1 },
				makeAssistantMessage([{ type: "text", text: "Here is the answer." }], BEDROCK_CLAUDE_MODEL),
				{ role: "user", content: "Ephemeral probe", timestamp: 3, cacheControl: false },
			];

			const payload = await captureBedrockPayload({
				systemPrompt: "System prompt",
				messages,
			});

			expect(payload.messages[0].content.at(-1)).toEqual({
				cachePoint: { type: "default" },
			});
			expect(payload.messages[1].content.some((block: any) => "cachePoint" in block)).toBe(false);
			expect(payload.messages[2].content.some((block: any) => "cachePoint" in block)).toBe(false);
		});
	});
});
