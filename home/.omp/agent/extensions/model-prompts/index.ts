/**
 * Model Prompts（omp版）
 *
 * piではnpmのproper-model-promptsが、~/.pi/agent/proper-model-prompts.jsonの対応表に従って、
 * モデルごとに読む指示のファイルをシステムプロンプトの末尾へ足している。その切り替えをompへ移したもの。
 * コードは共有せず、ompの拡張として独立させている。指示の文そのものは~/.agents/のファイルをpiと同じく読む。
 *
 * 対応表は`PROMPTS`に置く。piの対応表を変えたら、こちらも合わせる。
 * モデルの決め方はproper-model-promptsと同じ。`*`は`/`を含む任意の文字列、大文字と小文字は区別せず、
 * `provider/id`とidのどちらかに合えば選ぶ。`!`で始まる型に合うモデルは外す。
 *
 * 足す場所はbefore_agent_start。ompはプロンプトを送るたびに元のシステムプロンプトから組み立て直すので、
 * `/model`でモデルを替えると、次に送る分から読むファイルも替わる。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

interface ModelPrompt {
	models: string[];
	file: string;
}

export const PROMPTS: ModelPrompt[] = [
	{ models: ["*"], file: "~/.agents/base.md" },
	{ models: ["*claude*"], file: "~/.agents/skills/nihongo/ALWAYS.md" },
];

/** piと同じ見出し。足した文がシステムプロンプトのどこか、ログで探せるようにする。 */
const SECTION = "proper_model_prompts";

interface ModelRef {
	provider: string;
	id: string;
}

export function matchesModel(pattern: string, model: ModelRef): boolean {
	const source = pattern
		.trim()
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	const regex = new RegExp(`^${source}$`, "i");
	return regex.test(`${model.provider}/${model.id}`) || regex.test(model.id);
}

const isExclusion = (pattern: string) => pattern.trim().startsWith("!");

export function selectsModel(patterns: string[], model: ModelRef): boolean {
	return (
		patterns.some((p) => !isExclusion(p) && matchesModel(p, model)) &&
		!patterns.some((p) => isExclusion(p) && matchesModel(p.trim().slice(1), model))
	);
}

function readPromptFile(file: string): string {
	const path = file.startsWith("~/") ? join(homedir(), file.slice(2)) : file;
	return readFileSync(path, "utf8").trim();
}

export default function modelPrompts(pi: ExtensionAPI) {
	const reported = new Set<string>();

	pi.on("before_agent_start", (event, ctx) => {
		const model = ctx.model;
		if (!model) return;
		let texts: string[];
		try {
			texts = PROMPTS.filter((prompt) => selectsModel(prompt.models, model)).map((prompt) =>
				readPromptFile(prompt.file),
			);
		} catch (error) {
			const message = `model-prompts: ${(error as Error).message}`;
			if (!reported.has(message)) {
				reported.add(message);
				ctx.ui.notify(message, "error");
			}
			return;
		}
		if (texts.length === 0) return;
		return { systemPrompt: [...event.systemPrompt, `<${SECTION}>\n${texts.join("\n\n")}\n</${SECTION}>`] };
	});
}
