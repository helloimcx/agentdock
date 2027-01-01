import hashlib
import json
import uuid

from starlette.testclient import TestClient

from memory_mcp import Config, ScopedMemory, Worker, create_app

class FakeMemory:
    def __init__(self):
        self.items = {}
    def get(self, memory_id):
        return self.items.get(memory_id)
    def add(self, text, *, user_id, metadata, infer):
        assert infer is False
        mid = str(uuid.uuid4())
        self.items[mid] = {"id": mid, "memory": text, "user_id": user_id, "metadata": dict(metadata)}
        return {"results": [self.items[mid]]}
    def get_all(self, *, filters, top_k):
        return {"results": [v for v in self.items.values() if all(
            v.get(k, v["metadata"].get(k)) == val for k, val in filters.items())][:top_k]}
    def search(self, query, *, filters, top_k, rerank):
        assert rerank is False
        return self.get_all(filters=filters, top_k=top_k)
    def update(self, memory_id, *, text, metadata):
        self.items[memory_id].update(memory=text, metadata=dict(metadata))
    def delete(self, memory_id):
        del self.items[memory_id]
    def close(self):
        pass

def test_scoped_crud_and_exact_duplicate():
    m = ScopedMemory(FakeMemory())
    item = m.add("fnos", "家里的 NAS 运行飞牛 OS", "fact")
    assert m.add("fnos", "家里的 NAS 运行飞牛 OS", "fact")["id"] == item["id"]
    assert m.search("another", "NAS", 5) == []
    assert m.get("another", item["id"]) is None
    assert m.update("another", item["id"], "poison", "core") is None
    assert m.delete("another", item["id"]) is False
    assert m.get("fnos", item["id"])["memory"] == "家里的 NAS 运行飞牛 OS"
    assert m.update("fnos", item["id"], "飞牛 OS 已更新", "core")["memory"] == "飞牛 OS 已更新"
    assert m.list("fnos", "core", 10)[0]["id"] == item["id"]
    assert m.delete("fnos", item["id"]) is True
    assert m.get("fnos", item["id"]) is None

def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()

TOK_A = "a"*43
TOK_B = "b"*43
def configuration(tmp_path):
    return Config(data_dir=tmp_path, host="127.0.0.1", port=18876,
                  token_hashes={"fnos-test": digest(TOK_A), "other-test": digest(TOK_B)})

def rpc(client, token, method, params=None, **extra_headers):
    headers = {"accept": "application/json, text/event-stream", **extra_headers}
    if token:
        headers["authorization"] = "Bearer " + token
    return client.post("/mcp", headers=headers, json={"jsonrpc":"2.0","id":1,
        "method":method, "params":params or {}})

def call(client, token, name, arguments):
    response = rpc(client, token, "tools/call", {"name":name,"arguments":arguments})
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert not result.get("isError"), result
    return result["structuredContent"]

def test_http_scope_and_host_guard(tmp_path):
    config = configuration(tmp_path)
    with TestClient(create_app(config, factory=FakeMemory), base_url="http://127.0.0.1:18876") as client:
        assert rpc(client, None, "tools/list").status_code == 401
        assert rpc(client, "c"*43, "tools/list").status_code == 401
        assert rpc(client, TOK_A, "tools/list", host="evil.example").status_code == 421
        assert rpc(client, TOK_A, "tools/list", origin="https://evil.example").status_code == 403
        init = rpc(client, TOK_A, "initialize", {
            "protocolVersion":"2025-03-26","capabilities":{},
            "clientInfo":{"name":"contract","version":"1"}
        })
        assert init.json()["result"]["serverInfo"]["name"] == "memory"
        tools = rpc(client, TOK_A, "tools/list").json()["result"]["tools"]
        assert {tool["name"] for tool in tools} == {"add","search","list","get","update","delete"}
        old = rpc(client, TOK_A, "tools/call", {"name":"memory_list","arguments":{}})
        assert old.json()["result"].get("isError")

        item = call(client, TOK_A, "add", {"text":"NAS 项目记忆", "category":"fact"})["memory"]
        assert call(client, TOK_B, "get", {"memory_id":item["id"]})["memory"] is None
        assert call(client, TOK_B, "search", {"query":"NAS"})["results"] == []
        invalid = rpc(client, TOK_B, "tools/call", {"name":"add", "arguments":
            {"text":"bad","workspace_id":"fnos-test"}})
        # The SDK ignores an unknown argument. Verify it can never alter scope.
        attempted = invalid.json()["result"]["structuredContent"]["memory"]
        assert call(client, TOK_A, "get", {"memory_id":attempted["id"]})["memory"] is None
        assert call(client, TOK_B, "get", {"memory_id":attempted["id"]})["memory"]["memory"] == "bad"
        assert call(client, TOK_A, "get", {"memory_id":item["id"]})["memory"]["memory"] == "NAS 项目记忆"

def test_public_listener_and_duplicate_tokens_denied(tmp_path):
    import pytest
    with pytest.raises(ValueError):
        Config(tmp_path, {"a":digest(TOK_A)}, host="0.0.0.0")
    with pytest.raises(ValueError):
        Config(tmp_path, {"a":digest(TOK_A), "b":digest(TOK_A)})

def test_one_worker_deadline_and_no_implicit_retry():
    import asyncio
    import time
    import pytest
    class Slow(FakeMemory):
        def add(self, *args, **kwargs):
            time.sleep(.2)
            return super().add(*args, **kwargs)
    async def scenario():
        worker = Worker(Slow, .05)
        await worker.start()
        try:
            with pytest.raises(RuntimeError, match="unknown"):
                await worker.run("add", "a", "one", "fact")
            with pytest.raises(RuntimeError, match="busy"):
                await worker.run("add", "a", "two", "fact")
            await asyncio.sleep(.25)
            assert [x["memory"] for x in await worker.run("list", "a", None, 5)] == ["one"]
        finally:
            await worker.close()
    asyncio.run(scenario())

def test_http_body_cap_and_validation(tmp_path):
    with TestClient(create_app(configuration(tmp_path), factory=FakeMemory), base_url="http://127.0.0.1:18876") as client:
        headers = {"authorization":"Bearer " + TOK_A, "content-type":"application/json",
                   "accept":"application/json, text/event-stream"}
        assert client.post("/mcp", headers=headers, content=b"x"*70000).status_code == 413
        assert client.post("/mcp", headers=headers, content=iter([b"a"*40000,b"b"*40000])).status_code == 413
        oversized = rpc(client,TOK_A,"tools/call",{"name":"get","arguments":{"memory_id":"x"*1000}})
        assert oversized.json()["result"].get("isError")

def test_cold_model_cache_fails_without_network(tmp_path, monkeypatch):
    import socket
    import pytest
    from memory_mcp import open_mem0
    root = tmp_path / "cold"
    root.mkdir(mode=0o700)
    attempts = []
    def no_connect(*args, **kwargs):
        attempts.append(True)
        raise AssertionError("Unexpected network attempt")
    monkeypatch.setattr(socket.socket, "connect", no_connect)
    with pytest.raises(ValueError, match="Could not load model"):
        open_mem0(root)
    assert attempts == []
