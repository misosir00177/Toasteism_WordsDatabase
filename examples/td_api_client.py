"""TouchDesigner reference client: startup + event refresh + durable offline cache.

Call start_sync()/refresh_topic() from the TD main thread, poll the returned
Future using a Timer/Execute DAT, and apply get_topic() only at a safe boundary.
This module never calls TD operators from its background worker.
"""
import copy
import json
import math
import os
import re
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler

TOPIC = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
MAX_BYTES = 8 * 1024 * 1024


def _require(condition):
    if not condition:
        raise ValueError("Invalid v1 API data")


def _timestamp(value):
    _require(isinstance(value, str))
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    _require(dt.tzinfo is not None)
    return value


def _items(value):
    _require(isinstance(value, list) and len(value) <= 5000)
    result, ids = [], set()
    for item in value:
        _require(isinstance(item, dict))
        identifier, text = item.get("id"), item.get("text")
        size, weight = item.get("sizeLevel"), item.get("baseWeight")
        _require(isinstance(identifier, str) and bool(identifier) and identifier not in ids)
        _require(isinstance(text, str) and bool(text.strip()) and len(text) <= 120)
        _require(type(size) is int and size in (1, 2, 3))
        _require(type(weight) in (int, float) and math.isfinite(weight) and 0 <= weight <= 1)
        ids.add(identifier)
        result.append(dict(id=identifier, text=text, sizeLevel=size, baseWeight=weight))
    return sorted(result, key=lambda item: item["id"])


def _topic_id(value):
    _require(isinstance(value, str) and TOPIC.fullmatch(value) is not None)
    return value


def _snapshot(data):
    _require(isinstance(data, dict) and type(data.get("schemaVersion")) is int and data["schemaVersion"] == 1)
    stamp = _timestamp(data.get("generatedAt"))
    topics = data.get("topics")
    _require(isinstance(topics, list) and len(topics) <= 5000)
    out, ids, item_ids = [], set(), set()
    for topic in topics:
        _require(isinstance(topic, dict))
        key, name = _topic_id(topic.get("topicId")), topic.get("name")
        _require(key not in ids and isinstance(name, str) and bool(name.strip()) and len(name) <= 60)
        items = _items(topic.get("items"))
        _require(not any(item["id"] in item_ids for item in items))
        item_ids.update(item["id"] for item in items)
        ids.add(key)
        out.append(dict(topicId=key, name=name, items=items,
                        generatedAt=_timestamp(topic.get("generatedAt", stamp))))
    _require(len(item_ids) <= 5000)
    return dict(schemaVersion=1, generatedAt=stamp, topics=out)


def _single(data, expected):
    _require(isinstance(data, dict) and type(data.get("schemaVersion")) is int and data["schemaVersion"] == 1)
    _require(data.get("topicId") == expected)
    return dict(topicId=expected, generatedAt=_timestamp(data.get("generatedAt")),
                items=_items(data.get("items")))


class _NoRedirect(HTTPRedirectHandler):
    # Prevent forwarding the bearer token to an unexpected redirect target.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class TDClient:
    def __init__(self, cache_path, default_path=None, base_url=None, token=None, timeout=10):
        self.cache_path = Path(cache_path)
        self.default_path = Path(default_path) if default_path else None
        self.base_url = (base_url or os.environ.get("TD_API_BASE_URL", "")).rstrip("/")
        self.token = token if token is not None else os.environ.get("TD_API_TOKEN", "")
        self.timeout = timeout
        self._lock = threading.Lock()
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="toasteism-api")
        self._pending = None
        self._data, self.source = None, "unavailable"
        for path, source in ((self.cache_path, "cache"), (self.default_path, "default")):
            if path is None:
                continue
            try:
                with path.open("rb") as f:
                    raw = f.read(MAX_BYTES + 1)
                _require(len(raw) <= MAX_BYTES)
                self._data, self.source = _snapshot(json.loads(raw)), source
                break
            except (OSError, ValueError, TypeError, OverflowError):
                continue

    def _request(self, endpoint):
        url = urlsplit(self.base_url)
        if (url.scheme != "https" or not url.hostname or url.username or url.password
                or url.query or url.fragment or url.path not in ("", "/")):
            raise ValueError("TD_API_BASE_URL must be an HTTPS origin")
        if not self.token:
            raise ValueError("TD_API_TOKEN missing")
        req = Request(self.base_url + endpoint, headers={"Authorization": "Bearer " + self.token, "Accept": "application/json"})
        with build_opener(_NoRedirect()).open(req, timeout=self.timeout) as response:
            if response.status != 200:
                raise ValueError("Unexpected API status")
            raw = response.read(MAX_BYTES + 1)
            _require(len(raw) <= MAX_BYTES)
            return json.loads(raw)

    def _save(self, snapshot):
        snapshot = _snapshot(snapshot)
        payload = json.dumps(snapshot, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        _require(len(payload) <= MAX_BYTES)
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(dir=self.cache_path.parent, delete=False) as f:
                tmp = f.name
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.cache_path)
        finally:
            if tmp and os.path.exists(tmp):
                os.unlink(tmp)
        with self._lock:
            self._data, self.source = snapshot, "network"

    def _sync(self, topic_id=None):
        try:
            if topic_id is None:
                self._save(_snapshot(self._request("/api/v1/snapshot")))
            else:
                with self._lock:
                    snapshot = copy.deepcopy(self._data)
                if not snapshot or not any(t["topicId"] == topic_id for t in snapshot["topics"]):
                    self._save(_snapshot(self._request("/api/v1/snapshot")))
                else:
                    fresh = _single(self._request("/api/v1/topics/" + topic_id), topic_id)
                    for topic in snapshot["topics"]:
                        if topic["topicId"] == topic_id:
                            topic.update(fresh)
                    # Preserve full snapshot time; individual topic timestamps track partial refreshes.
                    self._save(snapshot)
            return {"ok": True, "source": "network"}
        except Exception:
            # Do not overwrite last known good data or expose secrets/upstream errors.
            with self._lock:
                if self._data is not None and self.source == "network":
                    self.source = "cache"
                source = self.source
            return {"ok": False, "source": source, "error": "SYNC_FAILED"}

    def _submit(self, topic_id=None):
        # One in-flight request only; caller polls and may retry after completion.
        with self._lock:
            if self._pending is not None and not self._pending.done():
                return None
            self._pending = self._pool.submit(self._sync, topic_id)
            return self._pending

    def start_sync(self):
        return self._submit()

    def refresh_topic(self, topic_id):
        return self._submit(_topic_id(topic_id))

    def get_topic(self, topic_id):
        with self._lock:
            if self._data is None:
                return None
            return copy.deepcopy(next((t for t in self._data["topics"] if t["topicId"] == topic_id), None))

    def get_snapshot(self):
        with self._lock:
            return copy.deepcopy(self._data)

    def close(self):
        self._pool.shutdown(wait=False, cancel_futures=True)
