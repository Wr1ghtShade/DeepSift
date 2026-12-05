import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { manifest } from "../src/manifest.js";
import { SetupIO, SetupSessions, formatPairingCode, runSetup, whatsappLinkFlow } from "../src/setup.js";

const tmp = () => mkdtemp(join(tmpdir(), "wa-setup-"));

/** Answers each question in turn and records every step. */
function converse(answers) {
  const steps = [];
  const queue = [...answers];
  let io;
  const send = async (step) => {
    steps.push(step);
    if (step.state === "ask") setImmediate(() => io.answer(queue.shift()));
  };
  io = new SetupIO("s", "whatsapp", "i", send, 1_000);
  return { io, steps };
}

describe("whatsapp link from the GUI", () => {
  it("declares an interactive setup", () => {
    assert.equal(manifest.setup, true);
  });

  it("asks the number, shows the pairing code, then reports the link", async () => {
    const dir = await tmp();
    const calls = [];
    const connectFn = async (dataDir, options) => {
      calls.push(options.pairingPhone);
      options.onQr({ pairingCode: "abcd1234" });
      return { user: { id: "33612345678:4@s.whatsapp.net" }, end() {} };
    };
    const { io, steps } = converse([{ phone: "+33 6 12 34 56 78" }]);
    const ok = await runSetup(whatsappLinkFlow(dir, { connectFn, settleMs: 0 }), io);
    assert.equal(ok, true);
    assert.deepEqual(calls, ["33612345678"]);
    const shown = steps.find((s) => s.state === "show");
    assert.equal(shown.code, "ABCD-1234");
    assert.match(shown.message, /Appareils connectés/);
    assert.equal(steps.at(-1).state, "done");
    assert.equal(steps.at(-1).message, "Compte associé (+33612345678).");
    assert.ok(steps.every((s) => !JSON.stringify(s).includes("12 34 56 78")));
  });

  it("refuses a bad number and reports connection errors", async () => {
    const dir = await tmp();
    let run = converse([{ phone: "12" }]);
    await runSetup(whatsappLinkFlow(dir, { connectFn: async () => assert.fail("no connect") }), run.io);
    assert.equal(run.steps.at(-1).state, "error");
    assert.match(run.steps.at(-1).message, /Numéro invalide/);

    run = converse([{ phone: "+33612345678" }]);
    const failing = async () => {
      const { ServiceError, ErrorCode } = await import("../src/contract.js");
      throw new ServiceError(ErrorCode.TIMEOUT, "WhatsApp connection timed out");
    };
    await runSetup(whatsappLinkFlow(dir, { connectFn: failing }), run.io);
    assert.equal(run.steps.at(-1).message, "WhatsApp connection timed out");

    run = converse([{ phone: "+33612345678" }]);
    await runSetup(whatsappLinkFlow(dir, { connectFn: async () => { throw new Error("boom /secret/path"); } }), run.io);
    assert.equal(run.steps.at(-1).message, "Erreur interne : voir les journaux du service.");
  });

  it("says when an account is already linked", async () => {
    const dir = await tmp();
    await mkdir(join(dir, "auth"), { recursive: true });
    await writeFile(join(dir, "auth", "creds.json"), JSON.stringify({ registered: true }));
    const { io, steps } = converse([]);
    await runSetup(whatsappLinkFlow(dir), io);
    assert.equal(steps.at(-1).message, "Un compte est déjà associé.");
  });

  it("times out without an answer", async () => {
    const steps = [];
    const io = new SetupIO("s", "whatsapp", "i", async (step) => steps.push(step), 20);
    await runSetup(whatsappLinkFlow(await tmp()), io);
    assert.match(steps.at(-1).message, /Pas de réponse/);
  });

  it("routes commands by instance and cancels", async () => {
    const steps = [];
    let done = 0;
    const sessions = new SetupSessions({
      service: "whatsapp",
      instance: "me",
      flow: (io) => io.ask("?", [{ name: "x", label: "X" }]).then(() => "fini"),
      send: async (step) => steps.push(step),
      onDone: () => (done += 1),
    });
    await sessions.handle({ session_id: "a", service: "whatsapp", instance: "other", action: "start" });
    assert.equal(steps.length, 0);
    await sessions.handle({ session_id: "a", service: "whatsapp", instance: "me", action: "start" });
    await new Promise((r) => setImmediate(r));
    await sessions.handle({ session_id: "a", service: "whatsapp", instance: "me", action: "input", values: { x: "1" } });
    await sessions.sessions.get("a")?.job;
    assert.equal(steps.at(-1).state, "done");
    assert.equal(done, 1);

    await sessions.handle({ session_id: "b", service: "whatsapp", instance: "me", action: "start" });
    await sessions.handle({ session_id: "b", service: "whatsapp", instance: "me", action: "cancel" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(steps.at(-1).message, "Association annulée.");
  });

  it("formats pairing codes", () => {
    assert.equal(formatPairingCode("abcd1234"), "ABCD-1234");
    assert.equal(formatPairingCode("ABCD-1234"), "ABCD-1234");
  });
});
