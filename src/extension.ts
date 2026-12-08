import * as vscode from 'vscode';
import { KasraCloudChatProvider, VENDOR } from './provider';

export function activate(context: vscode.ExtensionContext): void {
	const log = vscode.window.createOutputChannel('KasraCloud', { log: true });
	const provider = new KasraCloudChatProvider(context.secrets, log);

	context.subscriptions.push(
		log,
		provider,
		vscode.lm.registerLanguageModelChatProvider(VENDOR, provider),

		vscode.commands.registerCommand('kasracloud.setApiKey', () => provider.promptForApiKey()),
		vscode.commands.registerCommand('kasracloud.clearApiKey', () => provider.clearApiKey()),
		vscode.commands.registerCommand('kasracloud.refreshModels', () => provider.refresh()),
		vscode.commands.registerCommand('kasracloud.setThinkingEffort', () => setThinkingEffort(provider)),

		vscode.commands.registerCommand('kasracloud.manage', async () => {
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
				{ title: 'KasraCloud Provider' },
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
					await vscode.commands.executeCommand('workbench.action.openSettings', 'kasracloud');
					break;
				case 'logs':
					log.show();
					break;
			}
		}),
	);
}

/**
 * Stores a per-model effort in `kasracloud.reasoningEffort`. Used on VS Code builds whose model
 * picker has no "Thinking Effort" option; the picker's choice wins when it is available.
 */
async function setThinkingEffort(provider: KasraCloudChatProvider): Promise<void> {
	const models = provider.getEffortModels();
	if (models.size === 0) {
		vscode.window.showInformationMessage(
			'No KasraCloud models with selectable thinking effort are loaded yet. Open the model picker first, or run "KasraCloud: Refresh Models".',
		);
		return;
	}
	const settings = vscode.workspace.getConfiguration('kasracloud');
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
