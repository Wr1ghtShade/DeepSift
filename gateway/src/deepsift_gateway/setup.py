"""Interactive setup sessions (contract section 15), as the GUI sees them.

The gateway keeps the latest step of each session in memory only, so the GUI can poll
it. Answers pass straight through to the service and are never kept here.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field

from deepsift_sdk.ids import new_id
from deepsift_sdk.setup import SetupStep

#: Sessions are forgotten this long after their last step.
SESSION_TTL = 1800.0
MAX_SESSIONS = 20


@dataclass
class SetupSession:
    id: str
    service: str
    instance: str
    step: SetupStep | None = None
    updated: float = field(default_factory=time.monotonic)

    @property
    def finished(self) -> bool:
        return self.step is not None and self.step.state in ("done", "error")

    def out(self) -> dict:
        step = self.step
        return {
            "session_id": self.id,
            "service": self.service,
            "state": step.state if step else "working",
            "message": step.message if step else "Connexion au service…",
            "fields": [f.model_dump() for f in step.fields] if step else [],
            "code": step.code if step else None,
        }


class SetupManager:
    def __init__(self) -> None:
        self._sessions: dict[str, SetupSession] = {}

    def _prune(self) -> None:
        now = time.monotonic()
        for session_id, session in list(self._sessions.items()):
            if now - session.updated > SESSION_TTL:
                del self._sessions[session_id]

    def create(self, service: str, instance: str) -> SetupSession:
        self._prune()
        active = [s for s in self._sessions.values() if not s.finished]
        if len(active) >= MAX_SESSIONS:
            raise OverflowError("too many setups in progress")
        session = SetupSession(id=new_id(), service=service, instance=instance)
        self._sessions[session.id] = session
        return session

    def get(self, session_id: str) -> SetupSession | None:
        self._prune()
        return self._sessions.get(session_id)

    def active_for(self, service: str) -> SetupSession | None:
        for session in self._sessions.values():
            if session.service == service and not session.finished:
                return session
        return None

    async def update(self, step: SetupStep) -> None:
        session = self._sessions.get(step.session_id)
        if session is None or session.service != step.service:
            return
        session.step = step
        session.updated = time.monotonic()

    def forget(self, session_id: str) -> None:
        self._sessions.pop(session_id, None)
