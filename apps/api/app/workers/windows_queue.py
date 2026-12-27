"""Synchronous Redis transport for the Windows desktop's native broker."""

from __future__ import annotations

from queue import Empty
from time import time

from kombu.transport import redis, virtual
from kombu.utils.json import dumps, loads
from kombu.utils.scheduling import FairCycle

_RESERVE = """
for i = 3, #KEYS do
    local item = redis.call('LINDEX', KEYS[i], -1)
    if item then
        local queue = ARGV[i]
        if queue ~= '' then
            local lease = '[' .. item .. ',"",' .. queue .. ']'
            if redis.call('HSETNX', KEYS[1], ARGV[1], lease) == 0 then
                return nil
            end
            redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
        end
        redis.call('RPOP', KEYS[i])
        return {i - 2, item}
    end
end
return nil
"""


class _QoS(redis.QoS):
    def append(self, message, delivery_tag):
        if message.delivery_info["exchange"] in self.channel._fanout_to_queue:
            return super().append(message, delivery_tag)
        virtual.QoS.append(self, message, delivery_tag)


class _Channel(redis.Channel):
    QoS = _QoS

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._no_ack = set()

    def basic_consume(self, queue, no_ack, *args, **kwargs):
        super().basic_consume(queue, no_ack, *args, **kwargs)
        if no_ack:
            self._no_ack.add(queue)
        else:
            self._no_ack.discard(queue)

    def _basic_cancel(self, consumer_tag):
        self._no_ack.discard(self._tag_to_queue.get(consumer_tag))
        return super()._basic_cancel(consumer_tag)

    def reserve(self, queues, no_ack):
        keys = [self.unacked_key, self.unacked_index_key]
        tag = self._next_delivery_tag()
        args = [tag, time()]
        destinations = ["" if q in no_ack else dumps(q) for q in queues]
        for priority in self.priority_steps:
            keys.extend(self._q_for_pri(q, priority) for q in queues)
            args.extend(destinations)
        if self.global_keyprefix:
            keys = [self.global_keyprefix + key for key in keys]
        result = self.client.eval(_RESERVE, len(keys), *keys, *args)
        if not result:
            raise Empty
        index, item = result
        payload = loads(item)
        payload["properties"]["delivery_tag"] = tag
        return queues[(index - 1) % len(queues)], payload

    def basic_get(self, queue, no_ack=False, **kwargs):
        try:
            _, payload = self.reserve([queue], {queue} if no_ack else ())
        except Empty:
            return None
        message = self.Message(payload, channel=self)
        if not no_ack:
            self.qos.append(message, message.delivery_tag)
        return message


class _Poller(redis.MultiChannelPoller):
    def __init__(self, channels):
        super().__init__()
        controls = FairCycle(self._control, channels, Empty)
        tasks = FairCycle(self._task, channels, Empty)
        self._sources = FairCycle(
            lambda source, callback: source.get(callback), (controls, tasks), Empty
        )

    def get(self, callback, timeout=None):
        self.maybe_restore_messages()
        return self._sources.get(callback)

    def _control(self, channel, callback):
        if not channel.active_fanout_queues:
            raise Empty
        self._register_LISTEN(channel)
        client = channel.subclient
        if not client.connection.can_read(timeout=0) or not channel._receive_one(
            client
        ):
            raise Empty

    @staticmethod
    def _task(channel, callback):
        active = channel.active_queues
        if not active or not channel.qos.can_consume():
            raise Empty
        queues = channel._queue_cycle.consume(len(active))
        queue, payload = channel.reserve(queues, channel._no_ack)
        channel._queue_cycle.rotate(queue)
        callback(payload, queue)


class Transport(redis.Transport):
    Channel = _Channel
    implements = redis.Transport.implements.extend(asynchronous=False)
    polling_interval = 0.025

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.cycle = _Poller(self.channels)
