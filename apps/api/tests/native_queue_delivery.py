"""Run explicitly against a dedicated native broker, never a shared queue."""

from __future__ import annotations

import multiprocessing
import os
import socket
import sys
import time
from contextlib import contextmanager
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from kombu import Consumer, Exchange, Producer, Queue
from redis import Redis

from app.config import settings
from app.workers.celery_app import celery_app


@contextmanager
def _connection():
    broker = os.environ["TEST_REDIS_URL"]
    assert settings.yoao_runtime == "desktop" and settings.yoao_edition == "personal"
    assert urlsplit(broker).hostname == "127.0.0.1"
    assert celery_app.conf.broker_url == broker
    with celery_app.connection_for_read(
        transport_options={"visibility_timeout": 1}
    ) as conn:
        yield conn


def _consume(queue, pipe):
    def received(message):
        pipe.send(message.payload)
        pipe.recv()

    with _connection() as conn, Consumer(conn, [Queue(queue)], on_message=received):
        pipe.send(os.getpid())
        conn.drain_events(timeout=30)


@contextmanager
def _consumer(queue):
    ctx = multiprocessing.get_context("spawn")
    parent, child = ctx.Pipe()
    with parent, child:
        proc = ctx.Process(target=_consume, args=(queue, child))
        proc.start()
        try:
            child.close()
            assert parent.poll(30) and parent.recv() == proc.pid
            yield parent
        finally:
            proc.kill()
            proc.join(timeout=5)
            assert proc.exitcode is not None and proc.exitcode != 0
            proc.close()


def _assert_settled(client, name):
    assert client.llen(name) == 0
    assert client.hlen("unacked") == client.zcard("unacked_index") == 0


def test_publish_immediately_after_waiting_consumer_dies():
    name = f"disconnect-{uuid4().hex}"
    with _connection() as conn, Redis.from_url(os.environ["TEST_REDIS_URL"]) as client:
        producer = Producer(conn, routing_key=name, serializer="json")
        queue = Queue(name)(conn.default_channel)
        queue.declare()
        for attempt in range(3):
            value = {"id": uuid4().hex, "attempt": attempt}
            with _consumer(name):
                time.sleep(0.15)
            producer.publish(value)
            assert client.llen(name) == 1
            message = queue.get()
            assert message.payload == value
            message.ack()
            _assert_settled(client, name)
        print("idle disconnect: 3 immediate publications retained and acknowledged")


def test_unacked_consumer_dies_then_new_and_old_messages_arrive():
    name = f"crash-{uuid4().hex}"
    old = {"id": uuid4().hex, "data": [None, [], {}, 9007199254740993, "标注"]}
    new = {"id": uuid4().hex}
    with _connection() as conn, Redis.from_url(os.environ["TEST_REDIS_URL"]) as client:
        producer = Producer(conn, routing_key=name, serializer="json")
        with _consumer(name) as pipe:
            producer.publish(old)
            assert pipe.poll(5) and pipe.recv() == old
            assert client.hlen("unacked") == client.zcard("unacked_index") == 1
        producer.publish(new)
        received = []
        with (
            _connection() as fresh,
            Consumer(fresh, [Queue(name)], on_message=received.append),
        ):
            deadline = time.monotonic() + 12
            while len(received) < 2 and time.monotonic() < deadline:
                try:
                    fresh.drain_events(timeout=0.25)
                except socket.timeout:
                    continue
                received[-1].ack()
        assert {m.payload["id"] for m in received} == {old["id"], new["id"]}
        redelivered = [
            m.payload for m in received if m.delivery_info.get("redelivered")
        ]
        assert redelivered == [old]
        _assert_settled(client, name)
        print(
            "in-flight disconnect: both IDs received, old payload intact, ACK cleared"
        )


@pytest.mark.skipif(
    sys.platform != "win32", reason="Windows desktop synchronous poller"
)
def test_control_and_independent_task_channels_all_progress():
    name = uuid4().hex
    exchange = Exchange(f"commands-{name}", type="fanout")
    first, second = f"one-{name}", f"two-{name}"
    received = []

    def record(message):
        received.append(message.payload)
        if message.payload != "command":
            message.ack()

    with (
        _connection() as conn,
        Consumer(conn.channel(), [Queue(first)], on_message=record),
        Consumer(conn.channel(), [Queue(second)], on_message=record),
        Consumer(
            conn.channel(),
            [Queue(f"control-{name}", exchange)],
            no_ack=True,
            on_message=record,
        ),
    ):
        with pytest.raises(socket.timeout):
            conn.drain_events(timeout=0.2)
        producer = Producer(conn, serializer="json")
        for _ in range(6):
            producer.publish(first, routing_key=first)
            producer.publish(second, routing_key=second)
            producer.publish("command", exchange=exchange)
        while len(received) < 18:
            conn.drain_events(timeout=3)
        assert set(received[:6]) == {"command", first, second}
        assert all(received.count(source) == 6 for source in ("command", first, second))


@pytest.mark.skipif(
    sys.platform != "win32", reason="Windows desktop reservation semantics"
)
def test_stale_ack_does_not_consume_replacement_delivery():
    name = f"stale-{uuid4().hex}"
    with (
        _connection() as first,
        _connection() as second,
        Redis.from_url(os.environ["TEST_REDIS_URL"]) as client,
    ):
        queue = Queue(name)(first.default_channel)
        queue.declare()
        producer = Producer(first, routing_key=name, serializer="json")
        producer.publish("later", priority=6)
        producer.publish("first", priority=0)
        original = queue.get()
        assert original.payload == "first"
        original.requeue()
        replacement = Queue(name)(second.default_channel).get()
        assert (
            replacement.payload == "first" and replacement.delivery_info["redelivered"]
        )
        first.default_channel.basic_ack(original.delivery_tag)
        assert client.hlen("unacked") == client.zcard("unacked_index") == 1
        replacement.ack()
        assert queue.get(no_ack=True).payload == "later"
        assert queue.get() is None
        _assert_settled(client, name)
