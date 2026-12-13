import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { runAs } from "../src/core/user-context.ts";

// Set the isolated data root before importing the server or its stores.
const root = mkdtempSync(join(tmpdir(), "lh-quizzing-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = join(root, "auth.json");
process.env.LH_OIDC_ISSUER = "https://idp.example/realms/lh";
process.env.LH_OIDC_CLIENT_ID = "learnharness";
delete process.env.LH_DEFAULT_QUIZZING;
const { effectiveSettings, stores } = await import("../src/server/stores.ts");
const { createProberTools, createTeacherTools } = await import("../src/agent/tools.ts");
const { setRequestUserForTests } = await import("../src/server/request-user.ts");
const { GET } = await import("../app/api/settings/route.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
after(() => {
	setRequestUserForTests(undefined);
	rmSync(root, { recursive: true, force: true });
});

function checkTutors(sub: string, free: boolean) {
	runAs({ sub }, () => {
		const { chatStore, jobStore } = stores;
		const ctx = { chatId: "quiz-test", chatStore, jobStore, spawn: () => {}, deliver: () => {} };
		const tools = effectiveSettings().agent.tools;
		const prober = createProberTools(ctx, tools);
		const teacher = createTeacherTools(ctx, tools);
		assert.equal("recall" in prober, free);
		assert.equal("probe" in prober, !free);
		assert.equal("explain" in teacher, free);
		assert.equal("quiz" in teacher, !free);
	});
}

it("defaults both tutors without overwriting individual choices or storing the default", async () => {
	setRequestUserForTests({ sub: "first" });
	checkTutors("first", false);
	process.env.LH_DEFAULT_QUIZZING = "free";
	checkTutors("first", true);
	const body = await (await GET()).json();
	assert.equal(body.settings, null);
	assert.equal(body.freeRecallByDefault, true);

	const save = async (tools: Record<string, boolean>) => {
		const response = await PUT(new Request("http://localhost/api/settings/agent", {
			method: "PUT", body: JSON.stringify({ tools }),
		}), { params: Promise.resolve({ section: "agent" }) });
		assert.equal(response.status, 200);
	};
	await save({ research: false });
	checkTutors("first", true);
	assert.deepEqual((await (await GET()).json()).settings.agent.tools, { research: false });
	await save({ explain: false });
	checkTutors("first", false);
	checkTutors("second", true);
	await save({ explain: true });
	delete process.env.LH_DEFAULT_QUIZZING;
	checkTutors("first", true);
	checkTutors("second", false);
});

it("ignores the hosted default in single-user mode", async () => {
	delete process.env.LH_OIDC_ISSUER;
	process.env.LH_DEFAULT_QUIZZING = "free";
	setRequestUserForTests(undefined);
	checkTutors("local", false);
	assert.equal((await (await GET()).json()).freeRecallByDefault, undefined);
});
