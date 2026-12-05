from __future__ import annotations

import asyncio

import fakeredis
import pytest
from deepsift_sdk.bus import MemoryBus, RedisBus
from deepsift_sdk.setup import (
    SetupCommand,
    SetupIO,
    SetupSessions,
    SetupStep,
    run_setup,
)
from deepsift_sdk.worker import serve
from fakes import LinkService


async def until(predicate, limit: float = 5.0) -> None:
    """Poll state that another task updates."""
    for _ in range(int(limit / 0.02)):
        if await predicate() if asyncio.iscoroutinefunction(predicate) else predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition not met in time")


async def test_setup_conversation_and_errors() -> None:
    steps: list[SetupStep] = []

    async def send(step: SetupStep) -> None:
        steps.append(step)

    service = LinkService()
    io = SetupIO("s", "link", "i", send)
    job = asyncio.create_task(run_setup(service, io))
    await asyncio.sleep(0.01)
    assert steps[-1].state == "ask" and steps[-1].fields[0].kind == "tel"
    io.answer({"phone": " +33600000000 "})
    await asyncio.sleep(0.01)
    assert steps[-1].state == "ask"
    assert any(s.state == "show" and s.code == "ABCD-1234" for s in steps)
    io.answer({"pin": "1234"})
    await job
    assert steps[-1].state == "error" and steps[-1].message == "PIN incorrect"
    assert not service.linked
    # Answers never appear in steps.
    assert all("+33600000000" not in s.model_dump_json() for s in steps)


async def test_required_fields_and_timeout() -> None:
    steps: list[SetupStep] = []

    async def send(step: SetupStep) -> None:
        steps.append(step)

    io = SetupIO("s", "link", "i", send, answer_timeout=0.05)
    job = asyncio.create_task(run_setup(LinkService(), io))
    await asyncio.sleep(0.01)
    io.answer({"phone": "  "})
    await job
    assert steps[-1].state == "error" and "Numéro" in steps[-1].message

    steps.clear()
    await run_setup(LinkService(), SetupIO("s", "link", "i", send, answer_timeout=0.05))
    assert steps[-1].state == "error" and "temps" in steps[-1].message


async def test_sessions_ignore_other_instances_and_cancel() -> None:
    steps: list[SetupStep] = []

    async def send(step: SetupStep) -> None:
        steps.append(step)

    sessions = SetupSessions(LinkService(), "i", send)
    await sessions.handle(
        SetupCommand(session_id="x", service="link", instance="other", action="start")
    )
    await asyncio.sleep(0.01)
    assert steps == []
    await sessions.handle(
        SetupCommand(session_id="x", service="link", instance="i", action="start")
    )
    await asyncio.sleep(0.01)
    await sessions.handle(
        SetupCommand(session_id="x", service="link", instance="i", action="cancel")
    )
    await asyncio.sleep(0.01)
    assert steps[-1].state == "error" and "annulée" in steps[-1].message


@pytest.mark.parametrize("make_bus", ["memory", "redis"])
async def test_worker_runs_setup_then_takes_tasks(make_bus, username_task, monkeypatch) -> None:
    from deepsift_sdk import worker

    monkeypatch.setattr(worker, "HEARTBEAT_EVERY", 5)  # readiness must come from the recheck
    bus = (
        MemoryBus()
        if make_bus == "memory"
        else RedisBus(fakeredis.FakeAsyncRedis(decode_responses=True))
    )
    service = LinkService()
    stop = asyncio.Event()
    block = 20 if make_bus == "memory" else 0  # fakeredis blocking reads stall the loop
    job = asyncio.create_task(serve(service, bus, instance_id="w", stop=stop, block_ms=block))
    steps: list[SetupStep] = []

    async def collect() -> None:
        async for step in bus.setup_steps():
            steps.append(step)

    collector = asyncio.create_task(collect())
    await asyncio.sleep(0.2)

    async def command(action: str, **values: str) -> None:
        await bus.publish_setup_command(
            SetupCommand(
                session_id="s1", service="link", instance="w", action=action, values=values
            )
        )

    async def wait_ask(count: int) -> None:
        await until(lambda: sum(s.state == "ask" for s in steps) >= count)

    await command("start")
    await wait_ask(1)
    await command("input", phone="+33611111111")
    await wait_ask(2)
    assert any(s.code == "ABCD-1234" for s in steps)
    await command("input", pin="0000")
    await until(lambda: bool(steps) and steps[-1].state == "done")
    assert steps[-1].message == "Associé à +33611111111"

    username_task.service = "link"
    await bus.publish_task(username_task)
    if make_bus == "memory":
        event = await asyncio.wait_for(bus.events.get(), 3)
        assert event.task_id == username_task.task_id
    else:

        async def has_events() -> bool:
            return bool(await bus.read_events("0-0", block_ms=0))

        await until(has_events)
    stop.set()
    collector.cancel()
    await asyncio.wait_for(job, 5)
