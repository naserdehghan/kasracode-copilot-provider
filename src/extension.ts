import * as vscode from 'vscode';
import { KasraCloudChatProvider, PROVIDERS, SHARED_SECTION } from './provider';

export function activate(context: vscode.ExtensionContext): void {
	for (const def of PROVIDERS) {
		const log = vscode.window.createOutputChannel(def.name, { log: true });
		const provider = new KasraCloudChatProvider(def, context.secrets, log);
		const cmd = (name: string, run: () => unknown) => vscode.commands.registerCommand(`${def.vendor}.${name}`, run);

		context.subscriptions.push(
			log,
			provider,
			vscode.lm.registerLanguageModelChatProvider(def.vendor, provider),

			cmd('setApiKey', () => provider.promptForApiKey()),
			cmd('clearApiKey', () => provider.clearApiKey()),
			cmd('refreshModels', () => provider.refresh()),
			cmd('setThinkingEffort', () => setThinkingEffort(provider)),
			cmd('manage', () => manage(provider)),
		);
	}
}

async function manage(provider: KasraCloudChatProvider): Promise<void> {
	const hasKey = !!(await provider.getApiKey());
	const pick = await vscode.window.showQuickPick(
		[
			{ label: hasKey ? '$(key) Change API Key' : '$(key) Set API Key', id: 'set' },
			...(hasKey ? [{ label: '$(trash) Clear API Key', id: 'clear' }] : []),
			{ label: '$(lightbulb) Set Thinking Effort', id: 'effort' },
			{ label: '$(refresh) Refresh Models', id: 'refresh' },
			{ label: '$(gear) Open Settings', id: 'settings' },
			{ label: '$(output) Show Logs', id: 'logs' },
		],
		{ title: `${provider.def.name} Provider` },
	);
	switch (pick?.id) {
		case 'set':
			await provider.promptForApiKey();
			break;
		case 'clear':
			await provider.clearApiKey();
			break;
		case 'effort':
			await setThinkingEffort(provider);
			break;
		case 'refresh':
			provider.refresh();
			break;
		case 'settings':
			await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:kasracloud.kasracloud-copilot-provider`);
			break;
		case 'logs':
			provider.log.show();
			break;
	}
}

/**
 * Stores a per-model effort in `kasracloud.reasoningEffort` (shared by both providers). Used on VS Code
 * builds whose model picker has no "Thinking Effort" option; the picker's choice wins when it is available.
 */
async function setThinkingEffort(provider: KasraCloudChatProvider): Promise<void> {
	const { name } = provider.def;
	const models = provider.getEffortModels();
	if (models.size === 0) {
		vscode.window.showInformationMessage(
			`No ${name} models with selectable thinking effort are loaded yet. Open the model picker first, or run "${name}: Refresh Models".`,
		);
		return;
	}
	const settings = vscode.workspace.getConfiguration(SHARED_SECTION);
	const current = { ...settings.get<Record<string, string>>('reasoningEffort', {}) };

	const modelPick = await vscode.window.showQuickPick(
		[...models.keys()].sort().map(id => ({ label: id, description: current[id] ? `current: ${current[id]}` : undefined })),
		{ title: 'Set Thinking Effort: choose a model' },
	);
	if (!modelPick) {
		return;
	}
	const tiers = models.get(modelPick.label)!;
	const effortPick = await vscode.window.showQuickPick(
		[
			...tiers.map(t => ({ label: t, description: current[modelPick.label] === t ? '(current)' : undefined })),
			{ label: 'Reset', description: "use the model's default" },
		],
		{ title: `Thinking effort for ${modelPick.label}` },
	);
	if (!effortPick) {
		return;
	}
	if (effortPick.label === 'Reset') {
		delete current[modelPick.label];
	} else {
		current[modelPick.label] = effortPick.label;
	}
	await settings.update('reasoningEffort', current, vscode.ConfigurationTarget.Global);
}

export function deactivate(): void {}
