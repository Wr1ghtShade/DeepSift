// Interactive setup (contract section 15): link the dedicated account from the GUI.
// Mirrors deepsift_sdk.setup: commands come in on pub/sub, steps go back on pub/sub,
// answers are never logged or stored.

import { ErrorCode, ServiceError } from "./contract.js";
import { close, connect, isLinked } from "./session.js";

export const ANSWER_TIMEOUT_MS = 300_000;
export const SETUP_TIMEOUT_MS = 900_000;
const MAX_ANSWER_LENGTH = 512;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The service's side of one setup conversation. */
export class SetupIO {
  constructor(sessionId, service, instance, send, answerTimeoutMs = ANSWER_TIMEOUT_MS) {
    Object.assign(this, { sessionId, service, instance, send, answerTimeoutMs });
    this.waiting = [];
    this.answers = [];
  }

  step(state, message = "", extra = {}) {
    return {
      session_id: this.sessionId,
      service: this.service,
      instance: this.instance,
      state,
      message,
      fields: [],
      code: null,
      ...extra,
    };
  }

  async ask(message, fields) {
    await this.send(this.step("ask", message, { fields }));
    const values = await new Promise((resolve, reject) => {
      if (this.answers.length) return resolve(this.answers.shift());
      const timer = setTimeout(
        () => reject(new ServiceError(ErrorCode.TIMEOUT, "Pas de réponse à temps : recommencez.")),
        this.answerTimeoutMs,
      );
      this.waiting.push({
        resolve: (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    const cleaned = {};
    for (const field of fields) {
      cleaned[field.name] = String(values?.[field.name] ?? "").trim().slice(0, MAX_ANSWER_LENGTH);
    }
    const missing = fields.filter((f) => !f.optional && !cleaned[f.name]).map((f) => f.label);
    if (missing.length) {
      throw new ServiceError(ErrorCode.INVALID_INPUT, `Champ manquant : ${missing.join(", ")}`);
    }
    await this.send(this.step("working", "Vérification…"));
    return cleaned;
  }

  async show(message, code = null) {
    await this.send(this.step("show", message, { code }));
  }

  answer(values) {
    const next = this.waiting.shift();
    if (next) next.resolve(values);
    else this.answers.push(values);
  }

  /** Stop waiting for answers (cancel, timeout): clears the pending timers. */
  cancel(error) {
    for (const pending of this.waiting.splice(0)) pending.reject(error);
  }
}

/** Run a setup flow; always ends with a "done" or "error" step. */
export async function runSetup(flow, io, { signal, timeoutMs = SETUP_TIMEOUT_MS } = {}) {
  let timer;
  try {
    await io.send(io.step("working", "Démarrage…"));
    const message = await Promise.race([
      flow(io),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new ServiceError(ErrorCode.TIMEOUT, "Délai dépassé : recommencez.")),
          timeoutMs,
        );
      }),
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new ServiceError(ErrorCode.INVALID_INPUT, "Association annulée.")),
        );
      }),
    ]);
    io.cancel(new ServiceError(ErrorCode.INTERNAL, "finished"));
    await io.send(io.step("done", message || "Configuration terminée."));
    return true;
  } catch (error) {
    io.cancel(error instanceof ServiceError ? error : new ServiceError(ErrorCode.INTERNAL, "failed"));
    const message =
      error instanceof ServiceError ? error.message : "Erreur interne : voir les journaux du service.";
    await io.send(io.step("error", message));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Runs setups for one instance, driven by commands from the gateway. */
export class SetupSessions {
  constructor({ service, instance, flow, send, onDone = () => {} }) {
    Object.assign(this, { service, instance, flow, send, onDone });
    this.sessions = new Map();
  }

  async handle(command) {
    if (command.service !== this.service || command.instance !== this.instance) return;
    const current = this.sessions.get(command.session_id);
    if (command.action === "start" && !current) {
      const io = new SetupIO(command.session_id, this.service, this.instance, this.send);
      const controller = new AbortController();
      const job = runSetup(this.flow, io, { signal: controller.signal }).then((ok) => {
        this.sessions.delete(command.session_id);
        if (ok) this.onDone();
      });
      this.sessions.set(command.session_id, { io, controller, job });
    } else if (command.action === "input" && current) {
      current.io.answer(command.values ?? {});
    } else if (command.action === "cancel" && current) {
      current.controller.abort();
    }
  }
}

export function formatPairingCode(code) {
  const clean = String(code ?? "").replace(/[^0-9A-Z]/gi, "").toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/**
 * The WhatsApp link: phone number of the dedicated account, then a pairing code to type
 * on that phone, then wait for WhatsApp to confirm.
 */
export function whatsappLinkFlow(dataDir, { connectFn = connect, settleMs = 3_000 } = {}) {
  return async (io) => {
    if (isLinked(dataDir)) return "Un compte est déjà associé.";
    const { phone } = await io.ask(
      "Numéro du compte WhatsApp DÉDIÉ (jamais votre numéro personnel). Gardez ce téléphone à portée de main.",
      [{ name: "phone", label: "Numéro", kind: "tel", hint: "+33 6 …", optional: false }],
    );
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) {
      throw new ServiceError(ErrorCode.INVALID_INPUT, "Numéro invalide : format international, ex. +33 6 12 34 56 78.");
    }
    const sock = await connectFn(dataDir, {
      pairingPhone: digits,
      timeoutMs: 180_000,
      onQr: ({ pairingCode }) => {
        if (pairingCode) {
          io.show(
            "Sur le téléphone du compte dédié : WhatsApp > Appareils connectés > Connecter un appareil > « Connecter avec un numéro de téléphone à la place », puis saisissez ce code. Il expire au bout de quelques minutes.",
            formatPairingCode(pairingCode),
          );
        }
      },
    });
    const who = String(sock.user?.id ?? "").split(/[:@]/)[0];
    await sleep(settleMs); // let the credentials reach the disk
    await close(sock);
    return who ? `Compte associé (+${who}).` : "Compte associé.";
  };
}
