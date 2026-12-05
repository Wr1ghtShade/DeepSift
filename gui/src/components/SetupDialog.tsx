// "Associer": link a service to its dedicated account, step by step, in a native
// <dialog>. The gateway relays the service's questions; answers go straight back and
// are not kept in the page once sent.
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, type SetupField, type SetupState, api } from "../api";

const POLL_MS = 800;

const INPUT: Record<SetupField["kind"], { type: string; inputMode?: "numeric" | "tel" }> = {
  text: { type: "text" },
  secret: { type: "password" },
  tel: { type: "tel", inputMode: "tel" },
  number: { type: "text", inputMode: "numeric" },
};

function Step({
  state,
  onAnswer,
  formId,
}: {
  state: SetupState;
  onAnswer: (values: Record<string, string>) => void;
  formId: string;
}) {
  if (state.state === "ask") {
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const values: Record<string, string> = {};
      for (const field of state.fields) values[field.name] = String(data.get(field.name) ?? "");
      event.currentTarget.reset(); // nothing typed stays in the page
      onAnswer(values);
    };
    return (
      <form id={formId} className="stack" onSubmit={submit}>
        <p>{state.message}</p>
        {state.fields.map((field, index) => (
          <div className="field" key={field.name}>
            <label htmlFor={`${formId}-${field.name}`}>{field.label}</label>
            <input
              id={`${formId}-${field.name}`}
              name={field.name}
              className="input mono"
              type={INPUT[field.kind].type}
              inputMode={INPUT[field.kind].inputMode}
              required={!field.optional}
              autoComplete="off"
              spellCheck={false}
              autoFocus={index === 0}
              maxLength={512}
              placeholder={field.hint || undefined}
            />
          </div>
        ))}
      </form>
    );
  }
  if (state.state === "show") {
    return (
      <div className="stack">
        <p>{state.message}</p>
        {state.code && (
          <output className="setup-code mono" aria-label="Code à saisir">
            {state.code}
          </output>
        )}
        <p className="muted small-text setup-wait">
          <span className="spinner" aria-hidden="true" /> En attente de la confirmation…
        </p>
      </div>
    );
  }
  if (state.state === "done") {
    return (
      <p className="notice ok" role="status">
        {state.message}
      </p>
    );
  }
  if (state.state === "error") {
    return (
      <p className="notice danger" role="alert">
        {state.message}
      </p>
    );
  }
  return (
    <p className="muted setup-wait" role="status">
      <span className="spinner" aria-hidden="true" /> {state.message}
    </p>
  );
}

export function SetupDialog({ service, onClose }: { service: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const formId = useId();
  const client = useQueryClient();
  const [state, setState] = useState<SetupState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const session = useRef<string | null>(null);

  const finished = state?.state === "done" || state?.state === "error";

  // Open, start a session, and close the dialog with its host.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (service && !dialog.open) dialog.showModal();
    if (!service && dialog.open) dialog.close();
  }, [service]);

  useEffect(() => {
    if (!service) return;
    let cancelled = false;
    setState(null);
    setError(null);
    api
      .startSetup(service)
      .then((started) => {
        if (cancelled) {
          void api.cancelSetup(started.session_id);
          return;
        }
        session.current = started.session_id;
        setState(started);
      })
      .catch((exc) => setError(exc instanceof ApiError ? exc.message : "La gateway ne répond pas."));
    return () => {
      cancelled = true;
    };
  }, [service, attempt]);

  // Follow the service's steps.
  useEffect(() => {
    if (!service || !state || finished) return;
    const timer = window.setTimeout(async () => {
      if (!session.current) return;
      try {
        setState(await api.setupState(session.current));
      } catch (exc) {
        setError(exc instanceof ApiError ? exc.message : "La gateway ne répond pas.");
      }
    }, POLL_MS);
    return () => window.clearTimeout(timer);
  }, [service, state, finished]);

  useEffect(() => {
    if (state?.state === "done") void client.invalidateQueries({ queryKey: ["services"] });
  }, [state?.state, client]);

  const answer = useCallback(async (values: Record<string, string>) => {
    if (!session.current) return;
    setBusy(true);
    try {
      await api.answerSetup(session.current, values);
      setState((current) =>
        current ? { ...current, state: "working", message: "Vérification…", fields: [] } : current,
      );
    } catch (exc) {
      setError(exc instanceof ApiError ? exc.message : "La gateway ne répond pas.");
    } finally {
      setBusy(false);
    }
  }, []);

  const close = () => {
    if (session.current && !finished) void api.cancelSetup(session.current);
    session.current = null;
    onClose();
  };

  return (
    <dialog
      ref={ref}
      className="setup-dialog"
      aria-labelledby={titleId}
      onClose={close}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="stack">
        <h2 id={titleId}>Associer {service}</h2>
        <p className="muted small-text">
          Utilisez un compte dédié à DeepSift, jamais votre numéro personnel ou professionnel.
          Les réponses vont directement au service et ne sont pas enregistrées par la gateway.
        </p>
        {error ? (
          <p className="notice danger" role="alert">
            {error}
          </p>
        ) : state ? (
          <Step state={state} onAnswer={answer} formId={formId} />
        ) : (
          <p className="muted setup-wait" role="status">
            <span className="spinner" aria-hidden="true" /> Connexion au service…
          </p>
        )}
        <div className="actions">
          {(state?.state === "error" || error) && (
            <button
              type="button"
              className="button"
              onClick={() => {
                if (session.current) void api.cancelSetup(session.current);
                session.current = null;
                setAttempt((n) => n + 1);
              }}
            >
              Recommencer
            </button>
          )}
          <button type="button" className={finished ? "button primary" : "button"} onClick={close}>
            {finished ? "Fermer" : "Annuler"}
          </button>
          {state?.state === "ask" && !error && (
            <button type="submit" form={formId} className="button primary" disabled={busy}>
              Continuer
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
