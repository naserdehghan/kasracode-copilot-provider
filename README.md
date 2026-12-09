# KasraCloud Provider for Copilot

Adds **KasraCloud** as a language model provider in GitHub Copilot Chat (VS Code ≥ 1.106),
using the OpenAI-compatible API at `https://code.kasracloud.ir/v1`.

## Setup

1. Download the `.vsix` from [GitHub Releases](https://github.com/naserdehghan/kasracode-copilot-provider/releases) and install it with `code --install-extension <file.vsix>`.
2. Open Copilot Chat → model picker → **Manage Models…** → **KasraCloud**, and enter your API key
   (or run **KasraCloud: Set API Key** from the Command Palette).
3. Pick the models you want to show in the model picker.

The key is stored in VS Code Secret Storage and sent as `Authorization: Bearer <key>`.

## How it works

- Models come from `GET {baseUrl}/models`. Image/video generators (`type: image|video`, non-text
  `output_modalities`) and `visibility: "hide"` entries are skipped.
- Context size, max output, tool calling and vision support are read from each model entry
  (`context_length`, `max_input_tokens`, `max_output_tokens`, `capabilities.tool_calling`,
  `capabilities.vision`, `input_modalities`).
- Chat requests stream from `POST {baseUrl}/chat/completions`, or `POST {baseUrl}/responses` for
  models whose entry has `api_format: "responses"`. Tool calls and images are supported on both.

## Thinking effort

Models whose `/models` entry lists `capabilities.effort_tiers` (e.g. `codex/gpt-6.1-sol`) get a
**Thinking Effort** option in Copilot's model picker (Low, Medium, High, Extra High, Max, Ultra:
whatever the model lists). Fixed-effort variants such as `codex/gpt-6.2-sol-high` don't get one,
because the effort is already part of the model ID. To declutter the picker, turn on
`kasracloud.hideFixedEffortModels`: it hides a variant when its base model is listed and offers that
effort.

The choice is sent as `reasoning_effort` (Chat Completions) or `reasoning.effort` (Responses API).
Default is `medium`. If your VS Code build's model picker doesn't show the option, use
**KasraCloud: Set Thinking Effort** or the `kasracloud.reasoningEffort` setting instead.

The model's reasoning streams into Copilot Chat's collapsible *Thinking* section
(`reasoning_content` / `reasoning` deltas, or Responses API reasoning summaries). Turn this off with
`kasracloud.showThinking`.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `kasracloud.baseUrl` | `https://code.kasracloud.ir/v1` | API base URL |
| `kasracloud.apiMode` | `auto` | `auto`, `chat` (always `/chat/completions`) or `responses` (always `/responses`) |
| `kasracloud.showHiddenModels` | `false` | List models marked `visibility: "hide"` too |
| `kasracloud.hideFixedEffortModels` | `false` | Hide fixed-effort variants (`…-high`) whose base model offers that effort in its Thinking Effort option |
| `kasracloud.defaultContextLength` | `128000` | Used when a model reports no context length |
| `kasracloud.defaultMaxOutputTokens` | `16384` | Used when a model reports no max output |
| `kasracloud.visionModels` | `[]` | Extra model IDs/substrings to treat as image-capable |
| `kasracloud.showThinking` | `true` | Show reasoning in chat; request reasoning summaries from Responses API models |
| `kasracloud.reasoningEffort` | `{}` | Fallback effort per model ID (`"*"` = all), e.g. `{ "codex/gpt-6.1-sol": "high" }` |

## Commands

- **KasraCloud: Manage KasraCloud Provider**
- **KasraCloud: Set API Key** / **Clear API Key**
- **KasraCloud: Set Thinking Effort**
- **KasraCloud: Refresh Models**

Logs: *Output* panel → **KasraCloud**.

## Development

```sh
npm install
npm run compile     # or: npm run watch
# F5 in VS Code → "Run Extension"
npm run package     # builds the .vsix
```

## Releasing

Push a `v` tag matching the `version` in `package.json` from a commit that contains the release workflow. For example, for version `1.0.0`:

```sh
git tag v1.0.0
git push origin v1.0.0
```

GitHub Actions builds the VSIX and attaches it to the release for that tag. Versions with a prerelease suffix (such as `1.1.0-rc.1`) are marked as prereleases on GitHub.
