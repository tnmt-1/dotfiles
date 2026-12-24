/**
 * Ternのチャットで開いたpiの、拡張の状態表示（`ctx.ui.setStatus`）をファイルへ書き出す。
 *
 * piのターミナル画面ではフッターに出る表示だが、Ternとpiの間に入る`pi-acp`は`setStatus`を読み捨てる。
 * 書き出したファイルは、Ternのプラグイン`pi-status`が読み、ウィジェットバーに出す。
 *
 * piには、ほかの拡張の状態表示を読むAPIがない。`ctx.ui`は全拡張で同じオブジェクトなので、
 * `setStatus`を、表示の内容を記録してから元の`setStatus`を呼ぶ関数に置き換える。
 * 置き換える前に出された表示は記録できない。拡張はファイル名の順に読まれるので、ほかの拡張より先になるよう名前を`00-`で始める。
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PANES_DIR = join(homedir(), "Library/Application Support/Tern/plugin-data/pi-status/panes");

/** 書き出しを受け持つpiのプロセス。サブエージェントのpiは`TERN_PANE`ごと環境変数を引き継ぐので、これで見分ける。 */
const OWNER_ENV = "PI_TERN_STATUS_OWNER";

export default function ternStatus(pi: ExtensionAPI) {
	const pane = process.env.TERN_PANE;
	if (!pane || !/^\d+$/.test(pane)) return;

	const file = join(PANES_DIR, `${pane}.json`);
	const statuses = new Map<string, string>();
	let active = false;

	function save() {
		if (!active) return;
		// 並びはpiのフッターと同じ、キーの順
		const texts = [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text);
		// 表示のためだけのファイルなので、書けなくてもpiの作業は止めない
		try {
			mkdirSync(PANES_DIR, { recursive: true });
			writeFileSync(`${file}.tmp`, JSON.stringify(texts));
			renameSync(`${file}.tmp`, file);
		} catch {}
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "rpc") return;
		const [ownerPane, ownerPid] = (process.env[OWNER_ENV] ?? "").split(":");
		if (ownerPane === pane && ownerPid !== String(process.pid)) return;
		process.env[OWNER_ENV] = `${pane}:${process.pid}`;
		active = true;
		statuses.clear();

		const setStatus = ctx.ui.setStatus;
		ctx.ui.setStatus = (key, text) => {
			const plain = text && stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
			if (plain) statuses.set(key, plain);
			else statuses.delete(key);
			save();
			setStatus(key, text);
		};
		save();
	});

	pi.on("session_shutdown", () => {
		if (!active) return;
		// この後もほかの拡張が終了処理で`setStatus`を呼ぶ。書き直さないよう、先に止める
		active = false;
		rmSync(file, { force: true });
	});
}
