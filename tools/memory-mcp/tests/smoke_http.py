"""Real HTTP MCP smoke test. Read URL/tokens from stdin; never log tokens."""
import json
import sys
import urllib.error
import urllib.request

def request(url, token, method, params=None):
    headers = {"Content-Type":"application/json", "Accept":"application/json, text/event-stream"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=json.dumps({
        "jsonrpc":"2.0", "id":1, "method":method, "params":params or {}
    }).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=12) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, None

def rpc(url, token, method, params=None):
    code, body = request(url, token, method, params)
    assert code == 200 and "result" in body, (code, method)
    return body["result"]

def call(url, token, name, args):
    result = rpc(url, token, "tools/call", {"name":name,"arguments":args})
    assert not result.get("isError"), name
    return result["structuredContent"]

def smoke(conf):
    url, a, b, phase = conf["url"],conf["a"],conf["b"],conf["phase"]
    assert request(url, None, "tools/list")[0] == 401
    assert request(url, "invalid", "tools/list")[0] == 401
    init = rpc(url,a,"initialize",{"protocolVersion":"2025-03-26","capabilities":{},
                                    "clientInfo":{"name":"private-memory-smoke","version":"1"}})
    assert "serverInfo" in init
    tools = rpc(url,a,"tools/list")["tools"]
    assert {tool["name"] for tool in tools} == {"memory_add","memory_search","memory_list",
        "memory_get","memory_update","memory_delete"}
    if phase == "write":
        fact = "测试项目：紫色灯塔设备的维护窗口固定在周二。"
        args = {"text":fact,"category":"fact"}
        row = call(url,a,"memory_add",args)["memory"]; mid=row["id"]
        assert call(url,a,"memory_add",args)["memory"]["id"] == mid
        found = call(url,a,"memory_search",{"query":"紫色灯塔什么时候维护"})["results"]
        assert found and found[0]["id"] == mid
        assert call(url,b,"memory_search",{"query":"紫色灯塔"})["results"] == []
        assert call(url,b,"memory_get",{"memory_id":mid})["memory"] is None
        assert call(url,b,"memory_update",{"memory_id":mid,"text":"bad"})["memory"] is None
        assert not call(url,b,"memory_delete",{"memory_id":mid})["deleted"]
        updated = call(url,a,"memory_update",{"memory_id":mid,"text":"测试项目：紫色灯塔设备维护窗口改为周四。","category":"core"})["memory"]
        assert updated["category"] == "core" and "周四" in updated["memory"]
        assert call(url,a,"memory_list",{"category":"core"})["results"][0]["id"] == mid
        print(json.dumps({"phase":"write","ok":True,"memory_id":mid,
            "checks":["authentication","initialize","six tools","semantic recall","dedupe",
                      "cross-workspace read/write/delete denial","correction","core list"]}))
    elif phase == "read":
        mid=conf["memory_id"]
        assert "周四" in call(url,a,"memory_get",{"memory_id":mid})["memory"]["memory"]
        assert call(url,b,"memory_get",{"memory_id":mid})["memory"] is None
        assert call(url,a,"memory_delete",{"memory_id":mid})["deleted"]
        assert call(url,a,"memory_get",{"memory_id":mid})["memory"] is None
        assert call(url,a,"memory_search",{"query":"紫色灯塔"})["results"] == []
        print(json.dumps({"phase":"read","ok":True,"checks":["restart persistence","isolated read","delete","no recall after delete"]}))
    else:
        raise ValueError("Unknown phase")

if __name__ == "__main__":
    smoke(json.load(sys.stdin))
