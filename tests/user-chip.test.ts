/**
 * The sidebar's user chip (hosted multi-user wave): the label rule, which is
 * the one piece of logic worth pinning — a person's name beats their email,
 * and a blank one is not a label. The component itself is client glue
 * (untested by precedent: components/session.ts).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { userLabel } from "../components/user-chip.tsx";

describe("userLabel", () => {
	it("prefers the name, then the email, then the raw subject", () => {
		assert.equal(userLabel({ sub: "s", name: "Ada Lovelace", email: "ada@example.com" }), "Ada Lovelace");
		assert.equal(userLabel({ sub: "s", email: "ada@example.com" }), "ada@example.com");
		assert.equal(userLabel({ sub: "b3f0-uuid" }), "b3f0-uuid");
	});

	it("a blank name or email is not a label — fall through rather than render nothing", () => {
		assert.equal(userLabel({ sub: "s", name: "   ", email: "ada@example.com" }), "ada@example.com");
		assert.equal(userLabel({ sub: "s", name: "  ", email: "" }), "s");
	});
});
