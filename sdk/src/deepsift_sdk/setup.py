"""Interactive setup (contract section 15): link an account from the GUI.

Some services need a one-time step that only a person can do: log in to Telegram with
a code sent to the app, link WhatsApp with a pairing code. A service that sets
``setup: true`` in its manifest implements :meth:`Service.interactive_setup` as a short
conversation through :class:`SetupIO`::

    async def interactive_setup(self, io: SetupIO) -> str:
        phone = (await io.ask("Numéro du compte dédié", [SetupField(name="phone", ...)]))["phone"]
        code = await self.pair(phone)
        await io.show("Saisissez ce code sur le téléphone", code=code)
        await self.wait_linked()
        return "Compte associé"

The gateway relays each step to the GUI and the person's answers back. Steps carry
prompts and codes to show, never the answers; answers travel on an ephemeral channel
(Redis pub/sub, not a stream) and are never logged or stored by the SDK.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, Field

from .messages import ErrorCode
from .service import ServiceError

if TYPE_CHECKING:
    from .service import Service

log = logging.getLogger("deepsift.setup")

#: How long a person has to answer one question.
ANSWER_TIMEOUT = 300.0
#: How long a whole setup may take.
SETUP_TIMEOUT = 900.0
MAX_ANSWER_LENGTH = 512


class SetupField(BaseModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")
    label: str
    kind: Literal["text", "secret", "tel", "number"] = "text"
    hint: str = ""
    optional: bool = False


class SetupStep(BaseModel):
    """Service → gateway: what to show the person now."""

    session_id: str
    service: str
    instance: str
    state: Literal["working", "ask", "show", "done", "error"]
    message: str = ""
    fields: list[SetupField] = Field(default_factory=list)
    code: str | None = None


class SetupCommand(BaseModel):
    """Gateway → service: start a setup, answer a question, or cancel."""

    session_id: str
    service: str
    instance: str
    action: Literal["start", "input", "cancel"]
    values: dict[str, str] = Field(default_factory=dict)


class SetupCancelled(Exception):
    pass


class SetupIO:
    """The service's side of one setup conversation."""

    def __init__(
        self,
        session_id: str,
        service: str,
        instance: str,
        send: Callable[[SetupStep], Awaitable[None]],
        answer_timeout: float = ANSWER_TIMEOUT,
    ) -> None:
        self.session_id = session_id
        self.service = service
        self.instance = instance
        self._send = send
        self._answers: asyncio.Queue[dict[str, str]] = asyncio.Queue()
        self.answer_timeout = answer_timeout

    def _step(self, state: str, message: str = "", **extra: object) -> SetupStep:
        return SetupStep(
            session_id=self.session_id,
            service=self.service,
            instance=self.instance,
            state=state,  # type: ignore[arg-type]
            message=message,
            **extra,  # type: ignore[arg-type]
        )

    async def ask(self, message: str, fields: list[SetupField]) -> dict[str, str]:
        """Show a form and wait for the person's answers (required fields are checked)."""
        await self._send(self._step("ask", message, fields=fields))
        try:
            values = await asyncio.wait_for(self._answers.get(), self.answer_timeout)
        except TimeoutError as exc:
            raise ServiceError(ErrorCode.TIMEOUT, "Pas de réponse à temps : recommencez.") from exc
        cleaned = {f.name: str(values.get(f.name, "")).strip()[:MAX_ANSWER_LENGTH] for f in fields}
        missing = [f.label for f in fields if not f.optional and not cleaned[f.name]]
        if missing:
            raise ServiceError(ErrorCode.INVALID_INPUT, f"Champ manquant : {', '.join(missing)}")
        await self._send(self._step("working", "Vérification…"))
        return cleaned

    async def show(self, message: str, code: str | None = None) -> None:
        """Show a message, and a code to type elsewhere, while the service waits."""
        await self._send(self._step("show", message, code=code))

    async def progress(self, message: str) -> None:
        await self._send(self._step("working", message))

    def answer(self, values: dict[str, str]) -> None:
        self._answers.put_nowait(values)


async def run_setup(service: Service, io: SetupIO, limit: float = SETUP_TIMEOUT) -> None:
    """Run ``service.interactive_setup`` and always end with a ``done`` or ``error`` step."""
    try:
        await io.progress("Démarrage…")
        message = await asyncio.wait_for(service.interactive_setup(io), limit)
        await io._send(io._step("done", message or "Configuration terminée."))  # noqa: SLF001
    except asyncio.CancelledError:
        await io._send(io._step("error", "Association annulée."))  # noqa: SLF001
        raise
    except TimeoutError:
        await io._send(io._step("error", "Délai dépassé : recommencez."))  # noqa: SLF001
    except ServiceError as exc:
        await io._send(io._step("error", exc.info.message))  # noqa: SLF001
    except Exception:  # noqa: BLE001 - report, never leak internals or answers
        log.exception("%s: interactive setup failed", io.service)
        await io._send(io._step("error", "Erreur interne : voir les journaux du service."))  # noqa: SLF001


class SetupSessions:
    """Runs setups for one service instance, driven by :class:`SetupCommand` messages."""

    def __init__(
        self,
        service: Service,
        instance: str,
        send: Callable[[SetupStep], Awaitable[None]],
    ) -> None:
        self.service = service
        self.instance = instance
        self.send = send
        self._sessions: dict[str, tuple[SetupIO, asyncio.Task[None]]] = {}

    async def handle(self, command: SetupCommand) -> None:
        if command.service != self.service.manifest.name or command.instance != self.instance:
            return
        current = self._sessions.get(command.session_id)
        if command.action == "start":
            if current is not None:
                return
            if not self.service.manifest.setup:
                io = SetupIO(command.session_id, command.service, self.instance, self.send)
                await self.send(io._step("error", "Ce service n'a pas d'association."))  # noqa: SLF001
                return
            io = SetupIO(command.session_id, command.service, self.instance, self.send)
            job = asyncio.create_task(run_setup(self.service, io))
            self._sessions[command.session_id] = (io, job)
            job.add_done_callback(lambda _: self._sessions.pop(command.session_id, None))
        elif command.action == "input" and current is not None:
            current[0].answer(command.values)
        elif command.action == "cancel" and current is not None:
            current[1].cancel()

    async def close(self) -> None:
        jobs = [job for _, job in self._sessions.values()]
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
