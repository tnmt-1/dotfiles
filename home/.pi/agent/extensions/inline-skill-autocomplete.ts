// Typing `/` mid-message (or Tab after a mid-message `/token`) suggests skills as `/skill:name`.

import type { ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { type AutocompleteProvider, Editor, fuzzyFilter } from "@earendil-works/pi-tui";

const SKILL_PREFIX = "/skill:";
const ORIGINAL_INSERT = Symbol.for("inline-skill-autocomplete.insertCharacter");
const ORIGINAL_SLASH_CONTEXT = Symbol.for("inline-skill-autocomplete.isInSlashCommandContext");

// Returns the `/token` before the cursor, unless it starts the message (pi's own slash menu covers that).
export function extractInlineSlashToken(lines: string[], cursorLine: number, cursorCol: number): string | undefined {
	const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
	const match = before.match(/(?:^|\s)(\/[^\s/]*)$/);
	if (!match) return undefined;
	const atMessageStart = cursorLine === 0 && before.slice(0, before.length - match[1].length).trim() === "";
	return atMessageStart ? undefined : match[1];
}

export function createInlineSkillProvider(
	current: AutocompleteProvider,
	getCommands: () => SlashCommandInfo[],
): AutocompleteProvider {
	return {
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			const token = extractInlineSlashToken(lines, cursorLine, cursorCol);
			if (token === undefined) return current.getSuggestions(lines, cursorLine, cursorCol, options);

			const skills = getCommands().filter((command) => command.source === "skill");
			const query = token.slice(1);
			const matched = query ? fuzzyFilter(skills, query, (skill) => skill.name) : skills;
			if (matched.length === 0) return current.getSuggestions(lines, cursorLine, cursorCol, options);

			return {
				items: matched.map((skill) => ({
					value: `/${skill.name}`,
					label: skill.name.slice("skill:".length),
					description: skill.description,
				})),
				prefix: token,
			};
		},

		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			if (!item.value.startsWith(SKILL_PREFIX)) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			}
			const line = lines[cursorLine] ?? "";
			const before = line.slice(0, cursorCol - prefix.length);
			const after = line.slice(cursorCol);
			const newLines = [...lines];
			newLines[cursorLine] = `${before}${item.value} ${after}`;
			return { lines: newLines, cursorLine, cursorCol: before.length + item.value.length + 1 };
		},

		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			if (extractInlineSlashToken(lines, cursorLine, cursorCol) !== undefined) return true;
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	};
}

// pi-tui rejects "/" as a trigger character, so auto-trigger by wrapping Editor's insertCharacter.
// Patching the prototype also covers editors replaced by other extensions (e.g. pi-raw-paste).
// shortcut: relies on Editor's private insertCharacter/isInSlashCommandContext/state/autocompleteState, re-check after pi updates.
export function patchInlineSlashTrigger(): void {
	// biome-ignore lint/suspicious/noExplicitAny: private members
	const proto = Editor.prototype as any;
	proto[ORIGINAL_INSERT] ??= proto.insertCharacter; // keep the real original across /reload
	proto[ORIGINAL_SLASH_CONTEXT] ??= proto.isInSlashCommandContext;
	const original = proto[ORIGINAL_INSERT];
	const originalSlashContext = proto[ORIGINAL_SLASH_CONTEXT];
	if (typeof original !== "function" || typeof originalSlashContext !== "function") return;
	// Backspace, delete, and typing re-trigger the menu only in a slash command context, as at the message start.
	// biome-ignore lint/suspicious/noExplicitAny: private members
	proto.isInSlashCommandContext = function (this: any, textBeforeCursor: string) {
		if (originalSlashContext.call(this, textBeforeCursor)) return true;
		const { lines, cursorLine, cursorCol } = this.state;
		return extractInlineSlashToken(lines, cursorLine, cursorCol) !== undefined;
	};
	// biome-ignore lint/suspicious/noExplicitAny: private members
	proto.insertCharacter = function (this: any, char: string, skipUndoCoalescing?: boolean) {
		original.call(this, char, skipUndoCoalescing);
		if (char !== "/" || this.autocompleteState || !this.state) return;
		const { lines, cursorLine, cursorCol } = this.state;
		if (extractInlineSlashToken(lines, cursorLine, cursorCol) !== undefined) this.tryTriggerAutocomplete();
	};
}

export default function (pi: ExtensionAPI): void {
	patchInlineSlashTrigger();
	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.addAutocompleteProvider((current) => createInlineSkillProvider(current, () => pi.getCommands()));
	});
}
