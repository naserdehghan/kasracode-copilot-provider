import * as vscode from 'vscode';
import { reportThinking } from './reasoning';

// ---------- OpenAI wire types (subset) ----------

export interface OpenAIModel {
	id: string;
	object?: string;
	owned_by?: string;
	name?: string;
	family?: string;
	root?: string;
	description?: string;
	/** e.g. "image" / "video" for non-chat models. */
	type?: string;
	/** "hide" marks models the gateway does not want listed. */
	visibility?: string;
	/** "responses" when the model is served via the OpenAI Responses API. */
	api_format?: string;
	supported_endpoints?: string[];
	output_modalities?: string[];
	// Non-standard fields some gateways expose; all optional.
	context_length?: number;
	context_window?: number;
	max_context_length?: number;
	max_input_tokens?: number;
	max_output_tokens?: number;
	max_completion_tokens?: number;
	capabilities?: Record<string, unknown>;
	input_modalities?: string[];
	modalities?: string[] | { input?: string[] };
	architecture?: { input_modalities?: string[] };
	top_provider?: { context_length?: number; max_completion_tokens?: number };
}

type ContentPart =
	| { type: 'text'; text: string }
	| { type: 'image_url'; image_url: { url: string } };

interface ToolCall {
	id: string;
	type: 'function';
	function: { name: string; arguments: string };
}

export type OpenAIMessage =
	| { role: 'system'; content: string }
	| { role: 'user'; content: string | ContentPart[]; name?: string }
	| { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; name?: string }
	| { role: 'tool'; tool_call_id: string; content: string };

export interface OpenAITool {
	type: 'function';
	function: { name: string; description?: string; parameters: object };
}

// ---------- Request conversion ----------

// LanguageModelChatMessageRole: User = 1, Assistant = 2. System (3) is not in the
// stable API yet, but Copilot may still send it.
const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;

const decoder = new TextDecoder();

/** Extracts plain text from the content of a tool result (or any unknown part list). */
export function partsToText(parts: readonly unknown[]): string {
	const out: string[] = [];
	for (const p of parts) {
		if (p instanceof vscode.LanguageModelTextPart) {
			out.push(p.value);
		} else if (p instanceof vscode.LanguageModelDataPart) {
			if (!p.mimeType.startsWith('image/')) {
				out.push(decoder.decode(p.data));
			}
		} else if (typeof p === 'string') {
			out.push(p);
		} else if (p && typeof p === 'object' && typeof (p as { value?: unknown }).value === 'string') {
			// e.g. LanguageModelPromptTsxPart-like objects
			out.push((p as { value: string }).value);
		} else if (p !== undefined && p !== null) {
			try {
				out.push(JSON.stringify(p));
			} catch {
				/* ignore */
			}
		}
	}
	return out.join('');
}

export function convertMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): OpenAIMessage[] {
	const result: OpenAIMessage[] = [];

	for (const msg of messages) {
		const role = msg.role as number;
		const name = msg.name || undefined;

		if (role === ROLE_SYSTEM) {
			const text = partsToText(msg.content);
			if (text) {
				result.push({ role: 'system', content: text });
			}
			continue;
		}

		if (role === ROLE_ASSISTANT) {
			let text = '';
			const toolCalls: ToolCall[] = [];
			for (const part of msg.content) {
				if (part instanceof vscode.LanguageModelTextPart) {
					text += part.value;
				} else if (part instanceof vscode.LanguageModelToolCallPart) {
					toolCalls.push({
						id: part.callId,
						type: 'function',
						function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
					});
				}
				// Other parts (thinking, data) are not replayed to the API.
			}
			if (!text && toolCalls.length === 0) {
				continue;
			}
			result.push({
				role: 'assistant',
				content: text || null,
				...(toolCalls.length ? { tool_calls: toolCalls } : {}),
				...(name ? { name } : {}),
			});
			continue;
		}

		// User (default). Tool results must be sent as separate `tool` messages that
		// directly follow the assistant message with the matching tool_calls.
		const toolMessages: OpenAIMessage[] = [];
		const content: ContentPart[] = [];
		for (const part of msg.content) {
			if (part instanceof vscode.LanguageModelToolResultPart) {
				toolMessages.push({ role: 'tool', tool_call_id: part.callId, content: partsToText(part.content) });
			} else if (part instanceof vscode.LanguageModelTextPart) {
				content.push({ type: 'text', text: part.value });
			} else if (part instanceof vscode.LanguageModelDataPart) {
				if (part.mimeType.startsWith('image/')) {
					const b64 = Buffer.from(part.data).toString('base64');
					content.push({ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${b64}` } });
				} else {
					content.push({ type: 'text', text: decoder.decode(part.data) });
				}
			}
		}
		result.push(...toolMessages);
		if (content.length) {
			const onlyText = content.every(c => c.type === 'text');
			result.push({
				role: 'user',
				content: onlyText ? content.map(c => (c as { text: string }).text).join('') : content,
				...(name ? { name } : {}),
			});
		}
	}

	return result;
}

export function convertTools(tools: readonly vscode.LanguageModelChatTool[] | undefined): OpenAITool[] | undefined {
	if (!tools || tools.length === 0) {
		return undefined;
	}
	return tools.map(t => ({
		type: 'function',
		function: {
			name: t.name,
			description: t.description,
			parameters: (t.inputSchema as object | undefined) ?? { type: 'object', properties: {} },
		},
	}));
}

// ---------- SSE ----------

/**
 * Reads a server-sent-events stream and calls `onData` with each `data:` payload.
 * Stops when `onData` returns true, the stream ends, or the token is cancelled.
 */
export async function readSse(
	body: ReadableStream<Uint8Array>,
	token: vscode.CancellationToken,
	onData: (data: string) => boolean | void,
): Promise<void> {
	const reader = body.getReader();
	const textDecoder = new TextDecoder();
	let buffer = '';
	try {
		while (!token.isCancellationRequested) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			buffer += textDecoder.decode(value, { stream: true });
			let nl: number;
			while ((nl = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (line.startsWith('data:') && onData(line.slice(5).trim())) {
					return;
				}
			}
		}
		const rest = buffer.trim();
		if (rest.startsWith('data:')) {
			onData(rest.slice(5).trim());
		}
	} finally {
		reader.cancel().catch(() => undefined);
	}
}

export function parseToolArguments(args: string): object {
	if (!args.trim()) {
		return {};
	}
	try {
		const parsed = JSON.parse(args);
		return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
	} catch {
		return { _raw: args };
	}
}

// ---------- Chat Completions streaming ----------

interface StreamChunk {
	choices?: Array<{
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			reasoning?: string | null;
			tool_calls?: Array<{
				index?: number;
				id?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
		finish_reason?: string | null;
	}>;
	error?: { message?: string };
}

/**
 * Reads an OpenAI Chat Completions SSE stream and reports text and tool-call parts.
 * Tool-call argument fragments are buffered and emitted once complete.
 */
export async function streamChatCompletion(
	body: ReadableStream<Uint8Array>,
	progress: vscode.Progress<vscode.LanguageModelResponsePart>,
	token: vscode.CancellationToken,
	showThinking = true,
): Promise<void> {
	const pending = new Map<number, { id: string; name: string; args: string }>();

	const flushToolCalls = () => {
		for (const [, call] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
			progress.report(
				new vscode.LanguageModelToolCallPart(call.id || `call_${Date.now()}`, call.name, parseToolArguments(call.args)),
			);
		}
		pending.clear();
	};

	await readSse(body, token, data => {
		if (data === '[DONE]') {
			return true;
		}
		let chunk: StreamChunk;
		try {
			chunk = JSON.parse(data);
		} catch {
			return false;
		}
		if (chunk.error) {
			throw new Error(chunk.error.message ?? 'KasraCloud stream error');
		}
		for (const choice of chunk.choices ?? []) {
			const delta = choice.delta;
			const thinking = delta?.reasoning_content ?? delta?.reasoning;
			if (showThinking && typeof thinking === 'string' && thinking) {
				reportThinking(progress, thinking);
			}
			if (delta?.content) {
				progress.report(new vscode.LanguageModelTextPart(delta.content));
			}
			for (const tc of delta?.tool_calls ?? []) {
				const idx = tc.index ?? 0;
				let entry = pending.get(idx);
				if (!entry) {
					entry = { id: '', name: '', args: '' };
					pending.set(idx, entry);
				}
				if (tc.id) {
					entry.id = tc.id;
				}
				if (tc.function?.name) {
					entry.name += tc.function.name;
				}
				if (tc.function?.arguments) {
					entry.args += tc.function.arguments;
				}
			}
			if (choice.finish_reason) {
				flushToolCalls();
			}
		}
		return false;
	});
	flushToolCalls();
}
