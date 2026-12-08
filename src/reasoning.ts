import * as vscode from 'vscode';
import type { OpenAIModel } from './openai';

/** Key of the per-model option shown in Copilot's model picker. */
export const EFFORT_KEY = 'reasoningEffort';

const KNOWN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const EFFORT_LABELS: Record<string, string> = {
	none: 'None',
	minimal: 'Minimal',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	xhigh: 'Extra High',
	max: 'Max',
	ultra: 'Ultra',
};

const EFFORT_DESCRIPTIONS: Record<string, string> = {
	none: 'No reasoning',
	minimal: 'Fastest, very little reasoning',
	low: 'Faster responses, light reasoning',
	medium: 'Balanced speed and reasoning depth',
	high: 'Deeper reasoning, slower',
	xhigh: 'Very deep reasoning, slower still',
	max: 'Maximum reasoning budget',
	ultra: 'Longest, most thorough reasoning',
};

/** Matches IDs like `codex/gpt-6.2-sol-high`: the effort is already fixed by the variant. */
const FIXED_EFFORT_SUFFIX = new RegExp(`-(${KNOWN_EFFORTS.join('|')})$`);

/** The effort tiers a model lets the user choose from, or undefined if it has no choice. */
export function effortTiers(m: OpenAIModel): string[] | undefined {
	const tiers = m.capabilities?.effort_tiers;
	if (!Array.isArray(tiers) || tiers.length < 2) {
		return undefined;
	}
	if (FIXED_EFFORT_SUFFIX.test(m.id)) {
		return undefined;
	}
	const valid = tiers.filter((t): t is string => typeof t === 'string' && t.length > 0);
	return valid.length >= 2 ? valid : undefined;
}

/**
 * Drops fixed-effort variants (`codex/gpt-6.2-sol-high`) whose base model (`codex/gpt-6.2-sol`) is
 * also in `models` and offers that effort in its Thinking Effort option. Variants without such a base
 * are kept, so no model becomes unreachable.
 */
export function withoutFixedEffortDuplicates(models: OpenAIModel[]): OpenAIModel[] {
	const tiersById = new Map<string, string[]>();
	for (const m of models) {
		const tiers = effortTiers(m);
		if (tiers) {
			tiersById.set(m.id, tiers);
		}
	}
	return models.filter(m => {
		const match = FIXED_EFFORT_SUFFIX.exec(m.id);
		if (!match) {
			return true;
		}
		const baseTiers = tiersById.get(m.id.slice(0, match.index));
		return !baseTiers?.includes(match[1]);
	});
}

export function defaultEffort(tiers: string[]): string {
	return tiers.includes('medium') ? 'medium' : tiers[Math.floor((tiers.length - 1) / 2)];
}

/**
 * JSON schema for the model picker's per-model configuration (proposed `configurationSchema`).
 * `group: 'navigation'` puts the option directly in the model picker.
 */
export function effortConfigurationSchema(tiers: string[]): object {
	return {
		properties: {
			[EFFORT_KEY]: {
				type: 'string',
				title: 'Thinking Effort',
				description: 'How much the model reasons before answering.',
				enum: tiers,
				enumItemLabels: tiers.map(t => EFFORT_LABELS[t] ?? t),
				enumDescriptions: tiers.map(t => EFFORT_DESCRIPTIONS[t] ?? ''),
				default: defaultEffort(tiers),
				group: 'navigation',
			},
		},
	};
}

/**
 * `vscode.LanguageModelThinkingPart` exists at runtime in current VS Code but is not in the
 * stable typings; look it up dynamically so older hosts just skip thinking output.
 */
type ThinkingCtor = new (value: string, id?: string, metadata?: Record<string, unknown>) => unknown;
const ThinkingPart = (vscode as unknown as { LanguageModelThinkingPart?: ThinkingCtor }).LanguageModelThinkingPart;

export function reportThinking(progress: vscode.Progress<vscode.LanguageModelResponsePart>, text: string): void {
	if (ThinkingPart && text) {
		progress.report(new ThinkingPart(text) as vscode.LanguageModelResponsePart);
	}
}
