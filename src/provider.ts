import * as vscode from 'vscode';
import { convertMessages, convertTools, OpenAIModel, streamChatCompletion } from './openai';
import { convertMessagesToResponses, convertToolsToResponses, streamResponses } from './responses';
import { EFFORT_KEY, defaultEffort, effortConfigurationSchema, effortTiers, withoutFixedEffortDuplicates } from './reasoning';

/** One OpenAI-compatible gateway, shown as its own vendor in Copilot's model picker. */
export interface ProviderDef {
	/** Vendor id (matches `languageModelChatProviders` in package.json); also the prefix of its commands, `baseUrl` setting and secret. */
	readonly vendor: string;
	/** Display name, e.g. "KasraCloud". */
	readonly name: string;
	readonly defaultBaseUrl: string;
}

export const PROVIDERS: readonly ProviderDef[] = [
	{ vendor: 'kasracloud', name: 'KasraCloud', defaultBaseUrl: 'https://code.kasracloud.ir/v1' },
	{ vendor: 'kasrayara', name: 'KasraYara', defaultBaseUrl: 'https://yara.kasracloud.ir/v1' },
];

/** Section holding the settings every provider shares (everything except `baseUrl`). */
export const SHARED_SECTION = 'kasracloud';
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

function config(def: ProviderDef) {
	const c = vscode.workspace.getConfiguration(SHARED_SECTION);
	const baseUrl = vscode.workspace.getConfiguration(def.vendor).get<string>('baseUrl') || def.defaultBaseUrl;
	return {
		baseUrl: baseUrl.replace(/\/+$/, ''),
		defaultContextLength: c.get<number>('defaultContextLength', 128000),
		defaultMaxOutputTokens: c.get<number>('defaultMaxOutputTokens', 16384),
		visionModels: c.get<string[]>('visionModels', []),
		apiMode: c.get<'auto' | 'chat' | 'responses'>('apiMode', 'auto'),
		showHiddenModels: c.get<boolean>('showHiddenModels', false),
		hideFixedEffortModels: c.get<boolean>('hideFixedEffortModels', false),
		showThinking: c.get<boolean>('showThinking', true),
		reasoningEffort: c.get<Record<string, string>>('reasoningEffort', {}),
	};
}

export class KasraCloudChatProvider implements vscode.LanguageModelChatProvider, vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this._onDidChange.event;

	private modelsCache: { at: number; models: vscode.LanguageModelChatInformation[] } | undefined;
	/** Model id -> true when the gateway serves it through the Responses API. */
	private readonly responsesModels = new Set<string>();
	/** Model id -> selectable reasoning effort tiers. */
	private readonly effortModels = new Map<string, string[]>();
	private readonly disposables: vscode.Disposable[] = [this._onDidChange];
	private readonly secretKey: string;

	constructor(
		readonly def: ProviderDef,
		private readonly secrets: vscode.SecretStorage,
		readonly log: vscode.LogOutputChannel,
	) {
		this.secretKey = `${def.vendor}.apiKey`;
		this.disposables.push(
			secrets.onDidChange(e => {
				if (e.key === this.secretKey) {
					this.refresh();
				}
			}),
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration(SHARED_SECTION) || e.affectsConfiguration(`${def.vendor}.baseUrl`)) {
					this.refresh();
				}
			}),
		);
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}

	/** Drops the model cache and tells VS Code to ask for the model list again. */
	refresh(): void {
		this.modelsCache = undefined;
		this._onDidChange.fire();
	}

	// ---------- API key management ----------

	getApiKey(): Thenable<string | undefined> {
		return this.secrets.get(this.secretKey);
	}

	async promptForApiKey(): Promise<string | undefined> {
		const existing = await this.getApiKey();
		const value = await vscode.window.showInputBox({
			title: `${this.def.name} API Key`,
			prompt: `Enter your ${this.def.name} API key. It is stored in VS Code secret storage.`,
			placeHolder: existing ? 'A key is already set. Enter a new one to replace it.' : 'sk-...',
			password: true,
			ignoreFocusOut: true,
		});
		if (value === undefined) {
			return existing;
		}
		const key = value.trim();
		if (!key) {
			return existing;
		}
		await this.secrets.store(this.secretKey, key);
		vscode.window.showInformationMessage(`${this.def.name} API key saved.`);
		return key;
	}

	async clearApiKey(): Promise<void> {
		await this.secrets.delete(this.secretKey);
		vscode.window.showInformationMessage(`${this.def.name} API key cleared.`);
	}

	// ---------- LanguageModelChatProvider ----------

	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelChatInformation[]> {
		let apiKey = await this.getApiKey();
		if (!apiKey && !options.silent) {
			apiKey = await this.promptForApiKey();
		}
		if (!apiKey) {
			return [];
		}

		if (this.modelsCache && Date.now() - this.modelsCache.at < MODELS_CACHE_TTL_MS) {
			return this.modelsCache.models;
		}

		try {
			const raw = await this.fetchModels(apiKey, token);
			const cfg = config(this.def);
			let usable = raw.filter(m => isChatModel(m, cfg.showHiddenModels));
			if (cfg.hideFixedEffortModels) {
				usable = withoutFixedEffortDuplicates(usable);
			}
			this.responsesModels.clear();
			this.effortModels.clear();
			for (const m of usable) {
				const tiers = effortTiers(m);
				if (tiers) {
					this.effortModels.set(m.id, tiers);
				}
				if (m.api_format === 'responses' || (m.supported_endpoints?.length && !m.supported_endpoints.includes('chat/completions') && m.supported_endpoints.includes('responses'))) {
					this.responsesModels.add(m.id);
				}
			}
			const models = usable.map(m => this.toChatInformation(m));
			this.modelsCache = { at: Date.now(), models };
			this.log.info(`Loaded ${models.length} model(s): ${models.map(m => m.id).join(', ')}`);
			return models;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.log.error(`Failed to load models: ${msg}`);
			if (!options.silent) {
				vscode.window.showErrorMessage(`${this.def.name}: failed to load models. ${msg}`);
			}
			return this.modelsCache?.models ?? [];
		}
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		const apiKey = await this.getApiKey();
		if (!apiKey) {
			throw new Error(`${this.def.name} API key is not set. Run "${this.def.name}: Set API Key".`);
		}

		const cfg = config(this.def);
		const mode = cfg.apiMode;
		const effort = this.resolveEffort(model.id, options);
		const useResponses = mode === 'responses' || (mode === 'auto' && this.responsesModels.has(model.id));
		const required = options.toolMode === vscode.LanguageModelChatToolMode.Required;

		let path: string;
		const { params, dropped } = pickModelOptions(options.modelOptions, useResponses);
		if (dropped.length) {
			this.log.debug(`Ignoring unsupported modelOptions: ${dropped.join(', ')}`);
		}
		const body: Record<string, unknown> = { ...params, model: model.id, stream: true };
		if (useResponses) {
			path = '/responses';
			const { instructions, input } = convertMessagesToResponses(messages);
			body.input = input;
			body.store = false;
			if (effort || cfg.showThinking) {
				body.reasoning = {
					...((body.reasoning as object | undefined) ?? {}),
					...(effort ? { effort } : {}),
					...(cfg.showThinking ? { summary: 'auto' } : {}),
				};
			}
			if (instructions) {
				body.instructions = instructions;
			}
			const tools = convertToolsToResponses(options.tools);
			if (tools) {
				body.tools = tools;
				body.tool_choice = required
					? tools.length === 1
						? { type: 'function', name: tools[0].name }
						: 'required'
					: 'auto';
			}
		} else {
			path = '/chat/completions';
			body.messages = convertMessages(messages);
			if (effort) {
				body.reasoning_effort = effort;
			}
			const tools = convertTools(options.tools);
			if (tools) {
				body.tools = tools;
				body.tool_choice = required
					? tools.length === 1
						? { type: 'function', function: { name: tools[0].function.name } }
						: 'required'
					: 'auto';
			}
		}
		this.log.debug(`POST ${path} model=${model.id} effort=${effort ?? '-'} messages=${messages.length} tools=${options.tools?.length ?? 0}`);

		const controller = new AbortController();
		const sub = token.onCancellationRequested(() => controller.abort());
		try {
			const res = await fetch(`${cfg.baseUrl}${path}`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'text/event-stream',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: controller.signal,
			});
			if (!res.ok) {
				throw new Error(await describeHttpError(res, this.def.name));
			}
			if (!res.body) {
				throw new Error(`${this.def.name} returned an empty response body.`);
			}
			if (useResponses) {
				await streamResponses(res.body, progress, token, cfg.showThinking);
			} else {
				await streamChatCompletion(res.body, progress, token, cfg.showThinking);
			}
		} catch (err) {
			if (token.isCancellationRequested) {
				return;
			}
			const msg = err instanceof Error ? err.message : String(err);
			this.log.error(`Chat request to ${model.id} failed: ${msg}`);
			throw err instanceof Error ? err : new Error(msg);
		} finally {
			sub.dispose();
		}
	}

	/**
	 * Effort for this request: the model picker's choice (proposed `modelConfiguration`), then the
	 * `kasracloud.reasoningEffort` setting, then the model's default. Undefined for models without tiers.
	 */
	private resolveEffort(modelId: string, options: vscode.ProvideLanguageModelChatResponseOptions): string | undefined {
		const tiers = this.effortModels.get(modelId);
		if (!tiers) {
			return undefined;
		}
		const fromPicker = (options as { modelConfiguration?: Record<string, unknown> }).modelConfiguration?.[EFFORT_KEY];
		const { reasoningEffort } = config(this.def);
		const fromSettings = reasoningEffort[modelId] ?? reasoningEffort['*'];
		for (const candidate of [fromPicker, fromSettings]) {
			if (typeof candidate === 'string' && tiers.includes(candidate)) {
				return candidate;
			}
		}
		return defaultEffort(tiers);
	}

	/** Models with selectable effort, for the "Set Thinking Effort" command. */
	getEffortModels(): ReadonlyMap<string, string[]> {
		return this.effortModels;
	}

	async provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken,
	): Promise<number> {
		// Rough estimate (~4 characters per token); the API does not expose a tokenizer.
		if (typeof text === 'string') {
			return Math.ceil(text.length / 4);
		}
		let chars = 0;
		for (const part of text.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				chars += part.value.length;
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				chars += part.name.length + JSON.stringify(part.input ?? {}).length;
			} else if (part instanceof vscode.LanguageModelToolResultPart) {
				for (const c of part.content) {
					chars += c instanceof vscode.LanguageModelTextPart ? c.value.length : JSON.stringify(c ?? '').length;
				}
			} else if (part instanceof vscode.LanguageModelDataPart) {
				// Images count roughly as a fixed budget; other data as text.
				chars += part.mimeType.startsWith('image/') ? 3000 : part.data.byteLength;
			}
		}
		return Math.ceil(chars / 4);
	}

	// ---------- helpers ----------

	private async fetchModels(apiKey: string, token: vscode.CancellationToken): Promise<OpenAIModel[]> {
		const controller = new AbortController();
		const sub = token.onCancellationRequested(() => controller.abort());
		try {
			const res = await fetch(`${config(this.def).baseUrl}/models`, {
				headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
				signal: controller.signal,
			});
			if (!res.ok) {
				throw new Error(await describeHttpError(res, this.def.name));
			}
			const json = (await res.json()) as { data?: OpenAIModel[] } | OpenAIModel[];
			const list = Array.isArray(json) ? json : json.data ?? [];
			return list.filter(m => m && typeof m.id === 'string');
		} finally {
			sub.dispose();
		}
	}

	private toChatInformation(m: OpenAIModel): vscode.LanguageModelChatInformation {
		const cfg = config(this.def);
		const tiers = effortTiers(m);
		const context =
			m.context_length ??
			m.context_window ??
			m.max_context_length ??
			m.top_provider?.context_length ??
			cfg.defaultContextLength;
		const maxOutput = Math.min(
			m.max_output_tokens ?? m.max_completion_tokens ?? m.top_provider?.max_completion_tokens ?? cfg.defaultMaxOutputTokens,
			Math.floor(context / 2),
		);
		const maxInput = Math.min(m.max_input_tokens ?? context, Math.max(context - maxOutput, 1024));

		return {
			id: m.id,
			name: m.name || m.id,
			family: m.family || m.root || m.id,
			version: m.root || m.id,
			detail: m.owned_by ? `${this.def.name} · ${m.owned_by}` : this.def.name,
			tooltip: m.description ? `${m.id}\n\n${m.description}` : `${m.id} via ${this.def.name}`,
			maxInputTokens: maxInput,
			maxOutputTokens: maxOutput,
			capabilities: {
				toolCalling: supportsTools(m),
				imageInput: supportsImages(m, cfg.visionModels),
			},
			// Proposed API field (not in stable typings): the icon shown on the chat model picker button once
			// this model is selected. It must be a ThemeIcon, so the logo is contributed as an icon font.
			statusIcon: new vscode.ThemeIcon('kasracloud-logo'),
			// Proposed API field (not in stable typings): adds a "Thinking Effort" dropdown to the model picker.
			...(tiers ? { configurationSchema: effortConfigurationSchema(tiers) } : {}),
		} as vscode.LanguageModelChatInformation;
	}
}

// Request parameters forwarded from `options.modelOptions`. Copilot also puts internal keys there
// (e.g. `_capturingTokenCorrelationId`), which the API rejects, so anything else is dropped.
const CHAT_PARAMS = new Set([
	'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop', 'seed', 'n',
	'presence_penalty', 'frequency_penalty', 'logit_bias', 'response_format', 'parallel_tool_calls',
	'reasoning_effort', 'user', 'service_tier', 'verbosity', 'prediction',
]);
const RESPONSES_PARAMS = new Set([
	'temperature', 'top_p', 'max_output_tokens', 'parallel_tool_calls', 'reasoning', 'text',
	'truncation', 'user', 'service_tier', 'include', 'prompt_cache_key',
]);

function pickModelOptions(
	modelOptions: { readonly [name: string]: unknown } | undefined,
	responses: boolean,
): { params: Record<string, unknown>; dropped: string[] } {
	const allowed = responses ? RESPONSES_PARAMS : CHAT_PARAMS;
	const params: Record<string, unknown> = {};
	const dropped: string[] = [];
	for (const [key, value] of Object.entries(modelOptions ?? {})) {
		if (value === undefined) {
			continue;
		}
		if (allowed.has(key)) {
			params[key] = value;
		} else if (responses && (key === 'max_tokens' || key === 'max_completion_tokens')) {
			params.max_output_tokens = value;
		} else if (responses && key === 'reasoning_effort') {
			params.reasoning = { effort: value };
		} else if (!responses && key === 'max_output_tokens') {
			params.max_tokens = value;
		} else {
			dropped.push(key);
		}
	}
	return { params, dropped };
}

/** Keeps only text-output chat models (drops image/video generators and hidden entries). */
function isChatModel(m: OpenAIModel, showHidden: boolean): boolean {
	if (m.type && !['chat', 'text', 'llm', 'language'].includes(m.type)) {
		return false;
	}
	if (m.output_modalities && m.output_modalities.length && !m.output_modalities.includes('text')) {
		return false;
	}
	if (!showHidden && m.visibility === 'hide') {
		return false;
	}
	return true;
}

function supportsTools(m: OpenAIModel): boolean {
	const caps = m.capabilities ?? {};
	for (const k of ['tools', 'tool_calling', 'function_calling']) {
		if (typeof caps[k] === 'boolean') {
			return caps[k] as boolean;
		}
	}
	// Assume yes: Copilot agent mode only lists tool-capable models.
	return true;
}

function supportsImages(m: OpenAIModel, visionOverrides: string[]): boolean {
	if (visionOverrides.some(v => v && m.id.includes(v))) {
		return true;
	}
	const caps = m.capabilities ?? {};
	for (const k of ['vision', 'image_input', 'images']) {
		if (typeof caps[k] === 'boolean') {
			return caps[k] as boolean;
		}
	}
	const modalities = [
		...(m.input_modalities ?? []),
		...(m.architecture?.input_modalities ?? []),
		...(Array.isArray(m.modalities) ? m.modalities : m.modalities?.input ?? []),
	];
	return modalities.includes('image');
}

async function describeHttpError(res: Response, providerName: string): Promise<string> {
	let detail = '';
	try {
		const text = await res.text();
		try {
			const j = JSON.parse(text);
			detail = j?.error?.message ?? j?.message ?? text;
		} catch {
			detail = text;
		}
	} catch {
		/* ignore */
	}
	const hint = res.status === 401 || res.status === 403 ? ` Check your API key ("${providerName}: Set API Key").` : '';
	return `HTTP ${res.status}${detail ? `: ${detail.slice(0, 500)}` : ''}.${hint}`;
}
