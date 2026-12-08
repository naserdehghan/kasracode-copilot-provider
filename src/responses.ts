import * as vscode from 'vscode';
import { parseToolArguments, partsToText, readSse } from './openai';
import { reportThinking } from './reasoning';

// OpenAI Responses API (/v1/responses) support, used for models whose
// /models entry has `api_format: "responses"`.

type InputContent =
	| { type: 'input_text'; text: string }
	| { type: 'input_image'; image_url: string }
	| { type: 'output_text'; text: string };

type InputItem =
	| { type: 'message'; role: 'user' | 'assistant' | 'system'; content: InputContent[] }
	| { type: 'function_call'; call_id: string; name: string; arguments: string }
	| { type: 'function_call_output'; call_id: string; output: string };

export interface ResponsesTool {
	type: 'function';
	name: string;
	description?: string;
	parameters: object;
	strict: false;
}

const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;
const decoder = new TextDecoder();

/** Converts VS Code chat messages into Responses API `instructions` + `input`. */
export function convertMessagesToResponses(messages: readonly vscode.LanguageModelChatRequestMessage[]): {
	instructions: string | undefined;
	input: InputItem[];
} {
	const instructions: string[] = [];
	const input: InputItem[] = [];

	for (const msg of messages) {
		const role = msg.role as number;

		if (role === ROLE_SYSTEM) {
			const text = partsToText(msg.content);
			if (text) {
				instructions.push(text);
			}
			continue;
		}

		if (role === ROLE_ASSISTANT) {
			let text = '';
			const calls: InputItem[] = [];
			for (const part of msg.content) {
				if (part instanceof vscode.LanguageModelTextPart) {
					text += part.value;
				} else if (part instanceof vscode.LanguageModelToolCallPart) {
					calls.push({
						type: 'function_call',
						call_id: part.callId,
						name: part.name,
						arguments: JSON.stringify(part.input ?? {}),
					});
				}
			}
			if (text) {
				input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
			}
			input.push(...calls);
			continue;
		}

		// User
		const content: InputContent[] = [];
		for (const part of msg.content) {
			if (part instanceof vscode.LanguageModelToolResultPart) {
				input.push({ type: 'function_call_output', call_id: part.callId, output: partsToText(part.content) });
			} else if (part instanceof vscode.LanguageModelTextPart) {
				content.push({ type: 'input_text', text: part.value });
			} else if (part instanceof vscode.LanguageModelDataPart) {
				if (part.mimeType.startsWith('image/')) {
					const b64 = Buffer.from(part.data).toString('base64');
					content.push({ type: 'input_image', image_url: `data:${part.mimeType};base64,${b64}` });
				} else {
					content.push({ type: 'input_text', text: decoder.decode(part.data) });
				}
			}
		}
		if (content.length) {
			input.push({ type: 'message', role: 'user', content });
		}
	}

	return { instructions: instructions.length ? instructions.join('\n\n') : undefined, input };
}

export function convertToolsToResponses(tools: readonly vscode.LanguageModelChatTool[] | undefined): ResponsesTool[] | undefined {
	if (!tools || tools.length === 0) {
		return undefined;
	}
	return tools.map(t => ({
		type: 'function',
		name: t.name,
		description: t.description,
		parameters: (t.inputSchema as object | undefined) ?? { type: 'object', properties: {} },
		strict: false,
	}));
}

interface ResponsesEvent {
	type?: string;
	delta?: string;
	item_id?: string;
	item?: { id?: string; type?: string; call_id?: string; name?: string; arguments?: string };
	response?: { error?: { message?: string } | null; incomplete_details?: { reason?: string } | null };
	error?: { message?: string };
	message?: string;
}

/** Reads a Responses API SSE stream and reports text and tool-call parts. */
export async function streamResponses(
	body: ReadableStream<Uint8Array>,
	progress: vscode.Progress<vscode.LanguageModelResponsePart>,
	token: vscode.CancellationToken,
	showThinking = true,
): Promise<void> {
	let thinkingSeen = false;
	// Function calls in flight, keyed by output item id.
	const calls = new Map<string, { callId: string; name: string; args: string; emitted: boolean }>();

	const emit = (key: string) => {
		const c = calls.get(key);
		if (c && !c.emitted && c.name) {
			c.emitted = true;
			progress.report(new vscode.LanguageModelToolCallPart(c.callId || key, c.name, parseToolArguments(c.args)));
		}
	};

	await readSse(body, token, data => {
		if (data === '[DONE]') {
			return true;
		}
		let ev: ResponsesEvent;
		try {
			ev = JSON.parse(data);
		} catch {
			return false;
		}

		switch (ev.type) {
			case 'response.output_text.delta':
				if (ev.delta) {
					progress.report(new vscode.LanguageModelTextPart(ev.delta));
				}
				break;

			case 'response.output_item.added':
			case 'response.output_item.done': {
				const item = ev.item;
				if (item?.type === 'function_call') {
					const key = item.id ?? item.call_id ?? `item_${calls.size}`;
					const existing = calls.get(key);
					const entry = existing ?? { callId: '', name: '', args: '', emitted: false };
					entry.callId = item.call_id ?? entry.callId;
					entry.name = item.name ?? entry.name;
					if (typeof item.arguments === 'string' && (ev.type === 'response.output_item.done' || !entry.args)) {
						entry.args = item.arguments;
					}
					calls.set(key, entry);
					if (ev.type === 'response.output_item.done') {
						emit(key);
					}
				}
				break;
			}

			case 'response.reasoning_summary_text.delta':
			case 'response.reasoning_text.delta':
				if (showThinking && ev.delta) {
					thinkingSeen = true;
					reportThinking(progress, ev.delta);
				}
				break;

			case 'response.reasoning_summary_part.added':
				// Separate consecutive summary sections.
				if (showThinking && thinkingSeen) {
					reportThinking(progress, '\n\n');
				}
				break;

			case 'response.function_call_arguments.delta': {
				const entry = ev.item_id ? calls.get(ev.item_id) : undefined;
				if (entry && ev.delta) {
					entry.args += ev.delta;
				}
				break;
			}

			case 'response.function_call_arguments.done': {
				const entry = ev.item_id ? calls.get(ev.item_id) : undefined;
				const args = (ev as { arguments?: string }).arguments;
				if (entry && typeof args === 'string') {
					entry.args = args;
				}
				break;
			}

			case 'response.failed':
			case 'error':
				throw new Error(ev.response?.error?.message ?? ev.error?.message ?? ev.message ?? 'KasraCloud stream error');

			case 'response.incomplete':
			case 'response.completed':
				for (const key of calls.keys()) {
					emit(key);
				}
				return true;
		}
		return false;
	});

	for (const key of calls.keys()) {
		emit(key);
	}
}
